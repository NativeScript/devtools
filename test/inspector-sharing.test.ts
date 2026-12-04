import assert from 'node:assert/strict';
import { test } from 'node:test';
import WebSocket from 'ws';
import { ChannelBase, type Channel } from '../src/main/proxy/channel.ts';
import { startProxyServer } from '../src/main/proxy/server.ts';
import type { TargetRegistry } from '../src/main/targets/registry.ts';

const TARGET = 'ios-simulator:sim:org.example.app';

/**
 * Behaves like a NativeScript runtime's inspector: V8 reports contexts and scripts once, on the
 * first enable, and the runtime serves only its newest client, so an older connection goes silent.
 */
class FakeRuntime extends ChannelBase implements Channel {
  sent: Record<string, any>[] = [];
  starved = false;
  isClosed = false;
  private enabled = new Set<string>();
  private nextBreakpoint = 1;

  send(message: string): void {
    const parsed = JSON.parse(message);
    this.sent.push(parsed);
    if (this.starved) return;
    const [domain, command] = String(parsed.method).split('.');
    queueMicrotask(() => {
      if (command === 'enable' && !this.enabled.has(domain)) {
        this.enabled.add(domain);
        if (domain === 'Runtime') this.event('Runtime.executionContextCreated', { context: { id: 1, uniqueId: 'ctx-1', origin: '', name: 'main' } });
        if (domain === 'Debugger') {
          this.event('Debugger.scriptParsed', { scriptId: '10', url: 'file:///app/bundle.js' });
          this.event('Debugger.scriptParsed', { scriptId: '11', url: 'file:///app/vendor.js' });
        }
      }
      if (command === 'disable') this.enabled.delete(domain);
      let result: unknown = {};
      if (parsed.method === 'Debugger.enable') result = { debuggerId: 'debugger' };
      if (parsed.method === 'Runtime.evaluate') result = { result: { type: 'string', value: parsed.params.expression } };
      if (parsed.method === 'Debugger.setBreakpointByUrl') result = { breakpointId: `bp-${this.nextBreakpoint++}`, locations: [] };
      this.reply({ id: parsed.id, result });
    });
  }
  close(): void {
    this.isClosed = true;
    this.emitClose('closed by proxy');
  }
  reply(message: unknown): void {
    this.emitMessage(JSON.stringify(message));
  }
  event(method: string, params: unknown = {}): void {
    this.reply({ method, params });
  }
  exit(): void {
    this.emitClose('app exited');
  }
  methods(): string[] {
    return this.sent.map((m) => m.method);
  }
}

interface Client {
  received: Record<string, any>[];
  send(message: unknown): void;
  next(predicate: (m: Record<string, any>) => boolean, timeoutMs?: number): Promise<Record<string, any> | null>;
  closed: Promise<number>;
  close(): void;
}

async function client(url: string): Promise<Client> {
  const socket = new WebSocket(url);
  const received: Record<string, any>[] = [];
  const waiters: { predicate: (m: Record<string, any>) => boolean; resolve: (m: Record<string, any>) => void }[] = [];
  socket.on('message', (data) => {
    const message = JSON.parse(data.toString());
    received.push(message);
    for (const waiter of waiters.splice(0)) {
      if (waiter.predicate(message)) waiter.resolve(message);
      else waiters.push(waiter);
    }
  });
  const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return {
    received,
    send: (message) => socket.send(JSON.stringify(message)),
    next: (predicate, timeoutMs = 2000) =>
      new Promise((resolve) => {
        const existing = received.find(predicate);
        if (existing) return resolve(existing);
        const timer = setTimeout(() => resolve(null), timeoutMs);
        waiters.push({
          predicate,
          resolve: (message) => {
            clearTimeout(timer);
            resolve(message);
          },
        });
      }),
    closed,
    close: () => socket.close(),
  };
}

