import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveManualEndpoint } from '../src/main/targets/manual.ts';

test('extracts the socket from a pasted DevTools URL', async () => {
  assert.deepEqual(
    await resolveManualEndpoint({ kind: 'websocket', input: 'devtools://devtools/bundled/inspector.html?experiments=true&ws=127.0.0.1:40000' }),
    { kind: 'websocket', url: 'ws://127.0.0.1:40000' },
  );
  assert.deepEqual(
    await resolveManualEndpoint({ kind: 'websocket', input: 'https://example.test/inspector.html?wss=host.test/abc%2Fdef' }),
    { kind: 'websocket', url: 'wss://host.test/abc/def' },
  );
});

test('keeps ws:// URLs as typed', async () => {
  assert.deepEqual(await resolveManualEndpoint({ kind: 'websocket', input: ' ws://localhost:9229/abc ' }), {
    kind: 'websocket',
    url: 'ws://localhost:9229/abc',
  });
});

test('falls back to ws://host:port when the host has no /json/list', async () => {
  assert.deepEqual(await resolveManualEndpoint({ kind: 'websocket', input: '127.0.0.1:1' }), {
    kind: 'websocket',
    url: 'ws://127.0.0.1:1',
  });
});

test('parses iOS socket addresses', async () => {
  assert.deepEqual(await resolveManualEndpoint({ kind: 'ios-socket', input: '18183' }), {
    kind: 'ios-socket',
    host: '127.0.0.1',
    port: 18183,
  });
  assert.deepEqual(await resolveManualEndpoint({ kind: 'ios-socket', input: 'tcp://localhost:18184' }), {
    kind: 'ios-socket',
    host: 'localhost',
    port: 18184,
  });
  await assert.rejects(resolveManualEndpoint({ kind: 'ios-socket', input: 'nope' }));
});
