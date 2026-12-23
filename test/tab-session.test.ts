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
import { TargetRegistry } from '../src/main/targets/registry.ts';

class FakeApp extends ChannelBase implements Channel {
  sent: Record<string, any>[] = [];
  send(message: string): void {
    const parsed = JSON.parse(message);
    this.sent.push(parsed);
    if (parsed.method?.startsWith('Profiler.')) {
      const result = parsed.method === 'Profiler.stop' ? { profile: { nodes: [], startTime: 10, endTime: 50, samples: [], timeDeltas: [] } } : {};
      queueMicrotask(() => this.reply({ id: parsed.id, result }));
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
    /** A real TargetRegistry over a stub provider, for behavior the registry owns. */
    realRegistry?: boolean;
  } = {},
) {
  const apps: FakeApp[] = [];
  let running = true;
  const connectApp = () => {
    if (!running) throw new Error('not running');
    const app = new FakeApp();
    apps.push(app);
    return app;
  };
  const target = {
    id: 'ios-simulator:sim:app',
    platform: 'ios-simulator',
    deviceId: 'sim',
    deviceName: 'Sim',
    appId: 'app',
    appName: 'Test App',
    inspectorListening: true,
  } as const;
  const registry = options.realRegistry
    ? new TargetRegistry([
        {
          platform: 'ios-simulator',
          list: async () => [target],
          connect: async () => connectApp(),
          logs: async () => options.logs?.() ?? null,
        },
      ])
    : ({
    async startScreencast() {
      return options.screencast?.(() => {}) ?? null;
    },
    async logs() {
      return options.logs?.() ?? null;
    },
    async connect() {
      return { target: { appName: 'Test App' }, channel: connectApp() };
    },
  } as unknown as TargetRegistry);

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
  return { apps, next, send, close, setRunning: (value: boolean) => (running = value) };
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

function logStreams() {
  const streams: FakeLogStream[] = [];
  return {
    streams,
    logs: () => {
      const stream = new FakeLogStream();
      streams.push(stream);
      return stream;
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('NativeScript.setNativeLogs stops and restarts the native log stream without reaching the app', async () => {
  const { streams, logs } = logStreams();
  const { apps, next, send, close, setRunning } = await setup({ logs });
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const { sessionId } = (await next((m) => m.method === 'Target.attachedToTarget')).params;
    send({ id: 2, method: 'Log.enable', sessionId });
    await next((m) => m.id === 2);
    await settle();
    assert.equal(streams.length, 1);

    send({ id: 3, method: 'NativeScript.setNativeLogs', params: { enabled: false } });
    const off = await next((m) => m.id === 3);
    assert.deepEqual(off.result, {});
    assert.equal(off.sessionId, undefined);
    assert.equal(streams[0].stopped, true);

    send({ id: 4, method: 'NativeScript.setNativeLogs', params: { enabled: true } });
    await next((m) => m.id === 4);
    await settle();
    assert.equal(streams.length, 2);
    streams[1].emit('back on');
    const entry = await next((m) => m.method === 'Log.entryAdded');
    assert.equal(entry.params.entry.text, 'back on');
    assert.equal(entry.sessionId, sessionId);

    send({ id: 5, method: 'NativeScript.setNativeLogs', params: { enabled: true } });
    await next((m) => m.id === 5);
    await settle();
    assert.equal(streams.length, 2);
    assert.deepEqual(
      apps[0].sent.map((m) => m.method),
      ['Log.enable'],
    );

    send({ id: 6, method: 'NativeScript.setNativeLogs', params: { enabled: false } });
    await next((m) => m.id === 6);
    setRunning(false);
    apps[0].exit();
    await next((m) => m.method === 'Target.detachedFromTarget');
    setRunning(true);
    const second = (await next((m) => m.method === 'Target.attachedToTarget' && m.params.sessionId !== sessionId)).params;
    send({ id: 7, method: 'Log.enable', sessionId: second.sessionId });
    await next((m) => m.id === 7);
    await settle();
    assert.equal(streams.length, 2);
    assert.ok(apps[1].sent.every((m) => m.method !== 'NativeScript.setNativeLogs'));
  } finally {
    close();
  }
});

test('native logs turned off before Log.enable start no stream until turned on', async () => {
  const { streams, logs } = logStreams();
  const { next, send, close } = await setup({ logs });
  try {
    send({ id: 1, method: 'NativeScript.setNativeLogs', params: { enabled: false } });
    await next((m) => m.id === 1);
    send({ id: 2, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const { sessionId } = (await next((m) => m.method === 'Target.attachedToTarget')).params;
    send({ id: 3, method: 'Log.enable', sessionId });
    await next((m) => m.id === 3);
    await settle();
    assert.equal(streams.length, 0);

    send({ id: 4, method: 'NativeScript.setNativeLogs', params: { enabled: true } });
    await next((m) => m.id === 4);
    await settle();
    assert.equal(streams.length, 1);
  } finally {
    close();
  }
});

test('a stream that starts after native logs were turned off is stopped', async () => {
  const stream = new FakeLogStream();
  let resolveLogs!: (value: NativeLogStream) => void;
  const pendingLogs = new Promise<NativeLogStream>((resolve) => (resolveLogs = resolve));
  const { next, send, close } = await setup({ logs: () => pendingLogs as unknown as NativeLogStream });
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const { sessionId } = (await next((m) => m.method === 'Target.attachedToTarget')).params;
    send({ id: 2, method: 'Log.enable', sessionId });
    await next((m) => m.id === 2);
    send({ id: 3, method: 'NativeScript.setNativeLogs', params: { enabled: false } });
    await next((m) => m.id === 3);
    resolveLogs(stream);
    await settle();
    assert.equal(stream.stopped, true);
  } finally {
    close();
  }
});

test('NS_DEVTOOLS_NATIVE_LOGS=0 keeps native logs off whatever the frontend asks', async () => {
  const previous = process.env.NS_DEVTOOLS_NATIVE_LOGS;
  process.env.NS_DEVTOOLS_NATIVE_LOGS = '0';
  const { streams, logs } = logStreams();
  const { next, send, close } = await setup({ logs, realRegistry: true });
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const { sessionId } = (await next((m) => m.method === 'Target.attachedToTarget')).params;
    send({ id: 2, method: 'Log.enable', sessionId });
    await next((m) => m.id === 2);
    send({ id: 3, method: 'NativeScript.setNativeLogs', params: { enabled: false } });
    await next((m) => m.id === 3);
    send({ id: 4, method: 'NativeScript.setNativeLogs', params: { enabled: true } });
    assert.deepEqual((await next((m) => m.id === 4)).result, {});
    await settle();
    assert.equal(streams.length, 0);

    delete process.env.NS_DEVTOOLS_NATIVE_LOGS;
    send({ id: 5, method: 'NativeScript.setNativeLogs', params: { enabled: true } });
    await next((m) => m.id === 5);
    await settle();
    assert.equal(streams.length, 1);
  } finally {
    close();
    if (previous === undefined) delete process.env.NS_DEVTOOLS_NATIVE_LOGS;
    else process.env.NS_DEVTOOLS_NATIVE_LOGS = previous;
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
    const page = await next((m) => m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'page');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(provided, 0);

    send({ id: 2, method: 'NativeScript.setNativeDebugging', params: { enabled: true } });
    const native = await next((m) => m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'worker');
    assert.equal(native.params.sessionId, 'native-1');
    assert.equal(native.sessionId, page.params.sessionId);

    send({ id: 3, method: 'NativeScript.setNativeDebugging', params: { enabled: true } });
    await next((m) => m.id === 3);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(provided, 1);

    send({ id: 4, method: 'NativeScript.setNativeDebugging', params: { enabled: false } });
    const detached = await next((m) => m.method === 'Target.detachedFromTarget' && m.params.sessionId === 'native-1');
    assert.equal(detached.params.targetId, 'native-1');
    assert.equal(detached.sessionId, page.params.sessionId);
    assert.deepEqual(closed, ['native-1']);
  } finally {
    close();
  }
});

test('detaches native debugger targets on the page session when the app exits', async () => {
  const provider: ExtraTargetProvider = async () => {
    const listeners: ((reason: string) => void)[] = [];
    return [
      {
        sessionId: 'native',
        targetInfo: { targetId: 'native', type: 'worker', title: 'Native', url: '' },
        handle: () => {},
        onClose: (listener) => listeners.push(listener),
        close: () => {
          for (const listener of listeners) listener('closed');
        },
      },
    ];
  };
  const { apps, next, send, close, setRunning } = await setup({ extraTargets: provider });
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const page = await next((m) => m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'page');
    send({ id: 2, method: 'NativeScript.setNativeDebugging', params: { enabled: true } });
    await next((m) => m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'worker');

    setRunning(false);
    apps[0].exit();
    const pageDetached = await next((m) => m.method === 'Target.detachedFromTarget' && m.params.sessionId === page.params.sessionId);
    const nativeDetached = await next((m) => m.method === 'Target.detachedFromTarget' && m.params.sessionId === 'native');
    assert.equal(nativeDetached.sessionId, page.params.sessionId);
    assert.equal(pageDetached.sessionId, undefined);
  } finally {
    close();
  }
});

/** A native target whose suspendForProfiling finishes only when the test says so. */
function profilingAwareProvider() {
  const calls: string[] = [];
  let release: () => void = () => {};
  let provided = 0;
  const provider: ExtraTargetProvider = async () => {
    provided++;
    const listeners: ((reason: string) => void)[] = [];
    const target: ExtraTarget = {
      sessionId: `native-${provided}`,
      targetInfo: { targetId: `native-${provided}`, type: 'worker', title: 'Native', url: '' },
      handle: () => {},
      onClose: (listener) => listeners.push(listener),
      close: () => {
        calls.push(`close ${target.sessionId}`);
        for (const listener of listeners) listener('closed');
      },
      suspendForProfiling: () => {
        calls.push(`suspend ${target.sessionId}`);
        return new Promise<void>((resolve) => (release = resolve));
      },
      resumeAfterProfiling: async () => {
        calls.push(`resume ${target.sessionId}`);
      },
    };
    return [target];
  };
  return { provider, calls, release: () => release(), provided: () => provided };
}

async function attachWithNative(provider: ExtraTargetProvider) {
  const session = await setup({ extraTargets: provider });
  session.send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
  const page = (await session.next((m) => m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'page')).params.sessionId;
  session.send({ id: 2, method: 'NativeScript.setNativeDebugging', params: { enabled: true } });
  await session.next((m) => m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'worker');
  return { ...session, page };
}

test('a Performance recording starts the profiler only once native targets let go of the app', async () => {
  const native = profilingAwareProvider();
  const { apps, next, send, close } = await attachWithNative(native.provider);
  try {
    send({ id: 3, method: 'Tracing.start', params: {} });
    await next((m) => m.id === 3);
    await settle();
    assert.deepEqual(native.calls, ['suspend native-1']);
    assert.ok(!apps[0].sent.some((m) => m.method === 'Profiler.start'));

    native.release();
    await settle();
    assert.ok(apps[0].sent.some((m) => m.method === 'Profiler.start'));

    send({ id: 4, method: 'Tracing.end' });
    await next((m) => m.method === 'Tracing.tracingComplete');
    await settle();
    assert.deepEqual(native.calls, ['suspend native-1', 'resume native-1']);
  } finally {
    close();
  }
});

test('a JS Profiler recording on the page session holds Profiler.start the same way', async () => {
  const native = profilingAwareProvider();
  const { apps, next, send, close, page } = await attachWithNative(native.provider);
  try {
    send({ id: 3, method: 'Profiler.start', sessionId: page });
    send({ id: 4, method: 'Profiler.stop', sessionId: page });
    await settle();
    assert.deepEqual(native.calls, ['suspend native-1']);
    assert.deepEqual(apps[0].sent.map((m) => m.method), []);

    native.release();
    assert.equal((await next((m) => m.id === 3)).sessionId, page);
    assert.ok((await next((m) => m.id === 4)).result.profile);
    assert.deepEqual(apps[0].sent.map((m) => m.method), ['Profiler.start', 'Profiler.stop']);
    await settle();
    assert.deepEqual(native.calls, ['suspend native-1', 'resume native-1']);
  } finally {
    close();
  }
});

test('console.profile() in the app suspends native targets until its profile finishes', async () => {
  const native = profilingAwareProvider();
  const { apps, close } = await attachWithNative(native.provider);
  try {
    apps[0].reply({ method: 'Profiler.consoleProfileStarted', params: { id: '7', title: 'app' } });
    await settle();
    native.release();
    apps[0].reply({ method: 'Profiler.consoleProfileFinished', params: { id: '7', title: 'app', profile: {} } });
    await settle();
    assert.deepEqual(native.calls, ['suspend native-1', 'resume native-1']);
  } finally {
    close();
  }
});

test('native debugging turned off during a recording does not come back when it ends', async () => {
  const native = profilingAwareProvider();
  const { next, send, close } = await attachWithNative(native.provider);
  try {
    send({ id: 3, method: 'Tracing.start', params: {} });
    await settle();
    native.release();
    send({ id: 4, method: 'NativeScript.setNativeDebugging', params: { enabled: false } });
    await next((m) => m.method === 'Target.detachedFromTarget' && m.params.sessionId === 'native-1');
    send({ id: 5, method: 'Tracing.end' });
    await next((m) => m.method === 'Tracing.tracingComplete');
    await settle();
    assert.deepEqual(native.calls, ['suspend native-1', 'close native-1']);
    assert.equal(native.provided(), 1);
  } finally {
    close();
  }
});

test('native debugging turned on during a recording attaches once the recording ends', async () => {
  const native = profilingAwareProvider();
  const { next, send, close } = await setup({ extraTargets: native.provider });
  try {
    send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const page = await next((m) => m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'page');
    send({ id: 2, method: 'Tracing.start', params: {} });
    send({ id: 3, method: 'NativeScript.setNativeDebugging', params: { enabled: true } });
    await next((m) => m.id === 3);
    await settle();
    assert.equal(native.provided(), 0);

    send({ id: 4, method: 'Tracing.end' });
    const attached = await next((m) => m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'worker');
    assert.equal(attached.sessionId, page.params.sessionId);
    assert.deepEqual(native.calls, []);
  } finally {
    close();
  }
});
