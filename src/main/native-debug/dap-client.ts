import { spawn, type ChildProcess } from 'node:child_process';

export interface DapMessage {
  seq: number;
  type: 'request' | 'response' | 'event';
  command?: string;
  event?: string;
  success?: boolean;
  message?: string;
  body?: any;
}

/** Speaks the Debug Adapter Protocol to `lldb-dap` over stdio. */
export class DapClient {
  private readonly process: ChildProcess;
  private seq = 1;
  private buffer = Buffer.alloc(0);
  private pending = new Map<number, (message: DapMessage) => void>();
  private eventListeners: ((message: DapMessage) => void)[] = [];
  private exitListeners: (() => void)[] = [];

  constructor(executable: string) {
    this.process = spawn(executable, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.process.stdout!.on('data', (chunk: Buffer) => this.onData(chunk));
    this.process.stderr!.on('data', (chunk: Buffer) => console.log(`[lldb-dap] ${chunk.toString().trim()}`));
    this.process.on('exit', () => {
      for (const resolve of this.pending.values())
        resolve({
          seq: 0,
          type: 'response',
          success: false,
          message: 'lldb-dap exited',
        });
      this.pending.clear();
      for (const listener of this.exitListeners) listener();
    });
  }

  onEvent(listener: (message: DapMessage) => void): void {
    this.eventListeners.push(listener);
  }

  onExit(listener: () => void): void {
    this.exitListeners.push(listener);
  }

  request(command: string, args?: unknown): Promise<DapMessage> {
    const seq = this.seq++;
    const payload = JSON.stringify({
      seq,
      type: 'request',
      command,
      arguments: args,
    });
    return new Promise((resolve) => {
      this.pending.set(seq, resolve);
      this.process.stdin!.write(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
    });
  }

  /** Resolves with the body, or rejects with lldb-dap's error message. */
  async call(command: string, args?: unknown): Promise<any> {
    const response = await this.request(command, args);
    if (!response.success) throw new Error(response.message ?? `${command} failed`);
    return response.body ?? {};
  }

  kill(): void {
    this.process.kill();
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const length = Number(
        this.buffer
          .subarray(0, headerEnd)
          .toString()
          .match(/Content-Length: (\d+)/i)?.[1],
      );
      if (this.buffer.length < headerEnd + 4 + length) return;
      const body = this.buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString();
      this.buffer = this.buffer.subarray(headerEnd + 4 + length);
      let message: DapMessage & { request_seq?: number };
      try {
        message = JSON.parse(body);
      } catch {
        continue;
      }
      if (message.type === 'response') {
        const resolve = this.pending.get(message.request_seq!);
        this.pending.delete(message.request_seq!);
        resolve?.(message);
      } else if (message.type === 'event') {
        for (const listener of this.eventListeners) listener(message);
      }
    }
  }
}
