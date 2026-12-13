import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import vm from 'node:vm';
import WebSocket, { WebSocketServer } from 'ws';
import { ChannelBase, type Channel } from '../src/main/proxy/channel.ts';
import { TabSession } from '../src/main/proxy/tab-session.ts';
import type { TargetRegistry } from '../src/main/targets/registry.ts';

type Pref = { type: 'string' | 'boolean' | 'long' | 'int'; value: unknown };

/** SharedPreferences as the runtime marshals it; core's doubles-as-long-bits are kept as plain numbers. */
function androidGlobals(prefs: Map<string, Pref>) {
  const listeners: { onSharedPreferenceChanged(p: unknown, key: string | null): void }[] = [];
  const typed = (type: Pref['type']) => (key: string, fallback: unknown) => {
    const pref = prefs.get(key);
    if (!pref) return fallback;
    if (pref.type !== type) throw new Error('java.lang.ClassCastException');
    return pref.value;
  };
  const changed = (key: string | null) => listeners.forEach((listener) => listener.onSharedPreferenceChanged(sharedPreferences, key));
  const sharedPreferences = {
    getString: typed('string'),
    getBoolean: typed('boolean'),
    getLong: typed('long'),
    getInt: typed('int'),
    getFloat: typed('long' as never),
    getStringSet: typed('set' as never),
    contains: (key: string) => prefs.has(key),
    getAll: () => ({ keySet: () => ({ iterator: () => { const keys = [...prefs.keys()]; return { hasNext: () => keys.length > 0, next: () => keys.shift() }; } }) }),
    registerOnSharedPreferenceChangeListener: (listener: never) => listeners.push(listener),
    edit() {
      const edits: (() => string | null)[] = [];
      const put = (type: Pref['type']) => (key: string, value: unknown) => {
        edits.push(() => (prefs.set(key, { type, value }), key));
        return editor;
      };
      const editor = {
        putString: put('string'),
        putBoolean: put('boolean'),
        putLong: put('long'),
        putInt: put('int'),
        remove: (key: string) => (edits.push(() => (prefs.delete(key), key)), editor),
        clear: () => (edits.push(() => (prefs.clear(), null)), editor),
        apply: () => edits.forEach((edit) => changed(edit())),
      };
      return editor;
    },
  };
  const context = { getPackageName: () => 'org.example.app', getSharedPreferences: (name: string) => (assert.equal(name, 'prefs.db'), sharedPreferences) };
  return {
    com: { tns: { NativeScriptApplication: { getInstance: () => ({ getApplicationContext: () => context }) } } },
    java: { lang: { Double: { longBitsToDouble: (bits: number) => bits, doubleToRawLongBits: (value: number) => value } } },
    android: { content: { SharedPreferences: { OnSharedPreferenceChangeListener: class { constructor(impl: object) { Object.assign(this, impl); } } } } },
  };
}

/** NSUserDefaults as the runtime marshals it: any NSNumber, BOOLs included, comes back as a JS number. */
function iosGlobals(defaults: Map<string, unknown>) {
  const marshal = (value: unknown) => (typeof value === 'boolean' ? Number(value) : value);
  const domain = () => {
    const keys = [...defaults.keys()];
    return {
      allKeys: { count: keys.length, objectAtIndex: (i: number) => keys[i] },
      objectForKey: (key: string) => marshal(defaults.get(key) ?? null),
      dictionaryWithValuesForKeys: (wanted: string[]) => ({ json: Object.fromEntries(wanted.map((key) => [key, defaults.get(key)])) }),
    };
  };
  return {
    NSBundle: { mainBundle: { bundleIdentifier: 'org.example.app' } },
    NSArray: { arrayWithObject: (value: unknown) => [value] },
    NSJSONSerialization: {
      isValidJSONObject: () => true,
      dataWithJSONObjectOptionsError: (object: { json: object }) => JSON.stringify(object.json),
    },
    NSString: { alloc: () => ({ initWithDataEncoding: (data: string) => data }) },
    NSUserDefaultsDidChangeNotification: 'changed',
    NSOperationQueue: { mainQueue: {} },
    NSNotificationCenter: { defaultCenter: { addObserverForNameObjectQueueUsingBlock: () => ({}) } },
    NSUserDefaults: {
      standardUserDefaults: {
        persistentDomainForName: (name: string) => (assert.equal(name, 'org.example.app'), domain()),
        objectForKey: (key: string) => marshal(defaults.get(key) ?? null),
        setBoolForKey: (value: boolean, key: string) => defaults.set(key, value),
        setDoubleForKey: (value: number, key: string) => defaults.set(key, value),
        setObjectForKey: (value: unknown, key: string) => defaults.set(key, value),
        removeObjectForKey: (key: string) => defaults.delete(key),
        removePersistentDomainForName: () => defaults.clear(),
        synchronize: () => true,
      },
    },
  };
}

