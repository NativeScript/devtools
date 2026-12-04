import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { ChannelBase, type Channel } from '../src/main/proxy/channel.ts';
import { TabSession } from '../src/main/proxy/tab-session.ts';
import type { ScreencastFrame } from '../src/main/screencast/frames.ts';
import type { ScreencastStream } from '../src/main/screencast/source.ts';
import type { TargetRegistry } from '../src/main/targets/registry.ts';

class FakeApp extends ChannelBase implements Channel {
  sent: Record<string, any>[] = [];
  /** How many messages the app had received when the proxy closed the connection. */
  closedAfter: number | null = null;
  answerDebugger = true;
  send(message: string): void {
    const parsed = JSON.parse(message);
    this.sent.push(parsed);
    if (this.answerDebugger && (parsed.method === 'Debugger.resume' || parsed.method === 'Debugger.disable')) {
      queueMicrotask(() => this.reply({ id: parsed.id, result: {} }));
    }
    if (parsed.method?.startsWith('Profiler.')) {
      const result = parsed.method === 'Profiler.stop' ? { profile: { nodes: [], startTime: 10, endTime: 50, samples: [], timeDeltas: [] } } : {};
      queueMicrotask(() => this.reply({ id: parsed.id, result }));
    }
  }
  close(): void {
    this.closedAfter ??= this.sent.length;
    this.emitClose('closed by proxy');
  }
  reply(message: unknown): void {
    this.emitMessage(JSON.stringify(message));
  }
  exit(): void {
    this.emitClose('app exited');
  }
}

async function setup(options: { screencast?: (stopped: () => void) => ScreencastStream | null } = {}) {
  const apps: FakeApp[] = [];
  let running = true;
  const registry = {
    async startScreencast() {
      return options.screencast?.(() => {}) ?? null;
    },
    async connect() {
      if (!running) throw new Error('not running');
      const app = new FakeApp();
      apps.push(app);
      return { target: { appName: 'Test App' }, channel: app };
    },
  } as unknown as TargetRegistry;

  const server = new WebSocketServer({ port: 0 });
  server.on('connection', (socket) => new TabSession(socket, 'ios-simulator:sim:app', registry));
  await new Promise((resolve) => server.once('listening', resolve));
  const frontend = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const received: Record<string, any>[] = [];
  const waiters: { predicate: (m: Record<string, any>) => boolean; resolve: (m: Record<string, any>) => void }[] = [];
  frontend.on('message', (data) => {
    const message = JSON.parse(data.toString());
    received.push(message);
    for (const waiter of waiters.splice(0)) {
      if (waiter.predicate(message)) waiter.resolve(message);
      else waiters.push(waiter);
    }
  });
  await new Promise((resolve) => frontend.once('open', resolve));

  const next = (predicate: (m: Record<string, any>) => boolean) =>
    new Promise<Record<string, any>>((resolve) => {
      const existing = received.find(predicate);
      if (existing) resolve(existing);
      else waiters.push({ predicate, resolve });
    });
  const send = (message: unknown) => frontend.send(JSON.stringify(message));
  const close = () => {
    frontend.close();
    server.close();
  };
  const closeFrontend = () =>
    new Promise((resolve) => {
      frontend.once('close', resolve);
      frontend.close();
    });
  return { apps, next, send, close, closeFrontend, setRunning: (value: boolean) => (running = value) };
}

