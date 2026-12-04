import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { delay } from '../exec.ts';
import type { NativeLogStream } from '../targets/native-logs.ts';
import type { TargetRegistry } from '../targets/registry.ts';
import { ScreencastRelay } from '../screencast/relay.ts';
import type { ScreencastOptions } from '../screencast/source.ts';
import type { Channel } from './channel.ts';
import { dropRuntimeHandleRoots } from './heap-snapshot.ts';
import { NATIVE_STACK_EXPRESSION, toNativeStack } from './native-stack.ts';
import { AppStorage } from './storage.ts';
import type { ExtraTarget, ExtraTargetProvider } from './extra-target.ts';
import { SessionState } from './session-state.ts';

const RECONNECT_INTERVAL_MS = 750;
/** Ids for requests the proxy itself sends to the app; far above anything the frontend uses. */
const PROXY_REQUEST_ID_BASE = 1_000_000_000;
const CPU_PROFILE_SAMPLING_INTERVAL_US = 100;
const NATIVE_STACK_TIMEOUT_MS = 1500;
const SNAPSHOT_CHUNK_SIZE = 1 << 20;
/** Answered by the proxy, which adds the target's native log; the app sees them too in case it implements any. */
const LOG_COMMANDS = new Set(['Log.enable', 'Log.disable', 'Log.clear', 'Log.startViolationsReport', 'Log.stopViolationsReport']);

interface CdpMessage {
  id?: number;
  method?: string;
  params?: unknown;
  sessionId?: string;
  [key: string]: unknown;
}

export type TrafficLogger = (direction: string, message: string) => void;

