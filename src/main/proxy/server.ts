import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Target } from '../../shared/types.ts';
import { devtoolsFrontendUrl } from '../frontend.ts';
import type { TargetRegistry } from '../targets/registry.ts';
import { serveStaticFile } from './static-files.ts';
import { TabSession } from './tab-session.ts';

/** Direct CDP passthrough: what /json/list advertises to other clients such as chrome://inspect. */
const INSPECTOR_PATH = '/inspector/';
/** For frontends running with targetType=tab; survives app restarts (see TabSession). */
const TAB_PATH = '/tab/';
const FRONTEND_PATH = '/frontend/';
/** Loaded by the frontend's Angular panel, from the same origin so it can postMessage freely. */
const ANGULAR_DEVTOOLS_PATH = '/angular-devtools/';
const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
/**
 * Besides these and our own origin (the frontend we serve), anything could be a web page in the
 * user's browser trying to drive an app's inspector.
 */
const ALLOWED_ORIGINS = new Set(['devtools://devtools']);

export interface ProxyServer {
  port: number;
  webSocketUrl(targetId: string): string;
  tabWebSocketUrl(targetId: string): string;
  /** The DevTools URL for a target, on the served frontend when there is one. */
  frontendUrl(targetId: string): string;
  close(): Promise<void>;
}

export interface ProxyOptions {
  preferredPort: number;
  /** Logs each CDP method crossing the proxy, for debugging transports. */
  logTraffic: boolean;
  /** Directory of the NativeScript DevTools frontend build, served under /frontend/. */
  frontendDist: string | null;
  /** Directory of the Angular DevTools UI build, served under /angular-devtools/. */
  angularDevtoolsDist: string | null;
}

/**
 * Serves Chrome's remote-debugging discovery endpoints (/json/list) and one CDP WebSocket per
 * target, bridging each to the app in whatever wire format its platform uses.
 */
