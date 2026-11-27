import type { ScreencastFrame } from './frames.ts';

export interface ScreencastOptions {
  /** 0–100, as in CDP `Page.startScreencast`. */
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
}

/** A host-side capture of a target's screen, so the app never has to render frames itself. */
export interface ScreencastStream {
  onFrame(listener: (frame: ScreencastFrame) => void): void;
  onEnd(listener: (reason: string) => void): void;
  stop(): void;
}
