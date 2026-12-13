import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Target } from '../src/shared/types.ts';
import { startProxyServer } from '../src/main/proxy/server.ts';
import { TargetRegistry } from '../src/main/targets/registry.ts';

const target: Target = {
  id: 'android:serial:org.example.app',
  platform: 'android',
  deviceId: 'serial',
  deviceName: 'Phone',
  appId: 'org.example.app',
  appName: 'Example',
  inspectorListening: true,
};

async function startServer() {
  const opened: string[] = [];
  const proxy = await startProxyServer(new TargetRegistry([]), {
    preferredPort: 0,
    logTraffic: false,
    frontendDist: null,
    angularDevtoolsDist: null,
    launcher: {
      root: null,
      actions: {
        listTargets: async () => [target],
        openTarget: async (targetId) => {
          opened.push(targetId);
          return { fallbackUrl: `http://example.test/${targetId}` };
        },
        connectManual: async () => undefined,
      },
    },
  });
  const base = `http://127.0.0.1:${proxy.port}`;
  const post = (path: string, body: unknown, origin?: string) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
      body: JSON.stringify(body),
    });
  return { proxy, base, post, opened };
}

test('serves the target list and opens targets for the launcher', async (t) => {
  const { proxy, base, post, opened } = await startServer();
  t.after(() => proxy.close());

  assert.deepEqual(await (await fetch(`${base}/api/targets`)).json(), [target]);
  const response = await post('/api/targets/open', { targetId: target.id }, base);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { fallbackUrl: `http://example.test/${target.id}` });
  assert.deepEqual(opened, [target.id]);

  const redirect = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(redirect.headers.get('location'), '/launcher/');
  assert.equal((await fetch(`${base}/launcher/`)).status, 404);
});

test('refuses launcher actions from other origins', async (t) => {
  const { proxy, post, opened } = await startServer();
  t.after(() => proxy.close());

  const response = await post('/api/targets/open', { targetId: target.id }, 'https://evil.test');
  assert.equal(response.status, 403);
  assert.deepEqual(opened, []);
});

test('reports action errors as JSON', async (t) => {
  const { proxy, post } = await startServer();
  t.after(() => proxy.close());

  const response = await post('/api/targets/open', {});
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'targetId is required' });
});