export async function startProxyServer(registry: TargetRegistry, options: ProxyOptions): Promise<ProxyServer> {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  let port = 0;
  /** By target id; a plain CDP client joins one of these instead of opening a second connection. */
  const tabSessions = new Map<string, Set<TabSession>>();

  const webSocketUrl = (targetId: string) => `ws://127.0.0.1:${port}${INSPECTOR_PATH}${encodeURIComponent(targetId)}`;
  const tabWebSocketUrl = (targetId: string) => `ws://127.0.0.1:${port}${TAB_PATH}${encodeURIComponent(targetId)}`;
  const frontendUrl = (targetId: string) =>
    devtoolsFrontendUrl(tabWebSocketUrl(targetId), options.frontendDist ? `http://127.0.0.1:${port}${FRONTEND_PATH.slice(0, -1)}` : null);
  const staticRoots = new Map<string, string>();
  if (options.frontendDist) staticRoots.set(FRONTEND_PATH, options.frontendDist);
  if (options.angularDevtoolsDist) staticRoots.set(ANGULAR_DEVTOOLS_PATH, options.angularDevtoolsDist);
  const isAllowedOrigin = (origin: string | undefined) =>
    origin === undefined || ALLOWED_ORIGINS.has(origin) || origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;

  const describe = (target: Target) => {
    const ws = webSocketUrl(target.id);
    return {
      id: target.id,
      type: 'node',
      title: `${target.appName} (${target.deviceName})`,
      description: target.appId,
      url: '',
      webSocketDebuggerUrl: ws,
      devtoolsFrontendUrl: frontendUrl(target.id),
      nativescript: { platform: target.platform, deviceId: target.deviceId, deviceName: target.deviceName, appId: target.appId },
    };
  };

  server.on('request', async (request, response) => {
    if (!isLocalHost(request.headers.host)) {
      response.writeHead(403).end();
      return;
    }
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    for (const [prefix, root] of staticRoots) {
      if (pathname.startsWith(prefix)) {
        await serveStaticFile(root, pathname.slice(prefix.length), response);
        return;
      }
    }
    const path = pathname.replace(/\/$/, '');
    const json = (body: unknown) => {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(body, null, 2));
    };
    if (path === '/json' || path === '/json/list') {
      json((await registry.refresh()).map(describe));
    } else if (path === '/json/version') {
      json({ Browser: 'NativeScript DevTools', 'Protocol-Version': '1.3' });
    } else {
      response.writeHead(404).end();
    }
  });

  server.on('clientError', (_error, socket) => socket.destroy());

  server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    const prefix = [INSPECTOR_PATH, TAB_PATH].find((candidate) => pathname.startsWith(candidate));
    if (!isLocalHost(request.headers.host) || !isAllowedOrigin(request.headers.origin) || !prefix) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const targetId = decodeURIComponent(pathname.slice(prefix.length));
    wss.handleUpgrade(request, socket, head, (frontend) => {
      if (prefix === TAB_PATH) {
        const session = new TabSession(frontend, targetId, registry, options.logTraffic ? trafficLogger(targetId) : undefined);
        const sessions = tabSessions.get(targetId) ?? new Set();
        tabSessions.set(targetId, sessions.add(session));
        frontend.on('close', () => {
          sessions.delete(session);
          if (sessions.size === 0) tabSessions.delete(targetId);
        });
        return;
      }
      const host = [...(tabSessions.get(targetId) ?? [])].find((session) => session.attached);
      if (host) host.join(frontend);
      else bridge(frontend, targetId);
    });
  });

  const bridge = (frontend: WebSocket, targetId: string) => {
    const log = options.logTraffic ? trafficLogger(targetId) : undefined;
    const queued: string[] = [];
    let channel: Awaited<ReturnType<TargetRegistry['connect']>>['channel'] | null = null;
    let frontendClosed = false;

    frontend.on('message', (data) => {
      const message = data.toString();
      log?.('frontend→app', message);
      if (channel) channel.send(message);
      else queued.push(message);
    });
    frontend.on('close', () => {
      frontendClosed = true;
      channel?.close();
    });
    frontend.on('error', (error) => console.log(`[proxy] ${targetId}: DevTools socket error: ${error.message}`));

    registry.connect(targetId).then(
      (connection) => {
        if (frontendClosed) {
          connection.channel.close();
          return;
        }
        channel = connection.channel;
        channel.onMessage((message) => {
          log?.('app→frontend', message);
          frontend.send(message);
        });
        channel.onClose((reason) => frontend.close(1000, closeReason(reason)));
        for (const message of queued.splice(0)) channel.send(message);
      },
      (error: Error) => {
        console.error(`[proxy] ${targetId}: ${error.message}`);
        frontend.close(1011, closeReason(error.message));
      },
    );
  };

  port = await listen(server, options.preferredPort);
  return {
    port,
    webSocketUrl,
    tabWebSocketUrl,
    frontendUrl,
    close: () =>
      new Promise((resolve) => {
        for (const client of wss.clients) client.terminate();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function isLocalHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  return LOCAL_HOSTNAMES.has(hostHeader.replace(/:\d+$/, ''));
}

/** WebSocket close reasons are limited to 123 bytes. */
function closeReason(reason: string): string {
  return Buffer.from(reason).subarray(0, 123).toString();
}

function listen(server: http.Server, preferredPort: number): Promise<number> {
  const attempt = (port: number) =>
    new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve((server.address() as AddressInfo).port);
      });
    });
  return attempt(preferredPort).catch(() => attempt(0));
}

function trafficLogger(targetId: string) {
  return (direction: string, message: string) => {
    try {
      const parsed = JSON.parse(message) as { id?: number; method?: string; error?: unknown };
      const label = parsed.method ?? (parsed.error ? 'error' : 'result');
      console.log(`[cdp] ${targetId} ${direction} ${label}${parsed.id !== undefined ? ` #${parsed.id}` : ''}`);
    } catch {
      console.log(`[cdp] ${targetId} ${direction} <non-JSON ${message.length} chars>`);
    }
  };
}
