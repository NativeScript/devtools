import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { ChannelBase, type Channel } from '../src/main/proxy/channel.ts';
import type { ExtraTarget, ExtraTargetProvider } from '../src/main/proxy/extra-target.ts';
import { TabSession } from '../src/main/proxy/tab-session.ts';
import type { ScreencastFrame } from '../src/main/screencast/frames.ts';
import type { ScreencastStream } from '../src/main/screencast/source.ts';
import type { NativeLogEntry, NativeLogStream } from '../src/main/targets/native-logs.ts';
import type { TargetRegistry } from '../src/main/targets/registry.ts';

/** How the app answers `NativeScript.collectTraceEvents`: with these events, a -32601 error, or never. */
type TraceEventsAnswer = Record<string, any>[] | 'error' | 'silent';

class FakeApp extends ChannelBase implements Channel {
  sent: Record<string, any>[] = [];
  private readonly traceEvents: TraceEventsAnswer;
  constructor(traceEvents: TraceEventsAnswer = 'error') {
    super();
    this.traceEvents = traceEvents;
  }
  send(message: string): void {
    const parsed = JSON.parse(message);
    this.sent.push(parsed);
    if (parsed.method?.startsWith('Profiler.')) {
      const result = parsed.method === 'Profiler.stop' ? { profile: { nodes: [], startTime: 10, endTime: 50, samples: [], timeDeltas: [] } } : {};
      queueMicrotask(() => this.reply({ id: parsed.id, result }));
    }
    if (parsed.method === 'NativeScript.collectTraceEvents' && this.traceEvents !== 'silent') {
      const answer =
        this.traceEvents === 'error'
          ? { error: { code: -32601, message: `'${parsed.method}' wasn't found` } }
          : { result: { events: this.traceEvents } };
      queueMicrotask(() => this.reply({ id: parsed.id, ...answer }));
    }
  }
  close(): void {
    this.emitClose('closed by proxy');
  }
  reply(message: unknown): void {
    this.emitMessage(JSON.stringify(message));
  }
  exit(): void {
    this.emitClose('app exited');
  }
}

class FakeLogStream implements NativeLogStream {
  listeners: ((entry: NativeLogEntry) => void)[] = [];
  stopped = false;
  onEntry(listener: (entry: NativeLogEntry) => void): void {
    this.listeners.push(listener);
  }
  stop(): void {
    this.stopped = true;
  }
  emit(text: string): void {
    for (const listener of this.listeners) listener({ source: 'other', level: 'warning', text, timestamp: 1 });
  }
}

async function setup(
  options: {
    screencast?: (stopped: () => void) => ScreencastStream | null;
    logs?: () => NativeLogStream | null;
    extraTargets?: ExtraTargetProvider;
    traceEvents?: TraceEventsAnswer;
  } = {},
) {
  const apps: FakeApp[] = [];
  let running = true;
  const registry = {
    async startScreencast() {
      return options.screencast?.(() => {}) ?? null;
    },
    async logs() {
      return options.logs?.() ?? null;
    },
    async connect() {
      if (!running) throw new Error('not running');
      const app = new FakeApp(options.traceEvents);
      apps.push(app);
      return { target: { appName: 'Test App' }, channel: app };
    },
  } as unknown as TargetRegistry;

  const server = new WebSocketServer({ port: 0 });
  server.on('connection', (socket) => new TabSession(socket, 'ios-simulator:sim:app', registry, undefined, options.extraTargets));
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
  return { apps, next, send, close, received, setRunning: (value: boolean) => (running = value) };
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
    assert.equal(collected.params.value.length, 1);
    const [event] = collected.params.value;
    assert.equal(event.name, 'CpuProfile');
    assert.equal(event.dur, 40);
    assert.deepEqual(event.args.data.cpuProfile.samples, []);
    assert.equal((await next((m) => m.method === 'Tracing.tracingComplete')).params.dataLossOccurred, false);

    assert.deepEqual(
      apps[0].sent.map((m) => m.method),
      ['Profiler.enable', 'Profiler.setSamplingInterval', 'Profiler.start', 'Profiler.stop', 'NativeScript.collectTraceEvents'],
    );
    assert.ok(apps[0].sent.every((m) => m.id >= 1_000_000_000));
  } finally {
    close();
  }
});

