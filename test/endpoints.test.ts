import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import type { Target } from '../src/shared/types.ts';
import { ChannelBase, type Channel } from '../src/main/proxy/channel.ts';
import { startProxyServer } from '../src/main/proxy/server.ts';
import type { TargetProvider } from '../src/main/targets/provider.ts';
import { TargetRegistry } from '../src/main/targets/registry.ts';

const target: Target = {
  id: 'ios-simulator:SIM-1:org.example.app',
  platform: 'ios-simulator',
  deviceId: 'SIM-1',
  deviceName: 'iPhone (iOS 26.0)',
  appId: 'org.example.app',
  appName: 'Example',
  inspectorListening: true,
};

class DirectChannel extends ChannelBase implements Channel {
  send(): void {}
  close(): void {}
}

function fakeProvider() {
  const calls = { connect: 0, screencast: 0 };
  const provider: TargetProvider = {
    platform: 'ios-simulator',
    list: async () => [target],
    connect: async () => {
      calls.connect++;
      return new DirectChannel();
    },
    startScreencast: () => {
      calls.screencast++;
      return null;
    },
  };
  return { provider, calls };
}

async function hub() {
  const server = new WebSocketServer({ port: 0, path: '/app' });
  await new Promise((resolve) => server.once('listening', resolve));
  const messages: string[] = [];
  server.on('connection', (socket) => socket.on('message', (data) => messages.push(data.toString())));
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/app`, messages, close: () => server.close() };
}

test('without a registered endpoint the provider connects as before', async () => {
  const { provider, calls } = fakeProvider();
  const registry = new TargetRegistry([provider]);
  const { channel } = await registry.connect(target.id);
  assert.ok(channel instanceof DirectChannel);
  assert.equal(calls.connect, 1);
  assert.equal((await registry.refresh())[0].via, undefined);
});

test('dials the registered endpoint instead, keeping the target and its screencast', async () => {
  const { provider, calls } = fakeProvider();
  const registry = new TargetRegistry([provider]);
  const endpoint = await hub();
  try {
    registry.setEndpoint({ deviceId: 'SIM-1', appId: 'org.example.app', endpoint: { kind: 'websocket', url: endpoint.url }, owner: 'session-hub' });
    const [listed] = await registry.refresh();
    assert.equal(listed.id, target.id);
    assert.equal(listed.via, 'session-hub');

    const { target: connected, channel } = await registry.connect(target.id);
    assert.equal(connected.id, target.id);
    channel.send('{"id":1,"method":"Runtime.enable"}');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(endpoint.messages, ['{"id":1,"method":"Runtime.enable"}']);
    assert.equal(calls.connect, 0);
    channel.close();

    await registry.startScreencast(target.id, {});
    assert.equal(calls.screencast, 1);

    assert.ok(registry.removeEndpoint('SIM-1', 'org.example.app'));
    assert.ok((await registry.connect(target.id)).channel instanceof DirectChannel);
  } finally {
    endpoint.close();
  }
});

test('connects directly when nothing listens on the registered endpoint', async () => {
  const { provider, calls } = fakeProvider();
  const registry = new TargetRegistry([provider]);
  const endpoint = await hub();
  endpoint.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  registry.setEndpoint({ deviceId: 'SIM-1', appId: 'org.example.app', endpoint: { kind: 'websocket', url: endpoint.url } });
  assert.ok((await registry.connect(target.id)).channel instanceof DirectChannel);
  assert.equal(calls.connect, 1);
});

async function proxyWith(registry: TargetRegistry) {
  const proxy = await startProxyServer(registry, { preferredPort: 0, logTraffic: false, frontendDist: null, angularDevtoolsDist: null });
  const base = `http://127.0.0.1:${proxy.port}`;
  const put = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/endpoints`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { proxy, base, put };
}

test('registers, lists and removes endpoints over HTTP', async () => {
  const registry = new TargetRegistry([fakeProvider().provider]);
  const { proxy, base, put } = await proxyWith(registry);
  try {
    const registered = await put({ deviceId: 'SIM-1', appId: 'org.example.app', url: 'ws://127.0.0.1:9460/app', owner: 'session-hub' });
    assert.equal(registered.status, 200);
    const expected = { deviceId: 'SIM-1', appId: 'org.example.app', kind: 'websocket', url: 'ws://127.0.0.1:9460/app', owner: 'session-hub' };
    assert.deepEqual(await registered.json(), expected);
    assert.deepEqual(await (await fetch(`${base}/endpoints`)).json(), [expected]);

    const [listed] = (await (await fetch(`${base}/json/list`)).json()) as { id: string; nativescript: { via?: string } }[];
    assert.equal(listed.id, target.id);
    assert.equal(listed.nativescript.via, 'session-hub');

    const raw = await put({ deviceId: 'SIM-1', appId: 'org.example.app', kind: 'ios-socket', url: '127.0.0.1:18300' });
    assert.equal((await raw.json()).url, '127.0.0.1:18300');
    assert.deepEqual(registry.endpoints()[0].endpoint, { kind: 'ios-socket', host: '127.0.0.1', port: 18300 });

    const query = 'deviceId=SIM-1&appId=org.example.app';
    assert.equal((await fetch(`${base}/endpoints?${query}`, { method: 'DELETE' })).status, 204);
    assert.equal((await fetch(`${base}/endpoints?${query}`, { method: 'DELETE' })).status, 404);
    assert.deepEqual(registry.endpoints(), []);
  } finally {
    await proxy.close();
  }
});

test('refuses registrations from web pages, off this machine, or pointing at the proxy', async () => {
  const registry = new TargetRegistry([fakeProvider().provider]);
  const { proxy, put } = await proxyWith(registry);
  try {
    const valid = { deviceId: 'SIM-1', appId: 'org.example.app', url: 'ws://127.0.0.1:9460/app' };
    assert.equal((await put(valid, { Origin: 'https://example.com' })).status, 403);
    assert.equal((await put(JSON.stringify(valid), { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await put({ ...valid, url: 'ws://192.168.1.20:9460/app' })).status, 400);
    assert.equal((await put({ ...valid, url: 'ws://example.com/app' })).status, 400);
    assert.equal((await put({ ...valid, url: `ws://127.0.0.1:${proxy.port}/inspector/x` })).status, 400);
    assert.equal((await put({ ...valid, url: 'http://127.0.0.1:9460/app' })).status, 400);
    assert.equal((await put({ ...valid, appId: '' })).status, 400);
    assert.equal((await put('{not json')).status, 400);
    assert.equal((await put({ ...valid, url: 'ws://[::1]:9460/app' })).status, 200);
    assert.equal(registry.endpoints().length, 1);
  } finally {
    await proxy.close();
  }
});

test('keeps a registered URL as given, including a ws= parameter', async () => {
  const registry = new TargetRegistry([fakeProvider().provider]);
  const { proxy, put } = await proxyWith(registry);
  try {
    const url = 'ws://127.0.0.1:9460/app?ws=127.0.0.1:9229/other';
    const registered = await put({ deviceId: 'SIM-1', appId: 'org.example.app', url });
    assert.equal(registered.status, 200);
    assert.deepEqual(registry.endpoints()[0].endpoint, { kind: 'websocket', url });
  } finally {
    await proxy.close();
  }
});

test('answers an oversize registration with 413 instead of resetting the connection', async () => {
  const registry = new TargetRegistry([fakeProvider().provider]);
  const { proxy, put } = await proxyWith(registry);
  try {
    for (const size of [17 * 1024, 900 * 1024]) {
      const response = await put({ deviceId: 'SIM-1', appId: 'org.example.app', url: 'ws://127.0.0.1:9460/app', owner: 'x'.repeat(size) });
      assert.equal(response.status, 413);
      assert.match(((await response.json()) as { error: string }).error, /larger than/);
    }
    assert.deepEqual(registry.endpoints(), []);
  } finally {
    await proxy.close();
  }
});
