import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ManualConnectionRequest, Target } from '../../shared/types.ts';
import { devtoolsFrontendUrl } from '../frontend.ts';
import type { LauncherActions } from '../shell.ts';
import type { TargetRegistry } from '../targets/registry.ts';
import { serveStaticFile } from './static-files.ts';
import { TabSession } from './tab-session.ts';
import { nativeTargets } from '../native-debug/native-targets.ts';

/** Direct CDP passthrough: what /json/list advertises to other clients such as chrome://inspect. */
const INSPECTOR_PATH = '/inspector/';
/** For frontends running with targetType=tab; survives app restarts (see TabSession). */
const TAB_PATH = '/tab/';
const FRONTEND_PATH = '/frontend/';
const LAUNCHER_PATH = '/launcher/';
const MAX_API_BODY_BYTES = 64 * 1024;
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
  /** Whether a DevTools frontend is connected to the target's tab endpoint. */
  hasTabClient(targetId: string): boolean;
  close(): Promise<void>;
}

export interface ProxyOptions {
  preferredPort: number;
  /** Logs each CDP method crossing the proxy, for debugging transports. */
  logTraffic: boolean;
  /** Directory of the NativeScript DevTools frontend build, served under /frontend/. */
  frontendDist: string | null;
  /** Serves the launcher UI under /launcher/ and its HTTP API under /api/. */
  launcher?: {
    /** Built launcher (`out/renderer`); null when it has not been built. */
    root: string | null;
    actions: LauncherActions;
  };
}

/**
 * Serves Chrome's remote-debugging discovery endpoints (/json/list) and one CDP WebSocket per
 * target, bridging each to the app in whatever wire format its platform uses.
 */
export async function startProxyServer(registry: TargetRegistry, options: ProxyOptions): Promise<ProxyServer> {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  let port = 0;
  const tabClients = new Map<string, number>();
  /** By target id; a plain CDP client joins one of these instead of opening a second connection. */
  const tabSessions = new Map<string, Set<TabSession>>();

  const webSocketUrl = (targetId: string) => `ws://127.0.0.1:${port}${INSPECTOR_PATH}${encodeURIComponent(targetId)}`;
  const tabWebSocketUrl = (targetId: string) => `ws://127.0.0.1:${port}${TAB_PATH}${encodeURIComponent(targetId)}`;
  const frontendUrl = (targetId: string) =>
    devtoolsFrontendUrl(tabWebSocketUrl(targetId), options.frontendDist ? `http://127.0.0.1:${port}${FRONTEND_PATH.slice(0, -1)}` : null);
  const staticRoots = new Map<string, string>();
  if (options.frontendDist) staticRoots.set(FRONTEND_PATH, options.frontendDist);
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
    if (options.launcher && (await handleLauncherRequest(request, response, pathname, options.launcher))) return;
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

  const handleLauncherRequest = async (
    request: http.IncomingMessage,
    response: http.ServerResponse,
    pathname: string,
    launcher: NonNullable<ProxyOptions['launcher']>,
  ): Promise<boolean> => {
    if (pathname === '/') {
      response.writeHead(302, { Location: LAUNCHER_PATH }).end();
      return true;
    }
    if (pathname.startsWith(LAUNCHER_PATH)) {
      if (!launcher.root) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('The launcher UI has not been built. Run `npm run build`.\n');
      } else {
        await serveStaticFile(launcher.root, pathname.slice(LAUNCHER_PATH.length) || 'index.html', response);
      }
      return true;
    }
    if (!pathname.startsWith('/api/')) return false;

    const reply = (status: number, body: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(body ?? {}));
    };
    const route = `${request.method} ${pathname}`;
    // These open browser windows and connect to arbitrary endpoints, so like the inspector
    // sockets they must not be reachable from other web pages.
    if (request.method !== 'GET' && (!isAllowedOrigin(request.headers.origin) || !request.headers['content-type']?.startsWith('application/json'))) {
      reply(403, { error: 'Forbidden' });
      return true;
    }
    try {
      if (route === 'GET /api/targets') {
        reply(200, await launcher.actions.listTargets());
      } else if (route === 'GET /api/proxy') {
        reply(200, { port });
      } else if (route === 'POST /api/targets/open') {
        const { targetId } = (await readJson(request)) as { targetId?: unknown };
        if (typeof targetId !== 'string') throw new Error('targetId is required');
        reply(200, await launcher.actions.openTarget(targetId));
      } else if (route === 'POST /api/manual') {
        const body = (await readJson(request)) as Partial<ManualConnectionRequest>;
        if (typeof body.input !== 'string' || (body.kind !== 'websocket' && body.kind !== 'ios-socket')) {
          throw new Error('input and kind are required');
        }
        reply(200, await launcher.actions.connectManual({ input: body.input, kind: body.kind }));
      } else {
        reply(404, { error: 'Not found' });
      }
    } catch (error) {
      reply(400, { error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  };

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
        tabClients.set(targetId, (tabClients.get(targetId) ?? 0) + 1);
        frontend.on('close', () => {
          const remaining = (tabClients.get(targetId) ?? 1) - 1;
          if (remaining > 0) tabClients.set(targetId, remaining);
          else tabClients.delete(targetId);
        });
        const session = new TabSession(
          frontend,
          targetId,
          registry,
          options.logTraffic ? trafficLogger(targetId) : undefined,
          nativeTargets,
        );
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
    hasTabClient: (targetId) => tabClients.has(targetId),
    close: () =>
      new Promise((resolve) => {
        for (const client of wss.clients) client.terminate();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function readJson(request: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
      if (body.length > MAX_API_BODY_BYTES) {
        reject(new Error('Request body too large'));
        request.destroy();
      }
    });
    request.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    request.on('error', reject);
  });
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