/** An app whose `Runtime.evaluate` runs in a context holding the given platform globals. */
class ScriptedApp extends ChannelBase implements Channel {
  sent: Record<string, any>[] = [];
  readonly context: vm.Context;
  constructor(globals: object) {
    super();
    this.context = vm.createContext({ ...globals });
  }
  send(message: string): void {
    const { id, method, params } = JSON.parse(message);
    this.sent.push({ id, method, params });
    if (method === 'Runtime.addBinding') {
      this.context[params.name] = (payload: string) =>
        this.emitMessage(JSON.stringify({ method: 'Runtime.bindingCalled', params: { name: params.name, payload, executionContextId: 1 } }));
      queueMicrotask(() => this.emitMessage(JSON.stringify({ id, result: {} })));
    } else if (method === 'Runtime.evaluate') {
      let reply: unknown;
      try {
        reply = { result: { type: 'object', value: vm.runInContext(params.expression, this.context) } };
      } catch (error) {
        reply = { result: { type: 'object' }, exceptionDetails: { text: 'Uncaught', exception: { description: String(error) } } };
      }
      queueMicrotask(() => this.emitMessage(JSON.stringify({ id, result: reply })));
    }
  }
  close(): void {
    this.emitClose('closed by proxy');
  }
}

async function setup(globals: object) {
  const app = new ScriptedApp(globals);
  const registry = { connect: async () => ({ target: { appName: 'Test App' }, channel: app }) } as unknown as TargetRegistry;
  const server = new WebSocketServer({ port: 0 });
  server.on('connection', (socket) => new TabSession(socket, 'android:serial:org.example.app', registry));
  await new Promise((resolve) => server.once('listening', resolve));
  const frontend = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const received: Record<string, any>[] = [];
  frontend.on('message', (data) => received.push(JSON.parse(data.toString())));
  await new Promise((resolve) => frontend.once('open', resolve));
  const next = async (predicate: (m: Record<string, any>) => boolean) => {
    for (let i = 0; i < 200; i++) {
      const found = received.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('timed out');
  };
  let id = 0;
  frontend.send(JSON.stringify({ id: ++id, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } }));
  const { sessionId } = (await next((m) => m.method === 'Target.attachedToTarget')).params;
  const call = async (method: string, params?: unknown) => {
    const request = ++id;
    frontend.send(JSON.stringify({ id: request, method, params, sessionId }));
    return next((m) => m.id === request);
  };
  return { app, call, next, received, close: () => (frontend.close(), server.close()) };
}

const storageId = { storageKey: 'app://org.example.app/', isLocalStorage: true };

