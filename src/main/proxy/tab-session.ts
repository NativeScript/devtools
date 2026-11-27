import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { delay } from '../exec.ts';
import type { TargetRegistry } from '../targets/registry.ts';
import type { Channel } from './channel.ts';

const RECONNECT_INTERVAL_MS = 750;

interface CdpMessage {
  id?: number;
  method?: string;
  params?: unknown;
  sessionId?: string;
  [key: string]: unknown;
}

export type TrafficLogger = (direction: string, message: string) => void;

/**
 * Serves a DevTools frontend running with `targetType=tab`. The proxy plays the tab and
 * auto-attaches the app as its page target over a flattened session. When the app exits,
 * the page target is detached; when it is running again, a new page target is attached.
 * DevTools treats that like a cross-process navigation: it keeps the window and re-applies
 * breakpoints, so an app restart needs no reconnect click.
 */
export class TabSession {
  private readonly frontend: WebSocket;
  private readonly targetId: string;
  private readonly registry: TargetRegistry;
  private readonly log: TrafficLogger | undefined;

  private autoAttach = false;
  private closed = false;
  private attaching = false;
  private channel: Channel | null = null;
  private sessionId: string | null = null;
  private generation = 0;
  /** Requests the app has not answered yet; failed explicitly if the app goes away. */
  private pending = new Set<number>();

  constructor(frontend: WebSocket, targetId: string, registry: TargetRegistry, log?: TrafficLogger) {
    this.frontend = frontend;
    this.targetId = targetId;
    this.registry = registry;
    this.log = log;
    frontend.on('message', (data) => this.onFrontendMessage(data.toString()));
    frontend.on('close', () => {
      this.closed = true;
      this.channel?.close();
    });
  }

  private onFrontendMessage(raw: string): void {
    this.log?.('frontend→proxy', raw);
    let message: CdpMessage;
    try {
      message = JSON.parse(raw) as CdpMessage;
    } catch {
      return;
    }
    if (message.sessionId === undefined) {
      this.handleTabCommand(message);
      return;
    }
    if (message.sessionId !== this.sessionId || !this.channel) {
      this.reply(message, { error: { code: -32001, message: `Session with given id not found: ${message.sessionId}` } });
      return;
    }
    const { sessionId: _sessionId, ...forApp } = message;
    if (forApp.id !== undefined) this.pending.add(forApp.id);
    this.channel.send(JSON.stringify(forApp));
  }

  private handleTabCommand(message: CdpMessage): void {
    switch (message.method) {
      case 'Target.setAutoAttach':
        this.reply(message, { result: {} });
        if (!this.autoAttach) {
          this.autoAttach = true;
          void this.attachLoop();
        }
        return;
      case 'Target.getTargetInfo':
        this.reply(message, {
          result: { targetInfo: { targetId: 'tab', type: 'tab', title: this.targetId, url: '', attached: true, canAccessOpener: false } },
        });
        return;
      case 'Target.setDiscoverTargets':
      case 'Target.setRemoteLocations':
        this.reply(message, { result: {} });
        return;
      default:
        this.reply(message, { error: { code: -32601, message: `'${message.method}' wasn't found` } });
    }
  }

  /** Keeps trying until the app is reachable, then attaches it as the page target. */
  private async attachLoop(): Promise<void> {
    if (this.attaching) return;
    this.attaching = true;
    try {
      let lastError = '';
      while (!this.closed && !this.channel) {
        try {
          const { target, channel } = await this.registry.connect(this.targetId);
          if (this.closed) {
            channel.close();
            return;
          }
          this.attach(channel, target.appName);
        } catch (error) {
          const message = (error as Error).message;
          if (message !== lastError) console.log(`[proxy] ${this.targetId}: waiting for app (${message})`);
          lastError = message;
          await delay(RECONNECT_INTERVAL_MS);
        }
      }
    } finally {
      this.attaching = false;
    }
  }

  private attach(channel: Channel, title: string): void {
    const sessionId = randomUUID();
    this.channel = channel;
    this.sessionId = sessionId;
    this.generation += 1;
    const pageTargetId = `${this.targetId}#${this.generation}`;

    channel.onMessage((raw) => {
      this.log?.('app→frontend', raw);
      let message: CdpMessage;
      try {
        message = JSON.parse(raw) as CdpMessage;
      } catch {
        return;
      }
      if (message.id !== undefined) this.pending.delete(message.id);
      this.send({ ...message, sessionId });
    });
    channel.onClose((reason) => this.detach(sessionId, pageTargetId, reason));

    this.send({
      method: 'Target.attachedToTarget',
      params: {
        sessionId,
        targetInfo: { targetId: pageTargetId, type: 'page', title, url: '', attached: true, canAccessOpener: false },
        waitingForDebugger: false,
      },
    });
  }

  private detach(sessionId: string, pageTargetId: string, reason: string): void {
    if (this.sessionId !== sessionId) return;
    for (const id of this.pending) {
      this.send({ id, sessionId, error: { code: -32000, message: `Target closed: ${reason}` } });
    }
    this.pending.clear();
    this.channel = null;
    this.sessionId = null;
    this.send({ method: 'Target.detachedFromTarget', params: { sessionId, targetId: pageTargetId } });
    if (!this.closed) void this.attachLoop();
  }

  private reply(request: CdpMessage, body: { result: unknown } | { error: { code: number; message: string } }): void {
    if (request.id === undefined) return;
    this.send({ id: request.id, ...(request.sessionId ? { sessionId: request.sessionId } : {}), ...body });
  }

  private send(message: CdpMessage): void {
    if (this.closed || this.frontend.readyState !== WebSocket.OPEN) return;
    this.frontend.send(JSON.stringify(message));
  }
}
