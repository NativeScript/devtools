#!/usr/bin/env node
// Android check of the Application panel's local storage, which serves the app's ApplicationSettings
// (the prefs.db SharedPreferences): settings written in the app show up, live, in the frontend's
// DOMStorage model; edits made there reach the app with their types kept; and the area is back after
// a restart.
//
//   node scripts/smoke-storage.mjs --serial <adb serial> --app <package> [--out <dir>] [--port <port>]
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';

const { values } = parseArgs({
  options: {
    serial: { type: 'string' },
    app: { type: 'string' },
    out: { type: 'string', default: 'smoke-output/storage' },
    port: { type: 'string', default: '9500' },
  },
});
const { serial, port } = values;
const appId = values.app;
if (!serial || !appId) {
  console.error('usage: smoke-storage.mjs --serial <adb serial> --app <package>');
  process.exit(2);
}
const out = path.resolve(values.out);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const adb = (...args) => execFileSync('adb', ['-s', serial, ...args], { maxBuffer: 1 << 28 });
const relaunch = () => {
  adb('shell', 'am', 'force-stop', appId);
  adb('shell', 'am', 'start', '-n', `${appId}/com.tns.NativeScriptActivity`);
};

let failures = 0;
function check(condition, message) {
  console.log(`${condition ? 'ok' : 'FAILED'} - ${message}`);
  if (!condition) failures++;
}

/** Runs `fn(ctx, arg)` in the DevTools page over the frontend's own models. */
const inDevTools = (devtools, fn, arg) =>
  devtools.evaluate(
    async ([source, arg]) => {
      // The page's CSP allows eval only before the first await.
      const run = (0, eval)(`(${source})`);
      const SDK = await import('./core/sdk/sdk.js');
      const UI = await import('./ui/legacy/legacy.js');
      const target = SDK.TargetManager.TargetManager.instance().primaryPageTarget();
      const evaluate = async (expression) => {
        const response = await target.runtimeAgent().invoke_evaluate({ expression, returnByValue: true });
        return response.exceptionDetails ? { error: response.exceptionDetails.exception?.description ?? 'threw' } : response.result?.value;
      };
      const appStorage = () =>
        target.model(SDK.DOMStorageModel.DOMStorageModel)?.storages().find((s) => s.isLocalStorage && s.storageKey.startsWith('app://')) ?? null;
      return run({ SDK, UI, target, evaluate, appStorage }, arg);
    },
    [fn.toString(), arg],
  );

const PREFS = "com.tns.NativeScriptApplication.getInstance().getApplicationContext().getSharedPreferences('prefs.db', 0)";
const inApp = (devtools, expression) => inDevTools(devtools, ({ evaluate }, expression) => evaluate(expression), expression);
const items = (devtools) =>
  inDevTools(devtools, async ({ appStorage }) => Object.fromEntries((await appStorage()?.getItems()) ?? []));
const waitFor = async (fn, timeout = 10000) => {
  for (const start = Date.now(); Date.now() - start < timeout; await sleep(250)) {
    const value = await fn().catch(() => null);
    if (value) return value;
  }
  return null;
};