test('serves Android app settings as local storage, keeping value types on edit', async () => {
  const prefs = new Map<string, Pref>([
    ['name', { type: 'string', value: 'Ada' }],
    ['enabled', { type: 'boolean', value: true }],
    ['ratio', { type: 'long', value: 1.5 }],
  ]);
  const { app, call, next, close } = await setup(androidGlobals(prefs));
  try {
    assert.deepEqual((await call('Storage.getStorageKey', {})).result, { storageKey: storageId.storageKey });
    assert.deepEqual((await call('DOMStorage.enable')).result, {});
    assert.deepEqual((await call('DOMStorage.getDOMStorageItems', { storageId })).result.entries, [
      ['enabled', 'true'],
      ['name', 'Ada'],
      ['ratio', '1.5'],
    ]);

    await call('DOMStorage.setDOMStorageItem', { storageId, key: 'ratio', value: '2.25' });
    assert.deepEqual(prefs.get('ratio'), { type: 'long', value: 2.25 });
    assert.deepEqual((await next((m) => m.method === 'DOMStorage.domStorageItemUpdated')).params, { storageId, key: 'ratio', oldValue: '1.5', newValue: '2.25' });
    await call('DOMStorage.setDOMStorageItem', { storageId, key: 'enabled', value: 'false' });
    await call('DOMStorage.setDOMStorageItem', { storageId, key: 'fresh', value: '42' });
    await call('DOMStorage.setDOMStorageItem', { storageId, key: 'ratio', value: 'not a number' });
    assert.deepEqual(prefs.get('enabled'), { type: 'boolean', value: false });
    assert.deepEqual(prefs.get('fresh'), { type: 'string', value: '42' });
    assert.deepEqual(prefs.get('ratio'), { type: 'string', value: 'not a number' });

    await call('DOMStorage.removeDOMStorageItem', { storageId, key: 'name' });
    assert.equal(prefs.has('name'), false);
    await call('DOMStorage.clear', { storageId });
    assert.equal(prefs.size, 0);

    assert.deepEqual((await call('DOMStorage.getDOMStorageItems', { storageId: { ...storageId, isLocalStorage: false } })).result.entries, []);
    assert.ok((await call('DOMStorage.setDOMStorageItem', { storageId: { ...storageId, isLocalStorage: false }, key: 'a', value: 'b' })).error);
    assert.deepEqual(app.sent.filter((m) => m.method !== 'Runtime.evaluate').map((m) => m.method), ['Runtime.addBinding']);
  } finally {
    close();
  }
});

test('turns app-side setting changes into DOMStorage item events', async () => {
  const prefs = new Map<string, Pref>([
    ['keep', { type: 'string', value: 'a' }],
    ['drop', { type: 'int', value: 3 }],
  ]);
  const { app, call, next, received, close } = await setup(androidGlobals(prefs));
  try {
    await call('Storage.getStorageKey', {});
    await call('DOMStorage.enable');
    await call('DOMStorage.getDOMStorageItems', { storageId });

    vm.runInContext(
      `const p = com.tns.NativeScriptApplication.getInstance().getApplicationContext().getSharedPreferences('prefs.db', 0);
       p.edit().putString('keep', 'b').putBoolean('added', true).remove('drop').apply();`,
      app.context,
    );
    const updated = await next((m) => m.method === 'DOMStorage.domStorageItemUpdated');
    assert.deepEqual(updated.params, { storageId, key: 'keep', oldValue: 'a', newValue: 'b' });
    assert.deepEqual((await next((m) => m.method === 'DOMStorage.domStorageItemAdded')).params, { storageId, key: 'added', newValue: 'true' });
    assert.deepEqual((await next((m) => m.method === 'DOMStorage.domStorageItemRemoved')).params, { storageId, key: 'drop' });
    assert.equal(received.filter((m) => m.method?.startsWith('DOMStorage.')).length, 3);
    assert.ok(!received.some((m) => m.method === 'Runtime.bindingCalled'));
  } finally {
    close();
  }
});

test('serves the iOS app domain of NSUserDefaults, keeping value types on edit', async () => {
  const defaults = new Map<string, unknown>([
    ['name', 'Ada'],
    ['enabled', true],
    ['count', 3],
  ]);
  const { call, close } = await setup(iosGlobals(defaults));
  try {
    assert.deepEqual((await call('Storage.getStorageKey', {})).result, { storageKey: storageId.storageKey });
    await call('DOMStorage.enable');
    assert.deepEqual((await call('DOMStorage.getDOMStorageItems', { storageId })).result.entries, [
      ['count', '3'],
      ['enabled', 'true'],
      ['name', 'Ada'],
    ]);
    await call('DOMStorage.setDOMStorageItem', { storageId, key: 'count', value: '4.5' });
    await call('DOMStorage.setDOMStorageItem', { storageId, key: 'enabled', value: 'false' });
    await call('DOMStorage.setDOMStorageItem', { storageId, key: 'fresh', value: 'true' });
    assert.equal(defaults.get('count'), 4.5);
    assert.equal(defaults.get('enabled'), false);
    assert.equal(defaults.get('fresh'), 'true');
    await call('DOMStorage.removeDOMStorageItem', { storageId, key: 'name' });
    assert.equal(defaults.has('name'), false);
  } finally {
    close();
  }
});
