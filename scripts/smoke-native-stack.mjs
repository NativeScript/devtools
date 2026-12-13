#!/usr/bin/env node
// Unified stacks: when the app pauses, the Call Stack shows the native frames (Java on Android,
// native on iOS) under the JS ones.
//
//   node scripts/smoke-native-stack.mjs (--udid <simulator udid> | --serial <adb serial>) --bundle <app id>
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';

const { values } = parseArgs({
  options: {
    udid: { type: 'string' },
    serial: { type: 'string' },
    bundle: { type: 'string' },
    out: { type: 'string', default: 'smoke-output/native-stack' },
    port: { type: 'string', default: '9512' },
    'keep-snapshot': { type: 'boolean', default: false },
  },
});
const { udid, serial, bundle, port } = values;
if ((!udid && !serial) || !bundle) {
  console.error('usage: smoke-memory.mjs (--udid <udid> | --serial <serial>) --bundle <id>');
  process.exit(2);
}
const out = path.resolve(values.out);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const targetId = serial ? `android:${serial}:${bundle}` : `ios-simulator:${udid}:${bundle}`;

function relaunch() {
  if (serial) {
    execFileSync('adb', ['-s', serial, 'shell', 'am', 'force-stop', bundle]);
    execFileSync('adb', ['-s', serial, 'shell', 'am', 'start', '-n', `${bundle}/com.tns.NativeScriptActivity`]);
  } else {
    try {
      execFileSync('xcrun', ['simctl', 'terminate', udid, bundle]);
    } catch {
      // Not running.
    }
    execFileSync('xcrun', ['simctl', 'launch', udid, bundle]);
  }
}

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
      const manager = SDK.TargetManager.TargetManager.instance();
      for (let i = 0; i < 100 && !manager.primaryPageTarget(); i++) await new Promise((r) => setTimeout(r, 100));
      const target = manager.primaryPageTarget();
      const evaluate = async (expression) => {
        const response = await target.runtimeAgent().invoke_evaluate({ expression, returnByValue: true, silent: true });
        if (response.getError()) return { error: response.getError() };
        return response.exceptionDetails
          ? { error: response.exceptionDetails.exception?.description ?? response.exceptionDetails.text }
          : { value: response.result?.value };
      };
      return run({ SDK, UI, target, evaluate }, arg);
    },
    [fn.toString(), arg],
  );

relaunch();
await sleep(4000);
const app = await electron.launch({
  args: ['.'],
  env: { ...process.env, NS_DEVTOOLS_PORT: port, NS_DEVTOOLS_USER_DATA_DIR: path.join(out, 'user-data') },
});
try {
  const launcher = await app.firstWindow();
  const row = launcher.locator(`li[data-target-id="${targetId}"]`);
  await row.waitFor({ timeout: 20000 });
  const [devtools] = await Promise.all([app.waitForEvent('window'), row.locator('button').click()]);
  await devtools.waitForLoadState('domcontentloaded');
  await sleep(4000);
  const paused = await inDevTools(devtools, async ({ SDK, UI, target }) => {
    const debug = target.model(SDK.DebuggerModel.DebuggerModel);
    const pausedEvent = new Promise((resolve) => {
      debug.addEventListener(SDK.DebuggerModel.Events.DebuggerPaused, resolve);
      setTimeout(() => resolve(null), 10000);
    });
    void target.runtimeAgent().invoke_evaluate({ expression: 'setTimeout(() => { debugger; }, 50)' });
    if (!(await pausedEvent)) return null;
    await UI.ViewManager.ViewManager.instance().showView('sources');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const details = debug.debuggerPausedDetails();
    const segment = details?.asyncStackTrace;
    const result = { js: details?.callFrames.length, description: segment?.description, frames: (segment?.callFrames ?? []).slice(0, 12).map((f) => f.functionName) };
    return result;
  });
  console.log(`info - ${JSON.stringify(paused)}`);
  check(paused && /Java|Native/.test(paused.description ?? '') && paused.frames.length > 0, 'the pause carries a native stack segment');
  check(paused && paused.frames.some((f) => /Looper|CFRunLoop|Choreographer|MessageQueue|UIApplication/.test(f)), 'the native segment shows the platform run loop');
  await devtools.screenshot({ path: path.join(out, 'native-stack.png') });
  await inDevTools(devtools, ({ SDK, target }) => target.model(SDK.DebuggerModel.DebuggerModel).resume());
} finally {
  await app.close();
}
console.log(failures ? `${failures} check(s) failed` : 'all native stack checks passed');
process.exit(failures ? 1 : 0);