async function setup() {
  const runtimes: FakeRuntime[] = [];
  const registry = {
    async connect() {
      for (const runtime of runtimes) runtime.starved = true;
      const runtime = new FakeRuntime();
      runtimes.push(runtime);
      return { target: { appName: 'Example' }, channel: runtime };
    },
  } as unknown as TargetRegistry;
  const proxy = await startProxyServer(registry, { preferredPort: 0, logTraffic: false, frontendDist: null, angularDevtoolsDist: null });
  const clients: Client[] = [];
  const connect = async (url: string) => {
    const c = await client(url);
    clients.push(c);
    return c;
  };
  /** A DevTools window on the tab endpoint, attached, with Runtime and Debugger enabled. */
  const openWindow = async () => {
    const window = await connect(proxy.tabWebSocketUrl(TARGET));
    window.send({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
    const { sessionId } = (await window.next((m) => m.method === 'Target.attachedToTarget'))!.params;
    window.send({ id: 2, method: 'Runtime.enable', sessionId });
    window.send({ id: 3, method: 'Debugger.enable', sessionId });
    await window.next((m) => m.id === 3);
    return { window, sessionId };
  };
  const teardown = async () => {
    for (const c of clients) c.close();
    await proxy.close();
  };
  return { runtimes, proxy, connect, openWindow, teardown };
}

test('a second client on /inspector/ shares the window\'s connection instead of starving it', async () => {
  const { runtimes, proxy, connect, openWindow, teardown } = await setup();
  try {
    const { window, sessionId } = await openWindow();
    const inspector = await connect(proxy.webSocketUrl(TARGET));
    inspector.send({ id: 1, method: 'Runtime.evaluate', params: { expression: 'from inspector' } });
    assert.equal((await inspector.next((m) => m.id === 1))?.result.result.value, 'from inspector');

    window.send({ id: 10, method: 'Runtime.evaluate', params: { expression: 'from window' }, sessionId });
    const answer = await window.next((m) => m.id === 10, 1000);
    assert.equal(answer?.result.result.value, 'from window', 'the window got no answer while the inspector client was connected');
    assert.equal(runtimes.length, 1);
  } finally {
    await teardown();
  }
});

test('gives each client its own request ids', async () => {
  const { runtimes, proxy, connect, openWindow, teardown } = await setup();
  try {
    const { window, sessionId } = await openWindow();
    const inspector = await connect(proxy.webSocketUrl(TARGET));
    inspector.send({ id: 7, method: 'Runtime.evaluate', params: { expression: 'a' } });
    window.send({ id: 7, method: 'Runtime.evaluate', params: { expression: 'b' }, sessionId });
    assert.equal((await inspector.next((m) => m.id === 7))?.result.result.value, 'a');
    assert.equal((await window.next((m) => m.id === 7))?.result.result.value, 'b');
    assert.equal(inspector.received.filter((m) => m.id === 7).length, 1);
    const appIds = runtimes[0].sent.filter((m) => m.method === 'Runtime.evaluate').map((m) => m.id);
    assert.equal(new Set(appIds).size, 2);
  } finally {
    await teardown();
  }
});

test('replays contexts, scripts and the pause to a client that enables late', async () => {
  const { runtimes, proxy, connect, openWindow, teardown } = await setup();
  try {
    await openWindow();
    runtimes[0].event('Debugger.paused', { callFrames: [], reason: 'other', hitBreakpoints: [] });
    const inspector = await connect(proxy.webSocketUrl(TARGET));

    inspector.send({ id: 1, method: 'Runtime.enable' });
    assert.equal((await inspector.next((m) => m.method === 'Runtime.executionContextCreated'))?.params.context.uniqueId, 'ctx-1');
    inspector.send({ id: 2, method: 'Debugger.enable' });
    assert.deepEqual((await inspector.next((m) => m.id === 2))?.result, { debuggerId: 'debugger' });
    await inspector.next((m) => m.method === 'Debugger.paused');
    assert.deepEqual(
      inspector.received.filter((m) => m.method === 'Debugger.scriptParsed').map((m) => m.params.scriptId),
      ['10', '11'],
    );
  } finally {
    await teardown();
  }
});

test('fans events out to the clients that enabled their domain', async () => {
  const { runtimes, proxy, connect, openWindow, teardown } = await setup();
  try {
    const { window, sessionId } = await openWindow();
    const inspector = await connect(proxy.webSocketUrl(TARGET));
    inspector.send({ id: 1, method: 'Debugger.enable' });
    inspector.send({ id: 2, method: 'Profiler.enable' });
    await inspector.next((m) => m.id === 2);

    runtimes[0].event('Debugger.resumed');
    runtimes[0].event('Runtime.consoleAPICalled', { type: 'log', args: [] });
    runtimes[0].event('Profiler.consoleProfileStarted', { id: 'p' });
    assert.ok(await inspector.next((m) => m.method === 'Debugger.resumed'));
    assert.ok(await window.next((m) => m.method === 'Debugger.resumed' && m.sessionId === sessionId));
    assert.ok(await window.next((m) => m.method === 'Runtime.consoleAPICalled'));
    assert.ok(await inspector.next((m) => m.method === 'Profiler.consoleProfileStarted'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(!inspector.received.some((m) => m.method === 'Runtime.consoleAPICalled'));
    assert.ok(!window.received.some((m) => m.method === 'Profiler.consoleProfileStarted'));
  } finally {
    await teardown();
  }
});

test('keeps a domain enabled on the app until its last client disables it', async () => {
  const { runtimes, proxy, connect, openWindow, teardown } = await setup();
  try {
    const { window, sessionId } = await openWindow();
    const inspector = await connect(proxy.webSocketUrl(TARGET));
    inspector.send({ id: 1, method: 'Debugger.enable' });
    await inspector.next((m) => m.id === 1);

    inspector.send({ id: 2, method: 'Debugger.disable' });
    assert.deepEqual((await inspector.next((m) => m.id === 2))?.result, {});
    window.send({ id: 20, method: 'Debugger.disable', sessionId });
    await window.next((m) => m.id === 20);
    assert.deepEqual(runtimes[0].methods().filter((m) => m === 'Debugger.disable'), ['Debugger.disable']);

    inspector.send({ id: 3, method: 'Profiler.enable' });
    await inspector.next((m) => m.id === 3);
    window.send({ id: 21, method: 'Profiler.disable', sessionId });
    await window.next((m) => m.id === 21);
    assert.ok(!runtimes[0].methods().includes('Profiler.disable'));
    inspector.close();
    await inspector.closed;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(runtimes[0].methods().includes('Profiler.disable'));
  } finally {
    await teardown();
  }
});

test('a leaving client takes its breakpoints along and resumes a pause on them', async () => {
  const { runtimes, proxy, connect, openWindow, teardown } = await setup();
  try {
    await openWindow();
    const inspector = await connect(proxy.webSocketUrl(TARGET));
    inspector.send({ id: 1, method: 'Debugger.enable' });
    inspector.send({ id: 2, method: 'Debugger.setBreakpointByUrl', params: { url: 'file:///app/bundle.js', lineNumber: 3 } });
    const { breakpointId } = (await inspector.next((m) => m.id === 2))!.result;
    runtimes[0].event('Debugger.paused', { callFrames: [], reason: 'other', hitBreakpoints: [breakpointId] });
    await inspector.next((m) => m.method === 'Debugger.paused');

    inspector.close();
    await inspector.closed;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const released = runtimes[0].sent.slice(-2);
    assert.deepEqual(released.map((m) => m.method), ['Debugger.removeBreakpoint', 'Debugger.resume']);
    assert.equal(released[0].params.breakpointId, breakpointId);
    assert.ok(!runtimes[0].methods().includes('Debugger.disable'));
  } finally {
    await teardown();
  }
});

test('closes shared clients when the app goes away', async () => {
  const { runtimes, proxy, connect, openWindow, teardown } = await setup();
  try {
    await openWindow();
    const inspector = await connect(proxy.webSocketUrl(TARGET));
    inspector.send({ id: 1, method: 'Runtime.evaluate', params: { expression: 'x' } });
    await inspector.next((m) => m.id === 1);
    runtimes[0].exit();
    assert.equal(await inspector.closed, 1000);
  } finally {
    await teardown();
  }
});

test('without a window, /inspector/ is a plain passthrough', async () => {
  const { runtimes, proxy, connect, teardown } = await setup();
  try {
    const inspector = await connect(proxy.webSocketUrl(TARGET));
    inspector.send({ id: 1, method: 'Runtime.evaluate', params: { expression: 'x' } });
    assert.equal((await inspector.next((m) => m.id === 1))?.result.result.value, 'x');
    assert.deepEqual(runtimes[0].sent, [{ id: 1, method: 'Runtime.evaluate', params: { expression: 'x' } }]);
  } finally {
    await teardown();
  }
});
