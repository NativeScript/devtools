import type { ManualConnectionRequest, Target } from '../../shared/types.ts';
import { connectWebSocketChannel, type Channel } from '../proxy/channel.ts';
import { connectIosSocketChannel } from '../proxy/ios-socket.ts';
import type { TargetProvider } from './provider.ts';

export type ManualEndpoint =
  | { kind: 'websocket'; url: string }
  | { kind: 'ios-socket'; host: string; port: number };

/**
 * Accepts what people typically paste: a ws:// or wss:// URL, a DevTools frontend URL
 * carrying a `ws=`/`wss=` parameter, or host:port. For a WebSocket, a bare host:port is
 * resolved through that host's /json/list when it has one.
 */
export async function resolveManualEndpoint(request: ManualConnectionRequest): Promise<ManualEndpoint> {
  const input = request.input.trim();
  if (!input) throw new Error('Enter a URL or host:port');

  if (request.kind === 'ios-socket') {
    const { host, port } = parseHostPort(input.replace(/^tcp:\/\//, ''));
    return { kind: 'ios-socket', host, port };
  }

  const fromFrontendUrl = input.match(/[?&](wss?)=([^&#]+)/);
  if (fromFrontendUrl) {
    return { kind: 'websocket', url: `${fromFrontendUrl[1]}://${decodeURIComponent(fromFrontendUrl[2])}` };
  }
  if (/^wss?:\/\//.test(input)) {
    return { kind: 'websocket', url: new URL(input).toString() };
  }

  const { host, port } = parseHostPort(input.replace(/^https?:\/\//, '').replace(/\/.*$/, ''));
  const listed = await firstListedWebSocket(host, port);
  return { kind: 'websocket', url: listed ?? `ws://${formatHost(host)}:${port}` };
}

function parseHostPort(value: string): { host: string; port: number } {
  const match = value.match(/^(?:(?:\[([^\]]+)\]|([^:/]+)):)?(\d+)$/);
  const port = Number(match?.[3]);
  if (!match || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Expected host:port, got "${value}"`);
  }
  return { host: match[1] ?? match[2] ?? '127.0.0.1', port };
}

function formatHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

async function firstListedWebSocket(host: string, port: number): Promise<string | undefined> {
  try {
    const response = await fetch(`http://${formatHost(host)}:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return undefined;
    const targets = (await response.json()) as { webSocketDebuggerUrl?: string }[];
    return targets.find((target) => target.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
  } catch {
    return undefined;
  }
}

export class ManualProvider implements TargetProvider {
  readonly platform = 'manual' as const;
  private endpoints = new Map<string, { target: Target; endpoint: ManualEndpoint }>();

  add(endpoint: ManualEndpoint): Target {
    const address = endpoint.kind === 'websocket' ? endpoint.url : `${formatHost(endpoint.host)}:${endpoint.port}`;
    const id = `manual:${endpoint.kind}:${address}`;
    const existing = this.endpoints.get(id);
    if (existing) return existing.target;
    const target: Target = {
      id,
      platform: this.platform,
      deviceId: 'manual',
      deviceName: 'Manual connections',
      appId: address,
      appName: endpoint.kind === 'websocket' ? 'WebSocket' : 'NativeScript iOS socket',
      inspectorListening: true,
    };
    this.endpoints.set(id, { target, endpoint });
    return target;
  }

  async list(): Promise<Target[]> {
    return [...this.endpoints.values()].map((entry) => entry.target);
  }

  async connect(target: Target): Promise<Channel> {
    const entry = this.endpoints.get(target.id);
    if (!entry) throw new Error(`Unknown manual target ${target.id}`);
    const { endpoint } = entry;
    return endpoint.kind === 'websocket'
      ? connectWebSocketChannel(endpoint.url)
      : connectIosSocketChannel(endpoint.host, endpoint.port);
  }
}
