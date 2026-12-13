#!/usr/bin/env node
// Device check for the "Native debugging" setting: no native target while it is off, one after
// turning it on in DevTools, none again after turning it off, and the app's JS still answers.
//
//   node scripts/smoke-native-toggle.mjs --serial <adb serial> --app <package>
//   node scripts/smoke-native-toggle.mjs --udid <simulator udid> --bundle <bundle id>
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';

const { values } = parseArgs({
  options: {
    serial: { type: 'string' },
    app: { type: 'string' },
    udid: { type: 'string' },
    bundle: { type: 'string' },
    port: { type: 'string', default: '9530' },
    out: { type: 'string', default: 'smoke-output' },
  },
});
const targetId = values.serial && values.app
  ? `android:${values.serial}:${values.app}`
  : values.udid && values.bundle
    ? `ios-simulator:${values.udid}:${values.bundle}`
    : null;
if (!targetId) {
  console.error('usage: smoke-native-toggle.mjs (--serial <serial> --app <package> | --udid <udid> --bundle <bundle id>)');
  process.exit(2);
}
const out = path.resolve(values.out);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
function check(condition, message) {
  console.log(`${condition ? 'ok' : 'FAILED'} - ${message}`);
  if (!condition) failures++;
}

const env = { ...process.env, NS_DEVTOOLS_PORT: values.port, NS_DEVTOOLS_USER_DATA_DIR: path.join(out, 'toggle-user-data') };
delete env.NS_DEVTOOLS_NATIVE_DEBUG;
const app = await electron.launch({ args: ['.'], env });
app.process().stdout.on('data', (chunk) => {
  for (const line of chunk.toString().split('\n')) if (/^\[(proxy|lldb)\]/.test(line)) console.log(line);
});

const nativeTargets = (devtools) =>
  devtools.evaluate(async () => {
    const SDK = await import('./core/sdk/sdk.js');
    return SDK.TargetManager.TargetManager.instance()
      .targets()
      .filter((t) => t.type() === 'worker')
      .map((t) => t.name());
  });
const setNativeDebugging = (devtools, enabled) =>
  devtools.evaluate(async (enabled) => {
    const Common = await import('./core/common/common.js');
    Common.Settings.Settings.instance().moduleSetting('ns-native-debugging').set(enabled);
  }, enabled);
const evaluateJs = (devtools) =>
  devtools.evaluate(async () => {
    const SDK = await import('./core/sdk/sdk.js');
    const page = SDK.TargetManager.TargetManager.instance().primaryPageTarget();
    const timeout = new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 10000));
    const answer = page.runtimeAgent().invoke_evaluate({ expression: '6 * 7', returnByValue: true }).then((r) => r.result?.value);
    return Promise.race([answer, timeout]);
  });
async function waitFor(devtools, predicate, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    const targets = await nativeTargets(devtools);
    if (predicate(targets)) return targets;
  }
  return nativeTargets(devtools);
}

try {
  const launcher = await app.firstWindow();
  const row = launcher.locator(`li[data-target-id="${targetId}"]`);
  await row.waitFor({ timeout: 20000 });
  const [devtools] = await Promise.all([app.waitForEvent('window'), row.locator('button').click()]);
  await devtools.waitForLoadState('domcontentloaded');
  await setNativeDebugging(devtools, false);
  await sleep(6000);

  check((await nativeTargets(devtools)).length === 0, 'no native target while the setting is off');
  check((await evaluateJs(devtools)) === 42, 'JS answers');

  const started = Date.now();
  await setNativeDebugging(devtools, true);
  const on = await waitFor(devtools, (targets) => targets.length > 0, 20000);
  check(on.length === 1, `turning the setting on attaches a native target (${on.join(', ')} after ${Date.now() - started} ms)`);
  check((await evaluateJs(devtools)) === 42, 'JS answers with the native debugger attached');

  await setNativeDebugging(devtools, false);
  const off = await waitFor(devtools, (targets) => targets.length === 0, 10000);
  check(off.length === 0, `turning it off detaches it (${off.join(', ') || 'none left'})`);
  check((await evaluateJs(devtools)) === 42, 'JS answers after detaching');

  await devtools.close();
  await sleep(1000);
} finally {
  for (const window of app.windows().slice(1)) await window.close().catch(() => undefined);
  await sleep(500);
  await app.close();
}
console.log(failures ? `${failures} check(s) failed` : 'all passed');
process.exit(failures ? 1 : 0);
