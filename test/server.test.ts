import assert from 'node:assert/strict';
import { test } from 'node:test';
import WebSocket from 'ws';
import { ChannelBase, type Channel } from '../src/main/proxy/channel.ts';
import { startProxyServer } from '../src/main/proxy/server.ts';
import type { TargetRegistry } from '../src/main/targets/registry.ts';

class FakeApp extends ChannelBase implements Channel {
  sent: Record<string, any>[] = [];
  isClosed = false;
  send(message: string): void {
    const parsed = JSON.parse(message);
    this.sent.push(parsed);
    if (parsed.id !== undefined) queueMicrotask(() => this.emitMessage(JSON.stringify({ id: parsed.id, result: {} })));
  }
  close(): void {
    this.isClosed = true;
    this.emitClose('closed by proxy');
  }
}

test('shutting the proxy down hands attached apps back running', async () => {
  const app = new FakeApp();
  const registry = {
    async connect() {
      return { target: { appName: 'Test App' }, channel: app };
    },
  } as unknown as TargetRegistry;
  const proxy = await startProxyServer(registry, { preferredPort: 0, logTraffic: false, frontendDist: null, angularDevtoolsDist: null });
  const frontend = new WebSocket(proxy.tabWebSocketUrl('ios-simulator:sim:app'));
  const attached = new Promise((resolve) =>
    frontend.on('message', (data) => {
      if (JSON.parse(data.toString()).method === 'Target.attachedToTarget') resolve(undefined);
    }),
  );
  await new Promise((resolve) => frontend.once('open', resolve));
  frontend.send(JSON.stringify({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } }));
  await attached;

  await proxy.close();
  assert.deepEqual(app.sent.map((m) => m.method), ['Debugger.resume', 'Debugger.disable']);
  assert.ok(app.isClosed);
});
