import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ScreencastFrameDecoder, type ScreencastFrame } from '../src/main/screencast/frames.ts';
import { ScreencastRelay, type ScreencastFrameParams } from '../src/main/screencast/relay.ts';
import type { ScreencastStream } from '../src/main/screencast/source.ts';

function record(header: object, jpeg: Buffer): Buffer {
  const json = Buffer.from(JSON.stringify(header));
  const lengths = Buffer.alloc(8);
  lengths.writeUInt32BE(json.length, 0);
  lengths.writeUInt32BE(jpeg.length, 4);
  return Buffer.concat([lengths.subarray(0, 4), json, lengths.subarray(4), jpeg]);
}

const header = { width: 804, height: 1748, pointWidth: 402, pointHeight: 874, scale: 3, timestamp: 1.5 };

test('decodes frames split at arbitrary points', () => {
  const stream = Buffer.concat([record(header, Buffer.from([0xff, 0xd8, 1, 2])), record({ ...header, timestamp: 2 }, Buffer.from([3]))]);
  const decoder = new ScreencastFrameDecoder();
  const frames: ScreencastFrame[] = [];
  for (let offset = 0; offset < stream.length; offset += 5) frames.push(...decoder.push(stream.subarray(offset, offset + 5)));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].pointWidth, 402);
  assert.deepEqual([...frames[0].jpeg], [0xff, 0xd8, 1, 2]);
  assert.equal(frames[1].timestamp, 2);
});

function fakeStream() {
  let frameListener: (frame: ScreencastFrame) => void = () => {};
  let stopped = false;
  const stream: ScreencastStream = {
    onFrame: (listener) => (frameListener = listener),
    onEnd: () => {},
    stop: () => (stopped = true),
  };
  return { stream, push: (timestamp: number) => frameListener({ ...header, timestamp, jpeg: Buffer.from([timestamp]) }), stopped: () => stopped };
}

test('keeps one frame in flight and collapses the backlog to the latest', () => {
  const { stream, push, stopped } = fakeStream();
  const sent: ScreencastFrameParams[] = [];
  const relay = new ScreencastRelay(stream, (params) => sent.push(params));

  push(1);
  push(2);
  push(3);
  assert.deepEqual(sent.map((p) => p.metadata.timestamp), [1]);
  assert.equal(sent[0].metadata.deviceWidth, 402);
  assert.equal(sent[0].data, Buffer.from([1]).toString('base64'));

  relay.ack(999);
  assert.equal(sent.length, 1);
  relay.ack(sent[0].sessionId);
  assert.deepEqual(sent.map((p) => p.metadata.timestamp), [1, 3]);

  relay.ack(sent[1].sessionId);
  push(4);
  assert.deepEqual(sent.map((p) => p.metadata.timestamp), [1, 3, 4]);

  relay.stop();
  assert.ok(stopped());
});
