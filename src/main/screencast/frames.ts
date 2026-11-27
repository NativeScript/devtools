export interface ScreencastFrame {
  /** Encoded JPEG size in pixels. */
  width: number;
  height: number;
  /** Device screen size in points, the coordinate space of the app's box models. */
  pointWidth: number;
  pointHeight: number;
  scale: number;
  /** Seconds. */
  timestamp: number;
  jpeg: Buffer;
}

/**
 * Parses sim-capture's stdout: per frame, a big-endian uint32 length and that many bytes of JSON
 * header, then a big-endian uint32 length and that many bytes of JPEG.
 */
export class ScreencastFrameDecoder {
  private pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): ScreencastFrame[] {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const frames: ScreencastFrame[] = [];
    let offset = 0;
    for (;;) {
      if (this.pending.length - offset < 4) break;
      const headerLength = this.pending.readUInt32BE(offset);
      const jpegLengthAt = offset + 4 + headerLength;
      if (this.pending.length < jpegLengthAt + 4) break;
      const jpegLength = this.pending.readUInt32BE(jpegLengthAt);
      const end = jpegLengthAt + 4 + jpegLength;
      if (this.pending.length < end) break;
      const header = JSON.parse(this.pending.toString('utf8', offset + 4, jpegLengthAt)) as Omit<ScreencastFrame, 'jpeg'>;
      frames.push({ ...header, jpeg: Buffer.from(this.pending.subarray(jpegLengthAt + 4, end)) });
      offset = end;
    }
    this.pending = this.pending.subarray(offset);
    return frames;
  }
}
