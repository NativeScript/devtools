import WebSocket from 'ws';

/** A bidirectional CDP message stream to a running app, independent of its wire format. */
export interface Channel {
  send(message: string): void;
  close(): void;
  onMessage(listener: (message: string) => void): void;
  onClose(listener: (reason: string) => void): void;
}

export class ChannelBase {
  private messageListeners: ((message: string) => void)[] = [];
  private closeListeners: ((reason: string) => void)[] = [];
  private closed = false;

  onMessage(listener: (message: string) => void): void {
    this.messageListeners.push(listener);
  }

  onClose(listener: (reason: string) => void): void {
    this.closeListeners.push(listener);
  }

  protected emitMessage(message: string): void {
    for (const listener of this.messageListeners) listener(message);
  }

  protected emitClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners) listener(reason);
  }
}

export function connectWebSocketChannel(url: string, timeoutMs = 5000): Promise<Channel> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: timeoutMs });

    class WebSocketChannel extends ChannelBase implements Channel {
      constructor() {
        super();
        socket.on('message', (data) => this.emitMessage(data.toString()));
        socket.on('close', (_code, reason) => this.emitClose(reason.toString() || 'connection closed'));
        socket.on('error', (error) => this.emitClose(error.message));
      }
      send(message: string): void {
        if (socket.readyState === WebSocket.OPEN) socket.send(message);
      }
      close(): void {
        socket.close();
      }
    }

    socket.once('open', () => {
      socket.removeListener('error', reject);
      resolve(new WebSocketChannel());
    });
    socket.once('error', reject);
  });
}
