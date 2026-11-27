import net from 'node:net';
import { ChannelBase, type Channel } from './channel.ts';

/**
 * Wire format of the NativeScript iOS runtime's inspector server
 * (ns-v8ios-runtime NativeScript/inspector/InspectorServer.mm): each message is a
 * big-endian uint32 byte length followed by that many bytes of UTF-16LE text.
 */
export function encodeIosMessage(message: string): Buffer {
  const body = Buffer.from(message, 'utf16le');
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

export class IosMessageDecoder {
  private pending: Buffer = Buffer.alloc(0);

  /** Returns every message completed by `chunk`; partial data is kept for the next call. */
  push(chunk: Buffer): string[] {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const messages: string[] = [];
    let offset = 0;
    while (this.pending.length - offset >= 4) {
      const length = this.pending.readUInt32BE(offset);
      if (this.pending.length - offset - 4 < length) break;
      messages.push(this.pending.toString('utf16le', offset + 4, offset + 4 + length));
      offset += 4 + length;
    }
    this.pending = this.pending.subarray(offset);
    return messages;
  }
}

class IosSocketChannel extends ChannelBase implements Channel {
  private readonly socket: net.Socket;

  constructor(socket: net.Socket) {
    super();
    this.socket = socket;
    const decoder = new IosMessageDecoder();
    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) this.emitMessage(message);
    });
    socket.on('close', () => this.emitClose('app closed the inspector connection'));
    socket.on('error', (error) => this.emitClose(error.message));
  }

  send(message: string): void {
    if (!this.socket.destroyed) this.socket.write(encodeIosMessage(message));
  }

  close(): void {
    this.socket.destroy();
  }
}

export function connectIosSocketChannel(host: string, port: number, timeoutMs = 5000): Promise<Channel> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    socket.setNoDelay(true);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Timed out connecting to ${host}:${port}`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeListener('error', onError);
      resolve(new IosSocketChannel(socket));
    });
    const onError = (error: Error) => {
      clearTimeout(timer);
      reject(error);
    };
    socket.once('error', onError);
  });
}