relaunch();
await sleep(5000);
const app = await electron.launch({ args: ['.'], env: { ...process.env, NS_DEVTOOLS_PORT: port, NS_DEVTOOLS_USER_DATA_DIR: path.join(out, 'user-data') } });
app.process().stdout.on('data', (chunk) => {
  for (const line of chunk.toString().split('\n')) if (line.startsWith('[proxy]')) console.log(line);
});
const consoleErrors = [];
try {
  const launcher = await app.firstWindow();
  const row = launcher.locator(`li[data-target-id="android:${serial}:${appId}"]`);
  await row.waitFor({ timeout: 20000 });
  const [devtools] = await Promise.all([app.waitForEvent('window'), row.locator('button').click()]);
  devtools.on('console', (message) => message.type() === 'error' && consoleErrors.push(message.text()));
  await devtools.waitForLoadState('domcontentloaded');
  await sleep(6000);

  // 1. Settings written in the app, with core's encodings.
  const seeded = await inApp(devtools, `(() => {
    const e = ${PREFS}.edit();
    e.putString('smokeString', 'before').putBoolean('smokeBool', true)
      .putLong('smokeNumber', java.lang.Double.doubleToRawLongBits(1.5)).remove('smokeLive').apply();
    return true;
  })()`);
  check(seeded === true, `writes settings in the app (${JSON.stringify(seeded)})`);

  // 2. The Application panel lists them as the app's local storage.
  await inDevTools(devtools, ({ UI }) => UI.ViewManager.ViewManager.instance().showView('resources'));
  const storageKey = await waitFor(() => inDevTools(devtools, ({ appStorage }) => appStorage()?.storageKey ?? null));
  check(storageKey === `app://${appId}/`, `lists the app's local storage area (${storageKey})`);
  const listed = await items(devtools);
  check(
    listed.smokeString === 'before' && listed.smokeBool === 'true' && listed.smokeNumber === '1.5',
    `shows the settings (${JSON.stringify({ smokeString: listed.smokeString, smokeBool: listed.smokeBool, smokeNumber: listed.smokeNumber })})`,
  );
  await devtools.getByText(`app://${appId}`, { exact: true }).filter({ visible: true }).first().click({ timeout: 5000 }).catch((error) => console.log(`info - could not open the storage view: ${error.message}`));
  await sleep(1500);
  await devtools.screenshot({ path: path.join(out, '1-local-storage.png') });

  // 3. A change made in the app shows up without a refresh.
  await inDevTools(devtools, ({ appStorage }) => {
    globalThis.__smokeStorageEvents = [];
    for (const type of ['DOMStorageItemAdded', 'DOMStorageItemUpdated', 'DOMStorageItemRemoved', 'DOMStorageItemsCleared']) {
      appStorage().addEventListener(type, (event) => globalThis.__smokeStorageEvents.push({ type, ...event.data }));
    }
  });
  await inApp(devtools, `${PREFS}.edit().putString('smokeLive', 'live!').apply()`);
  const live = await waitFor(() =>
    inDevTools(devtools, () => globalThis.__smokeStorageEvents.find((e) => e.key === 'smokeLive') ?? null));
  check(live?.type === 'DOMStorageItemAdded' && live.value === 'live!', `pushes app-side changes to the frontend (${JSON.stringify(live)})`);

  // 4. Edits from the frontend reach the app, keeping types.
  await inDevTools(devtools, ({ appStorage }) => {
    const storage = appStorage();
    storage.setItem('smokeString', 'after');
    storage.setItem('smokeBool', 'false');
    storage.setItem('smokeNumber', '3');
    storage.setItem('smokeAdded', 'new');
  });
  await sleep(1500);
  const inAppValues = await inApp(devtools, `(() => {
    const p = ${PREFS};
    return {
      smokeString: p.getString('smokeString', null),
      smokeBool: p.getBoolean('smokeBool', true),
      smokeNumber: java.lang.Double.longBitsToDouble(p.getLong('smokeNumber', 0)),
      smokeAdded: p.getString('smokeAdded', null),
    };
  })()`);
  check(
    inAppValues?.smokeString === 'after' && inAppValues.smokeBool === false && inAppValues.smokeNumber === 3 && inAppValues.smokeAdded === 'new',
    `the app sees the edits with their types (${JSON.stringify(inAppValues)})`,
  );
  const shown = await inDevTools(devtools, () =>
    globalThis.__smokeStorageEvents.filter((e) => e.key === 'smokeString' || e.key === 'smokeAdded').map((e) => `${e.type}:${e.key}`));
  check(shown.includes('DOMStorageItemUpdated:smokeString') && shown.includes('DOMStorageItemAdded:smokeAdded'), `the frontend's view follows its own edits (${shown})`);
  await sleep(500);
  await devtools.screenshot({ path: path.join(out, '2-after-edit.png') });

  // 5. The area is back after a restart.
  relaunch();
  const again = await waitFor(
    () => inDevTools(devtools, async ({ appStorage }) => {
      const entries = await appStorage()?.getItems();
      return entries?.some(([key, value]) => key === 'smokeString' && value === 'after') ?? false;
    }),
    30000,
  );
  check(again === true, 'lists the settings again after the app restarts');

  // 6. Removing from the frontend.
  await inDevTools(devtools, ({ appStorage }) => {
    for (const key of ['smokeString', 'smokeBool', 'smokeNumber', 'smokeLive', 'smokeAdded']) appStorage().removeItem(key);
  });
  await sleep(1000);
  const left = await inApp(devtools, `['smokeString', 'smokeBool', 'smokeNumber', 'smokeLive', 'smokeAdded'].filter((k) => ${PREFS}.contains(k))`);
  check(Array.isArray(left) && left.length === 0, `removes settings from the app (${JSON.stringify(left)})`);
  await devtools.screenshot({ path: path.join(out, '3-after-remove.png') });
} finally {
  writeFileSync(path.join(out, 'devtools-errors.txt'), consoleErrors.join('\n'));
  console.log(`info - ${consoleErrors.length} DevTools console errors, see devtools-errors.txt`);
  const closed = await Promise.race([app.close().then(() => true), sleep(15000).then(() => false)]);
  if (!closed) {
    app.process().kill('SIGKILL');
    process.exitCode = 1;
  }
}
console.log(`\n${failures ? `${failures} FAILED` : 'all passed'}; output in ${out}`);
if (failures) process.exitCode = 1;