test('attaches the app as a page target and routes its session', async () => {
  const { apps, next, send, close } = await setup();
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    assert.deepEqual((await next((m) => m.id === 1)).result, {});
    const attached = await next((m) => m.method === 'Target.attachedToTarget');
    assert.equal(attached.params.targetInfo.type, 'page');
    const { sessionId } = attached.params;

    send({ id: 2, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(apps[0].sent, [{ id: 2, method: 'Runtime.evaluate', params: { expression: '1' } }]);

    apps[0].reply({ id: 2, result: { result: { type: 'number', value: 1 } } });
    assert.equal((await next((m) => m.id === 2)).sessionId, sessionId);

    send({ id: 3, method: 'Browser.getVersion' });
    assert.equal((await next((m) => m.id === 3)).error.code, -32601);
  } finally {
    close();
  }
});

test('detaches on app exit, fails in-flight requests, and re-attaches when the app is back', async () => {
  const { apps, next, send, close, setRunning } = await setup();
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const first = (await next((m) => m.method === 'Target.attachedToTarget')).params;

    send({ id: 2, method: 'Debugger.enable', sessionId: first.sessionId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    setRunning(false);
    apps[0].exit();

    assert.match((await next((m) => m.id === 2)).error.message, /Target closed/);
    const detached = await next((m) => m.method === 'Target.detachedFromTarget');
    assert.equal(detached.params.sessionId, first.sessionId);

    send({ id: 3, method: 'Runtime.evaluate', sessionId: first.sessionId });
    assert.equal((await next((m) => m.id === 3)).error.code, -32001);

    setRunning(true);
    const second = (
      await next((m) => m.method === 'Target.attachedToTarget' && m.params.sessionId !== first.sessionId)
    ).params;
    assert.notEqual(second.targetInfo.targetId, first.targetInfo.targetId);
    assert.equal(apps.length, 2);
  } finally {
    close();
  }
});

test('records Performance traces as V8 CPU profiles without leaking proxy replies', async () => {
  const { apps, next, send, close } = await setup();
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    await next((m) => m.method === 'Target.attachedToTarget');

    send({ id: 2, method: 'Tracing.start', params: { transferMode: 'ReportEvents' } });
    assert.deepEqual((await next((m) => m.id === 2)).result, {});
    send({ id: 3, method: 'Tracing.end' });
    const collected = await next((m) => m.method === 'Tracing.dataCollected');
    const [event] = collected.params.value;
    assert.equal(event.name, 'CpuProfile');
    assert.equal(event.dur, 40);
    assert.deepEqual(event.args.data.cpuProfile.samples, []);
    assert.equal((await next((m) => m.method === 'Tracing.tracingComplete')).params.dataLossOccurred, false);

    assert.deepEqual(
      apps[0].sent.map((m) => m.method),
      ['Profiler.enable', 'Profiler.setSamplingInterval', 'Profiler.start', 'Profiler.stop'],
    );
    assert.ok(apps[0].sent.every((m) => m.id >= 1_000_000_000));
  } finally {
    close();
  }
});

test('serves screencasts from a host capture without involving the app', async () => {
  let pushFrame: (frame: ScreencastFrame) => void = () => {};
  let stopped = false;
  const { apps, next, send, close } = await setup({
    screencast: () => ({
      onFrame: (listener) => (pushFrame = listener),
      onEnd: () => {},
      stop: () => (stopped = true),
    }),
  });
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const { sessionId } = (await next((m) => m.method === 'Target.attachedToTarget')).params;

    send({ id: 2, method: 'Page.startScreencast', params: { format: 'jpeg', quality: 80 }, sessionId });
    assert.deepEqual((await next((m) => m.id === 2)).result, {});
    pushFrame({ width: 4, height: 8, pointWidth: 2, pointHeight: 4, scale: 2, timestamp: 1, jpeg: Buffer.from([1]) });
    const frame = await next((m) => m.method === 'Page.screencastFrame');
    assert.equal(frame.sessionId, sessionId);
    assert.equal(frame.params.metadata.deviceHeight, 4);

    send({ id: 3, method: 'Page.screencastFrameAck', params: { sessionId: frame.params.sessionId }, sessionId });
    await next((m) => m.id === 3);
    send({ id: 4, method: 'Page.stopScreencast', sessionId });
    await next((m) => m.id === 4);
    assert.ok(stopped);
    assert.deepEqual(apps[0].sent, []);
  } finally {
    close();
  }
});

test('leaves screencasts to the app when the target has no host capture', async () => {
  const { apps, next, send, close } = await setup();
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const { sessionId } = (await next((m) => m.method === 'Target.attachedToTarget')).params;
    send({ id: 2, method: 'Page.startScreencast', params: {}, sessionId });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(apps[0].sent.map((m) => m.method), ['Page.startScreencast']);
  } finally {
    close();
  }
});

test('answers DOM.resolveNode with the remote object core looks up', async () => {
  const { apps, next, send, close } = await setup();
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const { sessionId } = (await next((m) => m.method === 'Target.attachedToTarget')).params;

    send({ id: 2, method: 'DOM.resolveNode', params: { nodeId: 7, objectGroup: 'elements' }, sessionId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const [evaluate] = apps[0].sent;
    assert.equal(evaluate.method, 'Runtime.evaluate');
    assert.match(evaluate.params.expression, /getViewById\?\.\(7\)$/);
    assert.equal(evaluate.params.objectGroup, 'elements');
    apps[0].reply({ id: evaluate.id, result: { result: { type: 'object', className: 'Label', objectId: '1.1.1' } } });
    assert.deepEqual((await next((m) => m.id === 2)).result, { object: { type: 'object', className: 'Label', objectId: '1.1.1' } });

    send({ id: 3, method: 'DOM.resolveNode', params: { backendNodeId: 8 }, sessionId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    apps[0].reply({ id: apps[0].sent[1].id, result: { result: { type: 'undefined' } } });
    assert.ok((await next((m) => m.id === 3)).error);
  } finally {
    close();
  }
});

test('resumes the app and disables the debugger when the frontend leaves', async () => {
  const { apps, next, send, close, closeFrontend } = await setup();
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const { sessionId } = (await next((m) => m.method === 'Target.attachedToTarget')).params;
    send({ id: 2, method: 'Debugger.enable', sessionId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    apps[0].reply({ id: 2, result: { debuggerId: 'd' } });
    apps[0].reply({ method: 'Debugger.paused', params: { callFrames: [], reason: 'other' } });

    await closeFrontend();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const released = apps[0].sent.slice(1);
    assert.deepEqual(released.map((m) => m.method), ['Debugger.resume', 'Debugger.disable']);
    assert.ok(released.every((m) => m.id >= 1_000_000_000));
    assert.equal(apps[0].closedAfter, 3);
  } finally {
    close();
  }
});

test('closes the app connection even when the app does not answer the release', async () => {
  const { apps, next, send, close, closeFrontend } = await setup();
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    await next((m) => m.method === 'Target.attachedToTarget');
    apps[0].answerDebugger = false;

    await closeFrontend();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(apps[0].closedAfter, null);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(apps[0].closedAfter, 2);
  } finally {
    close();
  }
});