test('appends the trace events the app adds after the CPU profile', async () => {
  const marker = { cat: 'blink.user_timing', name: 'layout', ph: 'X', pid: 1, tid: 1, ts: 20, dur: 5, args: {} };
  const { apps, next, send, close } = await setup({ traceEvents: [marker, 42, null] as Record<string, any>[] });
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    await next((m) => m.method === 'Target.attachedToTarget');

    send({ id: 2, method: 'Tracing.start', params: { transferMode: 'ReportEvents' } });
    await next((m) => m.id === 2);
    send({ id: 3, method: 'Tracing.end' });
    const collected = await next((m) => m.method === 'Tracing.dataCollected');
    assert.deepEqual(
      collected.params.value.map((e: Record<string, any>) => e.name),
      ['CpuProfile', 'layout'],
    );
    assert.deepEqual(collected.params.value[1], marker);
    assert.equal((await next((m) => m.method === 'Tracing.tracingComplete')).params.dataLossOccurred, false);

    const request = apps[0].sent.find((m) => m.method === 'NativeScript.collectTraceEvents');
    assert.deepEqual(request?.params, { startTime: 10, endTime: 50 });
    assert.ok(apps[0].sent.every((m) => m.id >= 1_000_000_000));
  } finally {
    close();
  }
});

