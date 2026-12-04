import { connectWebSocketChannel, type Channel } from './channel.ts';
import { connectIosSocketChannel } from './ios-socket.ts';

/** Somewhere a CDP stream can be dialled: a WebSocket URL, or a server speaking the iOS runtime's framing. */
export type Endpoint =
  | { kind: 'websocket'; url: string }
  | { kind: 'ios-socket'; host: string; port: number };

export function connectEndpoint(endpoint: Endpoint): Promise<Channel> {
  return endpoint.kind === 'websocket'
    ? connectWebSocketChannel(endpoint.url)
    : connectIosSocketChannel(endpoint.host, endpoint.port);
}

export function describeEndpoint(endpoint: Endpoint): string {
  if (endpoint.kind === 'websocket') return endpoint.url;
  return `${endpoint.host.includes(':') ? `[${endpoint.host}]` : endpoint.host}:${endpoint.port}`;
}