/** A plain CDP client sharing the tab session's connection to the app (see TabSession.join). */
interface Guest {
  socket: WebSocket;
  domains: Set<string>;
  breakpoints: Set<string>;
}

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
  private nextProxyRequestId = PROXY_REQUEST_ID_BASE;
  private proxyRequests = new Map<number, (response: CdpMessage) => void>();
  private profilingStarted: Promise<unknown> | null = null;
  private screencast: ScreencastRelay | null = null;
  /** Set once the target turned out to have no host capture; the app then gets the commands. */
  private screencastOnApp = false;
  private loggedUnpreparedSnapshot = false;
  private inbound: Promise<void> = Promise.resolve();
  /** A heap snapshot's chunks, held until it ends so the runtime's own roots can be dropped. */
  private snapshotChunks: string[] | null = null;
  private snapshotRequestId: number | null = null;
  /** The session that asked for native logs, until it disables them or detaches. */
  private nativeLogsSession: string | null = null;
  private nativeLogs: NativeLogStream | null = null;
  private storage: AppStorage | null = null;
  private readonly extraTargetProvider: ExtraTargetProvider | undefined;
  private extraTargets = new Map<string, ExtraTarget>();
  private attachingExtraTargets = false;
  /** Native debuggers attach only while the frontend asks for them; attaching stops the app briefly and locks out Xcode and Android Studio. */
  private nativeDebugging = process.env.NS_DEVTOOLS_NATIVE_DEBUG === '1';
  private guests = new Set<Guest>();
  /** Domains the frontend has enabled on the app. */
  private frontendDomains = new Set<string>();
  private state = new SessionState();

  constructor(frontend: WebSocket, targetId: string, registry: TargetRegistry, log?: TrafficLogger, extraTargets?: ExtraTargetProvider) {
    this.frontend = frontend;
    this.targetId = targetId;
    this.registry = registry;
    this.log = log;
    this.extraTargetProvider = extraTargets;
    frontend.on('message', (data) => this.onFrontendMessage(data.toString()));
    frontend.on('close', () => {
      this.closed = true;
      this.stopHostScreencast();
      this.stopNativeLogs();
      for (const guest of this.guests) guest.socket.close(1001, 'The DevTools window closed');
      this.channel?.close();
      for (const extra of this.extraTargets.values()) extra.close();
    });
    // A DevTools window torn down mid-frame (e.g. on quit) errors before closing.
    frontend.on('error', (error) => console.log(`[proxy] ${targetId}: DevTools socket error: ${error.message}`));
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
    const extra = this.extraTargets.get(message.sessionId);
    if (extra) {
      extra.handle(message);
      return;
    }
    if (message.sessionId !== this.sessionId || !this.channel) {
      this.reply(message, { error: { code: -32001, message: `Session with given id not found: ${message.sessionId}` } });
      return;
    }
    if (this.handleScreencastCommand(message)) return;
    if (message.method && LOG_COMMANDS.has(message.method)) {
      this.handleLogCommand(message);
      return;
    }
    if (message.method === 'DOM.resolveNode') {
      void this.resolveNode(message);
      return;
    }
    if (this.storage && AppStorage.handles(message.method)) {
      void this.storage.handle(message.method!, message.params as Record<string, unknown>).then((body) => this.reply(message, body));
      return;
    }
    if (message.method === 'HeapProfiler.takeHeapSnapshot') {
      void this.prepareHeapSnapshot().then((armed) => {
        // Unarmed snapshots mark no native roots, so the runtime's handles are the only thing keeping live objects reachable.
        if (!armed) return this.forwardToApp(message);
        this.snapshotChunks = [];
        this.snapshotRequestId = message.id ?? null;
        this.forwardToApp(message);
      });
      return;
    }
    this.forwardToApp(message);
  }

  /**
   * Debug runtimes add their native objects to heap snapshots, but the walk that finds how
   * native objects reference each other (and the GCs it needs first) can't run inside the
   * snapshot itself, so it's armed just before. Runtimes without it get a plain snapshot.
   */
  private async prepareHeapSnapshot(): Promise<boolean> {
    const response = await this.requestApp('Runtime.evaluate', {
      expression: 'require("ns:runtime").prepareHeapSnapshot()',
      returnByValue: true,
      silent: true,
      includeCommandLineAPI: true,
    });
    const { result, exceptionDetails } = (response.result ?? {}) as {
      result?: { value?: { armed?: boolean } };
      exceptionDetails?: { exception?: { description?: string } };
    };
    if (exceptionDetails && !this.loggedUnpreparedSnapshot) {
      this.loggedUnpreparedSnapshot = true;
      console.log(`[proxy] ${this.targetId}: heap snapshots without the native graph (${exceptionDetails.exception?.description?.split('\n')[0]})`);
    }
    return result?.value?.armed === true;
  }

  /**
   * Runtimes with `ns:inspector` answer `DOM.resolveNode` themselves. On the others, the app's DOM
   * domain can't hand out V8 object ids and answers null, but `@nativescript/core` publishes a
   * lookup that `Runtime.evaluate` can turn into a remote object.
   */
  private async resolveNode(message: CdpMessage): Promise<void> {
    const params = (message.params ?? {}) as { nodeId?: number; backendNodeId?: number; objectGroup?: string };
    const native = await this.requestApp('DOM.resolveNode', params);
    if ((native.result as { object?: { objectId?: string } } | undefined)?.object?.objectId) {
      this.reply(message, { result: native.result });
      return;
    }
    const nodeId = Number(params.nodeId ?? params.backendNodeId);
    const response = await this.requestApp('Runtime.evaluate', {
      expression: `globalThis.__inspector?.getViewById?.(${nodeId})`,
      objectGroup: params.objectGroup,
      silent: true,
    });
    const { result, exceptionDetails } = (response.result ?? {}) as { result?: { objectId?: string }; exceptionDetails?: unknown };
    if (exceptionDetails || !result?.objectId) {
      this.reply(message, { error: { code: -32000, message: 'No view for the given node id' } });
      return;
    }
    this.reply(message, { result: { object: result } });
  }

  /**
   * Shows the native frames under the paused JS ones, as an async segment of the call stack:
   * the Java stack on Android, the native stack on iOS.
   */
  private async addNativeStack(message: CdpMessage): Promise<void> {
    const params = message.params as { callFrames?: { callFrameId: string }[]; asyncStackTrace?: unknown } | undefined;
    const top = params?.callFrames?.[0];
    if (!params || !top) return;
    const response = await Promise.race([
      this.requestApp('Debugger.evaluateOnCallFrame', {
        callFrameId: top.callFrameId,
        expression: NATIVE_STACK_EXPRESSION,
        returnByValue: true,
        silent: true,
      }),
      delay(NATIVE_STACK_TIMEOUT_MS).then(() => null),
    ]);
    const { result, exceptionDetails } = (response?.result ?? {}) as { result?: { value?: unknown }; exceptionDetails?: unknown };
    const stack = exceptionDetails ? null : toNativeStack(result?.value);
    if (stack) params.asyncStackTrace = { ...stack, ...(params.asyncStackTrace ? { parent: params.asyncStackTrace } : {}) };
  }

  private flushSnapshot(sessionId: string): void {
    const chunks = this.snapshotChunks ?? [];
    this.snapshotChunks = null;
    this.snapshotRequestId = null;
    let text = chunks.join('');
    try {
      const result = dropRuntimeHandleRoots(text);
      text = result.text;
      if (result.removed) console.log(`[proxy] ${this.targetId}: dropped ${result.removed} runtime handle roots from the heap snapshot`);
    } catch (error) {
      console.log(`[proxy] ${this.targetId}: heap snapshot left as is (${(error as Error).message})`);
    }
    for (let i = 0; i < text.length; i += SNAPSHOT_CHUNK_SIZE) {
      this.send({ method: 'HeapProfiler.addHeapSnapshotChunk', params: { chunk: text.slice(i, i + SNAPSHOT_CHUNK_SIZE) }, sessionId });
    }
  }

  private forwardToApp(message: CdpMessage): void {
    if (!this.channel || message.sessionId !== this.sessionId) {
      this.reply(message, { error: { code: -32001, message: `Session with given id not found: ${message.sessionId}` } });
      return;
    }
    const domain = message.method?.split('.')[0] ?? '';
    if (message.method?.endsWith('.enable')) this.frontendDomains.add(domain);
    if (message.method?.endsWith('.disable')) {
      this.frontendDomains.delete(domain);
      if (this.isEnabledByAnyone(domain)) {
        this.reply(message, { result: {} });
        return;
      }
      this.state.forget(domain);
    }
    const { sessionId: _sessionId, ...forApp } = message;
    if (forApp.id !== undefined) this.pending.add(forApp.id);
    this.channel.send(JSON.stringify(forApp));
  }

  /** True while the app is attached, so a plain CDP client can share the connection. */
  get attached(): boolean {
    return !this.closed && this.channel !== null;
  }

  /**
   * Shares the app's connection with a plain CDP client (`/inspector/<target>`), instead of that
   * client opening a second one: the runtime serves only its newest client, which would starve
   * whichever connection came first. Guests get their own request ids, events for the domains they
   * enabled, and a replay of what V8 reported before they enabled. A domain stays enabled on the
   * app until no one uses it. Guests leave when the app or the window goes away.
   */
  join(socket: WebSocket): void {
    const guest: Guest = { socket, domains: new Set(), breakpoints: new Set() };
    this.guests.add(guest);
    socket.on('message', (data) => this.onGuestMessage(guest, data.toString()));
    socket.on('close', () => this.leave(guest));
    socket.on('error', (error) => console.log(`[proxy] ${this.targetId}: inspector client error: ${error.message}`));
  }

  private onGuestMessage(guest: Guest, raw: string): void {
    this.log?.('inspector→app', raw);
    let message: CdpMessage;
    try {
      message = JSON.parse(raw) as CdpMessage;
    } catch {
      return;
    }
    if (message.id === undefined || typeof message.method !== 'string') return;
    const { id, method, params } = message;
    const domain = method.split('.')[0];
    const send = (body: object) => {
      if (guest.socket.readyState === WebSocket.OPEN) guest.socket.send(JSON.stringify(body));
    };
    if (method.endsWith('.disable')) {
      guest.domains.delete(domain);
      if (this.isEnabledByAnyone(domain)) {
        send({ id, result: {} });
        return;
      }
      this.state.forget(domain);
    }
    const channel = this.channel;
    if (!channel) {
      send({ id, error: { code: -32000, message: 'The app is not attached' } });
      return;
    }
    // Resolved synchronously from the app's message handler, so a domain the guest just enabled
    // can't miss an event that arrives right behind the reply.
    const appId = this.nextProxyRequestId++;
    this.proxyRequests.set(appId, (response) => {
      const { id: _appId, ...body } = response;
      send({ ...body, id });
      if (response.error) return;
      if (method.endsWith('.enable')) {
        guest.domains.add(domain);
        for (const event of this.state.replay(domain)) send(event);
      }
      const breakpointId = (response.result as { breakpointId?: string } | undefined)?.breakpointId;
      if (breakpointId !== undefined) guest.breakpoints.add(breakpointId);
      if (method === 'Debugger.removeBreakpoint') guest.breakpoints.delete(String((params as { breakpointId?: string })?.breakpointId));
    });
    channel.send(JSON.stringify({ ...message, id: appId }));
  }

  /** Gives back what the guest held: its breakpoints, a pause on them, and domains no one else uses. */
  private leave(guest: Guest): void {
    if (!this.guests.delete(guest) || !this.channel) return;
    const released = [...guest.domains].filter((domain) => !this.isEnabledByAnyone(domain));
    if (!released.includes('Debugger') && guest.breakpoints.size > 0) {
      const pausedOnGuest = this.state.pausedOn().some((id) => guest.breakpoints.has(id));
      for (const breakpointId of guest.breakpoints) void this.requestApp('Debugger.removeBreakpoint', { breakpointId });
      if (pausedOnGuest) void this.requestApp('Debugger.resume');
    }
    for (const domain of released) {
      this.state.forget(domain);
      void this.requestApp(`${domain}.disable`);
    }
  }

  private isEnabledByAnyone(domain: string): boolean {
    return this.frontendDomains.has(domain) || [...this.guests].some((guest) => guest.domains.has(domain));
  }

  /** Events of a domain only guests enabled would be noise to the frontend, which never asked. */
  private dispatchEvent(message: CdpMessage, sessionId: string): void {
    const domain = (message.method ?? '').split('.')[0];
    this.state.observe(message as { method: string; params?: unknown });
    const guestsWanting = [...this.guests].filter((guest) => guest.domains.has(domain) || domain === 'Inspector');
    if (this.frontendDomains.has(domain) || !guestsWanting.some((guest) => guest.domains.has(domain))) {
      this.send({ ...message, sessionId });
    }
    if (guestsWanting.length === 0) return;
    const raw = JSON.stringify(message);
    for (const guest of guestsWanting) if (guest.socket.readyState === WebSocket.OPEN) guest.socket.send(raw);
  }

  /**
   * Screencasts come from a host-side capture when the target has one (e.g. a simulator's
   * framebuffer), which costs the app nothing; otherwise the commands go to the app.
   */
  private handleScreencastCommand(message: CdpMessage): boolean {
    if (this.screencastOnApp) return false;
    switch (message.method) {
      case 'Page.startScreencast':
        void this.startHostScreencast(message);
        return true;
      case 'Page.screencastFrameAck':
        if (!this.screencast) return false;
        this.screencast.ack((message.params as { sessionId: number }).sessionId);
        this.reply(message, { result: {} });
        return true;
      case 'Page.stopScreencast':
        if (!this.screencast) return false;
        this.stopHostScreencast();
        this.reply(message, { result: {} });
        return true;
      default:
        return false;
    }
  }

  private async startHostScreencast(message: CdpMessage): Promise<void> {
    this.stopHostScreencast();
    const stream = await this.registry
      .startScreencast(this.targetId, (message.params ?? {}) as ScreencastOptions)
      .catch(() => null);
    if (!stream) {
      this.screencastOnApp = true;
      this.forwardToApp(message);
      return;
    }
    const sessionId = this.sessionId;
    if (this.closed || !sessionId || message.sessionId !== sessionId) {
      stream.stop();
      return;
    }
    stream.onEnd((reason) => {
      if (reason !== 'stopped') console.log(`[proxy] ${this.targetId}: screencast ended: ${reason}`);
    });
    this.screencast = new ScreencastRelay(stream, (params) => this.send({ method: 'Page.screencastFrame', params, sessionId }));
    this.reply(message, { result: {} });
  }

  private stopHostScreencast(): void {
    this.screencast?.stop();
    this.screencast = null;
  }

  private handleLogCommand(message: CdpMessage): void {
    void this.requestApp(message.method!, message.params);
    this.reply(message, { result: {} });
    if (message.method === 'Log.enable') void this.startNativeLogs(message.sessionId!);
    else if (message.method === 'Log.disable') this.stopNativeLogs();
  }

  private async startNativeLogs(sessionId: string): Promise<void> {
    if (this.nativeLogsSession === sessionId) return;
    this.stopNativeLogs();
    this.nativeLogsSession = sessionId;
    const stream = await this.registry.logs(this.targetId).catch((error: Error) => {
      console.log(`[proxy] ${this.targetId}: no native logs (${error.message})`);
      return null;
    });
    if (!stream) return;
    if (this.closed || this.nativeLogsSession !== sessionId || this.sessionId !== sessionId || this.nativeLogs) {
      stream.stop();
      return;
    }
    this.nativeLogs = stream;
    stream.onEntry((entry) => this.send({ method: 'Log.entryAdded', params: { entry }, sessionId }));
  }

  private stopNativeLogs(): void {
    this.nativeLogsSession = null;
    this.nativeLogs?.stop();
    this.nativeLogs = null;
  }

  private handleTabCommand(message: CdpMessage): void {
    switch (message.method) {
      case 'NativeScript.setNativeDebugging': {
        this.nativeDebugging = (message.params as { enabled?: boolean } | undefined)?.enabled === true;
        this.reply(message, { result: {} });
        if (!this.nativeDebugging) for (const extra of [...this.extraTargets.values()]) extra.close();
        else if (this.sessionId) void this.attachExtraTargets(this.sessionId);
        return;
      }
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
      case 'Tracing.getCategories':
        this.reply(message, { result: { categories: [] } });
        return;
      case 'Tracing.start':
        if (!this.channel) {
          this.reply(message, { error: { code: -32000, message: 'The app is not attached' } });
          return;
        }
        this.reply(message, { result: {} });
        this.profilingStarted = this.startCpuProfile();
        return;
      case 'Tracing.end':
        this.reply(message, { result: {} });
        void this.finishCpuProfile();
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
    this.frontendDomains.clear();
    this.state = new SessionState();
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
      if (message.method === 'Runtime.bindingCalled' && this.storage?.onBindingCalled(message.params as { name?: string })) return;
      if (message.id !== undefined) {
        const proxyRequest = this.proxyRequests.get(message.id);
        if (proxyRequest) {
          this.proxyRequests.delete(message.id);
          proxyRequest(message);
          return;
        }
        this.pending.delete(message.id);
      }
      // Later messages wait for a pause being annotated, so a resume can't overtake it.
      this.inbound = this.inbound.then(async () => {
        if (message.method === 'Debugger.paused') await this.addNativeStack(message);
        if (this.snapshotChunks && message.method === 'HeapProfiler.addHeapSnapshotChunk') {
          this.snapshotChunks.push((message.params as { chunk: string }).chunk);
          return;
        }
        if (this.snapshotChunks && message.id !== undefined && message.id === this.snapshotRequestId) this.flushSnapshot(sessionId);
        if (message.id !== undefined) this.send({ ...message, sessionId });
        else this.dispatchEvent(message, sessionId);
      });
    });
    channel.onClose((reason) => this.detach(sessionId, pageTargetId, reason));
    this.storage = new AppStorage(
      (method, params) => this.requestApp(method, params) as Promise<{ result?: unknown; error?: { message: string } }>,
      (method, params) => this.send({ method, params, sessionId }),
      this.targetId.split(':').pop() ?? this.targetId,
    );

    this.send({
      method: 'Target.attachedToTarget',
      params: {
        sessionId,
        targetInfo: { targetId: pageTargetId, type: 'page', title, url: '', attached: true, canAccessOpener: false },
        waitingForDebugger: false,
      },
    });
    void this.attachExtraTargets(sessionId);
  }

  private async attachExtraTargets(pageSessionId: string): Promise<void> {
    if (!this.extraTargetProvider || !this.nativeDebugging || this.extraTargets.size > 0 || this.attachingExtraTargets) return;
    this.attachingExtraTargets = true;
    const targets = await this.extraTargetProvider(this.targetId, (message) => this.send(message))
      .catch((error: Error) => {
        console.log(`[proxy] ${this.targetId}: no native debugger (${error.message})`);
        return [];
      })
      .finally(() => (this.attachingExtraTargets = false));
    for (const extra of targets) {
      if (this.closed || this.sessionId !== pageSessionId || !this.nativeDebugging) {
        extra.close();
        continue;
      }
      this.extraTargets.set(extra.sessionId, extra);
      extra.onClose(() => {
        if (!this.extraTargets.delete(extra.sessionId)) return;
        this.send({ method: 'Target.detachedFromTarget', params: { sessionId: extra.sessionId, targetId: extra.targetInfo.targetId } });
      });
      this.send({
        method: 'Target.attachedToTarget',
        params: { sessionId: extra.sessionId, targetInfo: { ...extra.targetInfo, attached: true, canAccessOpener: false }, waitingForDebugger: false },
      });
    }
  }

  private detach(sessionId: string, pageTargetId: string, reason: string): void {
    if (this.sessionId !== sessionId) return;
    for (const id of this.pending) {
      this.send({ id, sessionId, error: { code: -32000, message: `Target closed: ${reason}` } });
    }
    this.pending.clear();
    this.stopHostScreencast();
    this.stopNativeLogs();
    this.storage?.dispose();
    this.storage = null;
    for (const resolve of this.proxyRequests.values()) resolve({ error: { code: -32000, message: `Target closed: ${reason}` } });
    this.proxyRequests.clear();
    for (const guest of this.guests) guest.socket.close(1000, 'The app closed the inspector connection');
    this.guests.clear();
    this.channel = null;
    this.sessionId = null;
    this.snapshotChunks = null;
    this.snapshotRequestId = null;
    for (const extra of [...this.extraTargets.values()]) extra.close();
    this.send({ method: 'Target.detachedFromTarget', params: { sessionId, targetId: pageTargetId } });
    if (!this.closed) void this.attachLoop();
  }

  /**
   * The Performance panel records through `Tracing` on the tab target, which V8 alone doesn't
   * implement. A V8 CPU profile, wrapped the way DevTools wraps imported .cpuprofile files, gives
   * it a JavaScript flame chart instead of a failed recording.
   */
  private async startCpuProfile(): Promise<void> {
    await this.requestApp('Profiler.enable');
    await this.requestApp('Profiler.setSamplingInterval', { interval: CPU_PROFILE_SAMPLING_INTERVAL_US });
    await this.requestApp('Profiler.start');
  }

  private async finishCpuProfile(): Promise<void> {
    await this.profilingStarted?.catch(() => undefined);
    this.profilingStarted = null;
    const response = this.channel ? await this.requestApp('Profiler.stop') : null;
    const profile = (response?.result as { profile?: { startTime: number; endTime: number } } | undefined)?.profile;
    const events = profile
      ? [
          {
            cat: 'disabled-by-default-devtools.timeline',
            name: 'CpuProfile',
            ph: 'X',
            pid: 1,
            tid: 1,
            ts: profile.startTime,
            dur: profile.endTime - profile.startTime,
            args: { data: { cpuProfile: profile } },
            id: '0x1',
          },
        ]
      : [];
    this.send({ method: 'Tracing.dataCollected', params: { value: events } });
    this.send({ method: 'Tracing.tracingComplete', params: { dataLossOccurred: !profile } });
  }

  private requestApp(method: string, params?: unknown): Promise<CdpMessage> {
    const channel = this.channel;
    if (!channel) return Promise.resolve({ error: { code: -32000, message: 'The app is not attached' } });
    const id = this.nextProxyRequestId++;
    return new Promise((resolve) => {
      this.proxyRequests.set(id, resolve);
      channel.send(JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) }));
    });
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
