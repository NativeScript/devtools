import type { ScreencastFrame } from './frames.ts';
import type { ScreencastStream } from './source.ts';

export interface ScreencastFrameParams {
  data: string;
  metadata: {
    offsetTop: number;
    pageScaleFactor: number;
    deviceWidth: number;
    deviceHeight: number;
    scrollOffsetX: number;
    scrollOffsetY: number;
    timestamp: number;
  };
  sessionId: number;
}

/**
 * Turns a host capture into CDP `Page.screencastFrame` events with the protocol's flow control:
 * one frame in flight until the frontend acks it; frames arriving meanwhile collapse to the latest.
 */
export class ScreencastRelay {
  private readonly stream: ScreencastStream;
  private readonly emit: (params: ScreencastFrameParams) => void;
  private nextFrameId = 1;
  private awaitingAck: number | null = null;
  private latest: ScreencastFrame | null = null;

  constructor(stream: ScreencastStream, emit: (params: ScreencastFrameParams) => void) {
    this.stream = stream;
    this.emit = emit;
    stream.onFrame((frame) => {
      if (this.awaitingAck === null) this.deliver(frame);
      else this.latest = frame;
    });
  }

  ack(frameId: number): void {
    if (frameId !== this.awaitingAck) return;
    this.awaitingAck = null;
    const next = this.latest;
    this.latest = null;
    if (next) this.deliver(next);
  }

  stop(): void {
    this.stream.stop();
  }

  private deliver(frame: ScreencastFrame): void {
    const sessionId = this.nextFrameId++;
    this.awaitingAck = sessionId;
    this.emit({
      data: frame.jpeg.toString('base64'),
      metadata: {
        offsetTop: 0,
        pageScaleFactor: 1,
        deviceWidth: frame.pointWidth,
        deviceHeight: frame.pointHeight,
        scrollOffsetX: 0,
        scrollOffsetY: 0,
        timestamp: frame.timestamp,
      },
      sessionId,
    });
  }
}
