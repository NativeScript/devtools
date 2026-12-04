import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Target } from '../../shared/types.ts';
import { devtoolsFrontendUrl } from '../frontend.ts';
import { resolveManualEndpoint } from '../targets/manual.ts';
import type { EndpointOverride, TargetRegistry } from '../targets/registry.ts';
import { describeEndpoint, type Endpoint } from './endpoint.ts';
import { serveStaticFile } from './static-files.ts';
import { TabSession } from './tab-session.ts';

/** Direct CDP passthrough: what /json/list advertises to other clients such as chrome://inspect. */
const INSPECTOR_PATH = '/inspector/';
/** For frontends running with targetType=tab; survives app restarts (see TabSession). */
const TAB_PATH = '/tab/';
const FRONTEND_PATH = '/frontend/';
/** Loaded by the frontend's Angular panel, from the same origin so it can postMessage freely. */
const ANGULAR_DEVTOOLS_PATH = '/angular-devtools/';
/** Where external processes register the endpoint to dial for an app (see TargetRegistry.connect). */
const ENDPOINTS_PATH = '/endpoints';
const MAX_REGISTRATION_BYTES = 16 * 1024;
const MAX_DISCARDED_BYTES = 1024 * 1024;
const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1']);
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
      nativescript: {
        platform: target.platform,
        deviceId: target.deviceId,
        deviceName: target.deviceName,
        appId: target.appId,
        ...(target.via ? { via: target.via } : {}),
      },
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
    if (path === ENDPOINTS_PATH) {
      await handleEndpoints(request, response);
      return;
    }
    if (path === '/json' || path === '/json/list') {
      json((await registry.refresh()).map(describe));
    } else if (path === '/json/version') {
      json({ Browser: 'NativeScript DevTools', 'Protocol-Version': '1.3' });
    } else {
      response.writeHead(404).end();
    }
  });

  /**
   * GET lists, PUT registers (JSON body), DELETE ?deviceId=…&appId=… unregisters. PUT and DELETE
   * are never simple cross-origin requests, so a web page can't send them without a preflight,
   * which this server doesn't answer; the Origin check also covers browsers that skip it.
   */
  const handleEndpoints = async (request: http.IncomingMessage, response: http.ServerResponse) => {
    const send = (status: number, body?: unknown) => {
      if (body === undefined) {
        response.writeHead(status).end();
        return;
      }
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(body, null, 2));
    };
    if (!isAllowedOrigin(request.headers.origin)) {
      send(403);
      return;
    }
    const url = new URL(request.url ?? '/', 'http://localhost');
    switch (request.method) {
      case 'GET':
        send(200, registry.endpoints().map(describeOverride));
        return;
      case 'PUT': {
        if (!/^application\/json\b/.test(request.headers['content-type'] ?? '')) {
          send(415, { error: 'Expected Content-Type: application/json' });
          return;
        }
        let body: string;
        try {
          body = await readBody(request);
        } catch (error) {
          send(413, { error: (error as Error).message });
          return;
        }
        try {
          const override = await parseRegistration(body, port);
          registry.setEndpoint(override);
          send(200, describeOverride(override));
        } catch (error) {
          send(400, { error: (error as Error).message });
        }
        return;
      }
      case 'DELETE': {
        const deviceId = url.searchParams.get('deviceId');
        const appId = url.searchParams.get('appId');
        if (!deviceId || !appId) {
          send(400, { error: 'Expected deviceId and appId query parameters' });
          return;
        }
        send(registry.removeEndpoint(deviceId, appId) ? 204 : 404);
        return;
      }
      default:
        response.writeHead(405, { Allow: 'GET, PUT, DELETE' }).end();
    }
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
        new TabSession(frontend, targetId, registry, options.logTraffic ? trafficLogger(targetId) : undefined);
      } else {
        bridge(frontend, targetId);
      }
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

/**
 * Rejects once the body passes MAX_REGISTRATION_BYTES. The rest is read and dropped rather than left
 * unread, since closing a socket with unread data resets it and the client loses the error response;
 * past MAX_DISCARDED_BYTES the connection is cut anyway.
 */
function readBody(request: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    let discarded = -1;
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      if (discarded < 0 && body.length + chunk.length <= MAX_REGISTRATION_BYTES) {
        body += chunk;
        return;
      }
      if (discarded < 0) {
        discarded = 0;
        reject(new Error(`Body larger than ${MAX_REGISTRATION_BYTES} bytes`));
      }
      discarded += chunk.length;
      if (discarded > MAX_DISCARDED_BYTES) request.destroy();
    });
    request.on('end', () => resolve(body));
    request.on('error', reject);
  });
}

/**
 * `{ deviceId, appId, url, kind?, owner? }`. `kind` is `websocket` (the default, a ws:// URL) or
 * `ios-socket` (`host:port` of a server speaking the NativeScript iOS runtime's framing).
 * The endpoint must be on this machine: DevTools sessions, with the app's sources and the power to
 * evaluate in it, are relayed there. It must not be this proxy, which would dial itself in a loop.
 */
async function parseRegistration(body: string, proxyPort: number): Promise<EndpointOverride> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch {
    throw new Error('Body is not JSON');
  }
  const { deviceId, appId, url, kind = 'websocket', owner } = parsed ?? {};
  if (typeof deviceId !== 'string' || !deviceId || typeof appId !== 'string' || !appId) {
    throw new Error('Expected deviceId and appId strings');
  }
  if (typeof url !== 'string' || !url) throw new Error('Expected a url string');
  if (owner !== undefined && (typeof owner !== 'string' || owner.length > 100)) throw new Error('Expected owner to be a short string');
  if (kind !== 'websocket' && kind !== 'ios-socket') throw new Error(`Unknown kind ${String(kind)}`);
  if (kind === 'websocket' && !/^wss?:\/\//.test(url)) throw new Error('Expected a ws:// or wss:// url');

  // Taken as given: a tool's own URL may carry a `ws=` parameter, which manual connections unwrap.
  const endpoint: Endpoint =
    kind === 'websocket' ? { kind, url: new URL(url).toString() } : await resolveManualEndpoint({ kind, input: url });
  const address =
    endpoint.kind === 'websocket'
      ? new URL(endpoint.url)
      : { hostname: endpoint.host, port: String(endpoint.port), protocol: 'tcp:' };
  const hostname = address.hostname.replace(/^\[|\]$/g, '');
  const port = Number(address.port || (address.protocol === 'wss:' ? 443 : 80));
  if (!LOOPBACK_HOSTNAMES.has(hostname)) throw new Error('The endpoint must be on this machine (127.0.0.1, localhost or ::1)');
  if (port === proxyPort) throw new Error('The endpoint must not be this proxy');
  return { deviceId, appId, endpoint, ...(owner ? { owner } : {}) };
}

function describeOverride(override: EndpointOverride) {
  return {
    deviceId: override.deviceId,
    appId: override.appId,
    kind: override.endpoint.kind,
    url: describeEndpoint(override.endpoint),
    ...(override.owner ? { owner: override.owner } : {}),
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