test('finishes the recording when the app never sends trace events, and drops a late reply', async () => {
  const { apps, received, next, send, close } = await setup({ traceEvents: 'silent' });
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    await next((m) => m.method === 'Target.attachedToTarget');

    send({ id: 2, method: 'Tracing.start', params: { transferMode: 'ReportEvents' } });
    await next((m) => m.id === 2);
    send({ id: 3, method: 'Tracing.end' });
    const collected = await next((m) => m.method === 'Tracing.dataCollected');
    assert.deepEqual(
      collected.params.value.map((e: Record<string, any>) => e.name),
      ['CpuProfile'],
    );
    await next((m) => m.method === 'Tracing.tracingComplete');

    const request = apps[0].sent.find((m) => m.method === 'NativeScript.collectTraceEvents');
    apps[0].reply({ id: request?.id, result: { events: [{ name: 'late' }] } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(!received.some((m) => m.id === request?.id));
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

test('passes DOM.resolveNode to the app, and looks the view up when the app has no object for it', async () => {
  const { apps, next, send, close } = await setup();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const { sessionId } = (await next((m) => m.method === 'Target.attachedToTarget')).params;

    send({ id: 2, method: 'DOM.resolveNode', params: { nodeId: 6, objectGroup: 'elements' }, sessionId });
    await settle();
    const [native] = apps[0].sent;
    assert.equal(native.method, 'DOM.resolveNode');
    assert.deepEqual(native.params, { nodeId: 6, objectGroup: 'elements' });
    apps[0].reply({ id: native.id, result: { object: { type: 'object', subtype: 'node', objectId: '1.1.0' } } });
    assert.deepEqual((await next((m) => m.id === 2)).result, { object: { type: 'object', subtype: 'node', objectId: '1.1.0' } });
    assert.equal(apps[0].sent.length, 1);

    send({ id: 3, method: 'DOM.resolveNode', params: { nodeId: 7, objectGroup: 'elements' }, sessionId });
    await settle();
    apps[0].reply({ id: apps[0].sent[1].id, result: null });
    await settle();
    const evaluate = apps[0].sent[2];
    assert.equal(evaluate.method, 'Runtime.evaluate');
    assert.match(evaluate.params.expression, /getViewById\?\.\(7\)$/);
    assert.equal(evaluate.params.objectGroup, 'elements');
    apps[0].reply({ id: evaluate.id, result: { result: { type: 'object', className: 'Label', objectId: '1.1.1' } } });
    assert.deepEqual((await next((m) => m.id === 3)).result, { object: { type: 'object', className: 'Label', objectId: '1.1.1' } });

    send({ id: 4, method: 'DOM.resolveNode', params: { backendNodeId: 8 }, sessionId });
    await settle();
    apps[0].reply({ id: apps[0].sent[3].id, error: { code: -32000, message: 'No node with the given id found' } });
    await settle();
    apps[0].reply({ id: apps[0].sent[4].id, result: { result: { type: 'undefined' } } });
    assert.ok((await next((m) => m.id === 4)).error);
  } finally {
    close();
  }
});

test('arms the runtime for a heap snapshot before forwarding it, and still forwards when it cannot', async () => {
  const { apps, next, send, close } = await setup();
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const { sessionId } = (await next((m) => m.method === 'Target.attachedToTarget')).params;

    send({ id: 2, method: 'HeapProfiler.takeHeapSnapshot', params: { reportProgress: true }, sessionId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(apps[0].sent.length, 1);
    const [prepare] = apps[0].sent;
    assert.equal(prepare.method, 'Runtime.evaluate');
    assert.match(prepare.params.expression, /prepareHeapSnapshot\(\)/);
    assert.equal(prepare.params.includeCommandLineAPI, true);
    apps[0].reply({ id: prepare.id, result: { result: { type: 'object', value: { armed: true } } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(apps[0].sent[1], { id: 2, method: 'HeapProfiler.takeHeapSnapshot', params: { reportProgress: true } });
    apps[0].reply({ id: 2, result: {} });
    assert.deepEqual((await next((m) => m.id === 2)).result, {});

    send({ id: 3, method: 'HeapProfiler.takeHeapSnapshot', params: {}, sessionId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    apps[0].reply({ id: apps[0].sent[2].id, result: { result: { type: 'object' }, exceptionDetails: { exception: { description: 'Error: no probe' } } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(apps[0].sent[3].method, 'HeapProfiler.takeHeapSnapshot');
  } finally {
    close();
  }
});

test('answers Log commands itself and streams native log entries to the enabling session', async () => {
  const streams: FakeLogStream[] = [];
  const { apps, next, send, close, setRunning } = await setup({
    logs: () => {
      const stream = new FakeLogStream();
      streams.push(stream);
      return stream;
    },
  });
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const { sessionId } = (await next((m) => m.method === 'Target.attachedToTarget')).params;

    send({ id: 2, method: 'Log.enable', sessionId });
    const reply = await next((m) => m.id === 2);
    assert.deepEqual(reply.result, {});
    assert.equal(reply.sessionId, sessionId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(streams.length, 1);
    assert.deepEqual(
      apps[0].sent.map((m) => m.method),
      ['Log.enable'],
    );
    assert.ok(apps[0].sent[0].id >= 1_000_000_000);

    streams[0].emit('ActivityThread: hello');
    const entry = await next((m) => m.method === 'Log.entryAdded');
    assert.equal(entry.sessionId, sessionId);
    assert.deepEqual(entry.params.entry, { source: 'other', level: 'warning', text: 'ActivityThread: hello', timestamp: 1 });

    send({ id: 3, method: 'Log.enable', sessionId });
    await next((m) => m.id === 3);
    send({ id: 4, method: 'Log.clear', sessionId });
    assert.deepEqual((await next((m) => m.id === 4)).result, {});
    assert.equal(streams.length, 1);

    setRunning(false);
    apps[0].exit();
    await next((m) => m.method === 'Target.detachedFromTarget');
    assert.equal(streams[0].stopped, true);

    setRunning(true);
    const second = (await next((m) => m.method === 'Target.attachedToTarget' && m.params.sessionId !== sessionId)).params;
    send({ id: 5, method: 'Log.enable', sessionId: second.sessionId });
    await next((m) => m.id === 5);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(streams.length, 2);

    send({ id: 6, method: 'Log.disable', sessionId: second.sessionId });
    await next((m) => m.id === 6);
    assert.equal(streams[1].stopped, true);
  } finally {
    close();
  }
});

test('Log.enable succeeds without a native log source', async () => {
  const { next, send, close } = await setup();
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const { sessionId } = (await next((m) => m.method === 'Target.attachedToTarget')).params;
    send({ id: 2, method: 'Log.enable', sessionId });
    assert.deepEqual((await next((m) => m.id === 2)).result, {});
  } finally {
    close();
  }
});

test('attaches native debugger targets only while the frontend asks for them', async () => {
  let provided = 0;
  const closed: string[] = [];
  const provider: ExtraTargetProvider = async () => {
    provided++;
    const listeners: ((reason: string) => void)[] = [];
    const target: ExtraTarget = {
      sessionId: `native-${provided}`,
      targetInfo: { targetId: `native-${provided}`, type: 'worker', title: 'Native', url: '' },
      handle: () => {},
      onClose: (listener) => listeners.push(listener),
      close: () => {
        closed.push(target.sessionId);
        for (const listener of listeners) listener('closed');
      },
    };
    return [target];
  };
  const { next, send, close } = await setup({ extraTargets: provider });
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    await next((m) => m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'page');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(provided, 0);

    send({ id: 2, method: 'NativeScript.setNativeDebugging', params: { enabled: true } });
    const native = await next((m) => m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'worker');
    assert.equal(native.params.sessionId, 'native-1');

    send({ id: 3, method: 'NativeScript.setNativeDebugging', params: { enabled: true } });
    await next((m) => m.id === 3);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(provided, 1);

    send({ id: 4, method: 'NativeScript.setNativeDebugging', params: { enabled: false } });
    const detached = await next((m) => m.method === 'Target.detachedFromTarget' && m.params.sessionId === 'native-1');
    assert.equal(detached.params.targetId, 'native-1');
    assert.deepEqual(closed, ['native-1']);
  } finally {
    close();
  }
});
