#!/usr/bin/env node
// Prototype check for native (LLDB) debugging next to the JS target, on an iOS simulator app
// that is already running:
//
//   node scripts/smoke-lldb.mjs --udid <simulator udid> --bundle <app bundle id> [--out <dir>] [--hold <seconds>]
//
// Pauses the whole process through LLDB for --hold seconds, so it also shows what the JS
// inspector does while native is stopped. --js-to-native also stops on a symbolic breakpoint
// hit from JS (NSTemporaryDirectory) to show the mixed backtrace.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';

const { values } = parseArgs({
  options: {
    udid: { type: 'string' },
    bundle: { type: 'string' },
    out: { type: 'string', default: 'smoke-output' },
    port: { type: 'string', default: '9450' },
    hold: { type: 'string', default: '20' },
    'js-to-native': { type: 'boolean', default: false },
  },
});
if (!values.udid || !values.bundle) {
  console.error('usage: smoke-lldb.mjs --udid <udid> --bundle <bundle id> [--out dir] [--hold seconds]');
  process.exit(2);
}
const { udid, bundle, port } = values;
const holdMs = Number(values.hold) * 1000;
const out = path.resolve(values.out);
mkdirSync(out, { recursive: true });
const targetId = `ios-simulator:${udid}:${bundle}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(condition, message) {
  if (!condition) throw new Error(`FAILED: ${message}`);
  console.log(`ok - ${message}`);
}

/** Evaluates in the JS page target, giving up after `timeoutMs` so a frozen inspector shows as a timeout. */
async function evaluateJs(devtools, expression, timeoutMs) {
  return devtools.evaluate(
    async ({ expression, timeoutMs }) => {
      const SDK = await import('./core/sdk/sdk.js');
      const manager = SDK.TargetManager.TargetManager.instance();
      for (let i = 0; i < 100 && !manager.primaryPageTarget(); i++) await new Promise((r) => setTimeout(r, 100));
      const target = manager.primaryPageTarget();
      if (!target) return { error: 'no page target' };
      const started = Date.now();
      const response = await Promise.race([
        target.runtimeAgent().invoke_evaluate({ expression, returnByValue: true }),
        new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs)),
      ]);
      if (!response) return { timedOut: true, ms: Date.now() - started };
      return response.getError() ? { error: response.getError() } : { value: response.result.value, ms: Date.now() - started };
    },
    { expression, timeoutMs },
  );
}

const cdpLog = [];
const app = await electron.launch({
  args: ['.'],
  env: {
    ...process.env,
    NS_DEVTOOLS_NATIVE_DEBUG: process.env.NS_DEVTOOLS_NATIVE_DEBUG ?? '1',
    NS_DEVTOOLS_LOG_CDP: '1',
    NS_DEVTOOLS_PORT: port,
    NS_DEVTOOLS_USER_DATA_DIR: path.join(out, 'user-data-lldb'),
  },
});
app.process().stdout.on('data', (chunk) => {
  const lines = chunk.toString().split('\n').filter(Boolean);
  cdpLog.push(...lines);
  for (const line of lines) if (line.startsWith('[proxy]') || line.startsWith('[lldb')) console.log(line);
});
app.process().stderr.on('data', (chunk) => process.stderr.write(chunk));

try {
  const launcher = await app.firstWindow();
  const row = launcher.locator(`li[data-target-id="${targetId}"]`);
  await row.waitFor({ timeout: 15000 });
  const [devtools] = await Promise.all([app.waitForEvent('window'), row.locator('button').click()]);
  await devtools.waitForLoadState('domcontentloaded');
  await devtools.setViewportSize?.({ width: 1400, height: 900 }).catch(() => undefined);

  const before = await evaluateJs(devtools, '6 * 7', 10000);
  check(before.value === 42, `JS target evaluates before native pause (${JSON.stringify(before)})`);

  const nativeFound = await devtools.evaluate(async () => {
    const SDK = await import('./core/sdk/sdk.js');
    for (let i = 0; i < 150; i++) {
      if (
        SDK.TargetManager.TargetManager.instance()
          .targets()
          .some((t) => t.name() === 'Native (LLDB)')
      )
        return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  });
  check(nativeFound, 'frontend has a "Native (LLDB)" target');

  await devtools.evaluate(async () => {
    const UI = await import('./ui/legacy/legacy.js');
    await UI.ViewManager.ViewManager.instance().showView('sources');
  });
  await sleep(1000);

  const paused = await devtools.evaluate(async () => {
    const SDK = await import('./core/sdk/sdk.js');
    const UI = await import('./ui/legacy/legacy.js');
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const target = SDK.TargetManager.TargetManager.instance()
      .targets()
      .find((t) => t.name() === 'Native (LLDB)');
    const model = target.model(SDK.DebuggerModel.DebuggerModel);
    UI.Context.Context.instance().setFlavor(SDK.Target.Target, target);
    model.pause();
    for (let i = 0; i < 100 && !model.isPaused(); i++) await wait(100);
    if (!model.isPaused()) return { paused: false };
    const frames = model.debuggerPausedDetails().callFrames;
    await wait(1500);
    const withSource = frames.find((frame) => frame.script.contentURL().startsWith('file://')) ?? frames[0];
    UI.Context.Context.instance().setFlavor(SDK.DebuggerModel.CallFrame, withSource);
    const describe = async (frame, index) => {
      const { properties } = await frame.scopeChain()[index].object().getAllProperties(false, false);
      return (properties ?? []).map((p) => `${p.name} = ${p.value?.description ?? p.value?.value}`);
    };
    const topRegisters = await describe(frames[0], 1);
    const variables = await describe(withSource, 0);
    const disassembly = (await frames[0].script.requestContentData()).text?.split('\n').slice(20, 28);
    return {
      paused: true,
      frames: frames.map((frame) => `${frame.functionName} @ ${frame.script.contentURL()}:${frame.location().lineNumber + 1}`),
      selected: withSource.functionName,
      variables,
      topRegisters: topRegisters.slice(0, 6),
      disassembly,
    };
  });
  check(paused.paused, 'native target pauses through LLDB');
  console.log(`info - native frames:\n  ${paused.frames.join('\n  ')}`);
  console.log(`info - variables of ${paused.selected}: ${JSON.stringify(paused.variables)}`);
  console.log(`info - registers of the top frame: ${JSON.stringify(paused.topRegisters)}`);
  console.log(`info - disassembly of the top frame:\n  ${(paused.disassembly ?? []).join('\n  ')}`);
  check(paused.variables.length > 0, `${paused.selected} has variables`);
  check(paused.frames.length > 3, 'paused event carries native call frames');
  await devtools
    .locator('.call-frame-item', { hasText: 'main.m' })
    .first()
    .click()
    .catch((e) => console.log(`info - could not select main frame: ${e.message}`));
  await sleep(2000);
  await devtools.screenshot({ path: path.join(out, 'lldb-debug.png') });

  const whilePaused = await evaluateJs(devtools, '1 + 1', holdMs);
  console.log(`info - JS evaluate while native is paused: ${JSON.stringify(whilePaused)}`);

  const resumed = await devtools.evaluate(async () => {
    const SDK = await import('./core/sdk/sdk.js');
    const target = SDK.TargetManager.TargetManager.instance()
      .targets()
      .find((t) => t.name() === 'Native (LLDB)');
    const model = target.model(SDK.DebuggerModel.DebuggerModel);
    model.resume();
    for (let i = 0; i < 50 && model.isPaused(); i++) await new Promise((r) => setTimeout(r, 100));
    return !model.isPaused();
  });
  check(resumed, 'native target resumes');
  const after = await evaluateJs(devtools, '"after:" + (6 * 7)', 15000);
  check(after.value === 'after:42', `JS target evaluates after native resume (${JSON.stringify(after)})`);
  await devtools.screenshot({ path: path.join(out, 'lldb-after-resume.png') });

  // Opt-in: one run of this left the app's JS inspector unresponsive after resuming.
  if (values['js-to-native']) {
    // A symbolic breakpoint on a native function the app calls from JS, to see what LLDB's
    // backtrace shows for the JS frames in between.
    const jsToNative = await devtools.evaluate(async () => {
      const SDK = await import('./core/sdk/sdk.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const manager = SDK.TargetManager.TargetManager.instance();
      const native = manager.targets().find((t) => t.name() === 'Native (LLDB)');
      const model = native.model(SDK.DebuggerModel.DebuggerModel);
      const set = await native.runtimeAgent().invoke_evaluate({ expression: 'b NSTemporaryDirectory' });
      void manager.primaryPageTarget().runtimeAgent().invoke_evaluate({ expression: 'setTimeout(() => NSTemporaryDirectory(), 0); 1' });
      for (let i = 0; i < 100 && !model.isPaused(); i++) await wait(100);
      if (!model.isPaused()) return { paused: false, set: set.result?.value };
      const callFrames = model.debuggerPausedDetails().callFrames;
      const frames = callFrames.map((frame) => `${frame.functionName} ${frame.script?.sourceURL ?? ''}:${frame.location().lineNumber + 1}`);
      // The first frame inside the NativeScript runtime, shown as its source when symbols resolve.
      const runtimeFrame = callFrames.find((frame) => frame.functionName.startsWith('tns::'));
      let runtimeSource = null;
      if (runtimeFrame) {
        const UI = await import('./ui/legacy/legacy.js');
        UI.Context.Context.instance().setFlavor(SDK.DebuggerModel.CallFrame, runtimeFrame);
        const Common = await import('./core/common/common.js');
        const Bindings = await import('./models/bindings/bindings.js');
        const uiLocation = await Bindings.DebuggerWorkspaceBinding.DebuggerWorkspaceBinding.instance().rawLocationToUILocation(runtimeFrame.location());
        if (uiLocation) await Common.Revealer.reveal(uiLocation);
        const content = await runtimeFrame.script?.requestContentData();
        const lines = (content?.text ?? '').split('\n');
        const line = runtimeFrame.location().lineNumber;
        runtimeSource = { url: runtimeFrame.script?.sourceURL, line: line + 1, text: lines[line]?.trim() };
      }
      return { paused: true, set: set.result?.value, frames, runtimeSource };
    });
    console.log(`info - JS→native breakpoint: ${JSON.stringify(jsToNative, null, 1)}`);
    if (process.env.NS_DEVTOOLS_RUNTIME_SOURCES) {
      const source = jsToNative.runtimeSource;
      check(
        source?.url?.startsWith('file://') && source.url.endsWith('.mm') && Boolean(source.text) && !source.text.startsWith('//'),
        `a runtime frame opens as its source (${JSON.stringify(source)})`,
      );
    }
    await sleep(1500);
    await devtools.screenshot({ path: path.join(out, 'lldb-js-to-native.png') });
    await devtools.evaluate(async () => {
      const SDK = await import('./core/sdk/sdk.js');
      const native = SDK.TargetManager.TargetManager.instance()
        .targets()
        .find((t) => t.name() === 'Native (LLDB)');
      for (const breakpointId of ['lldb-fbp-1', 'lldb-fbp-2', 'lldb-fbp-3'])
        await native.debuggerAgent().invoke_removeBreakpoint({ breakpointId });
      native.model(SDK.DebuggerModel.DebuggerModel).resume();
    });
    await sleep(1000);
    const afterBreakpoint = await evaluateJs(devtools, '"again:" + (6 * 7)', 15000);
    check(afterBreakpoint.value === 'again:42', `JS target evaluates after the native breakpoint (${JSON.stringify(afterBreakpoint)})`);
  }
  await devtools.close();
  await sleep(1500);
} finally {
  // Closing DevTools windows first lets the proxy detach LLDB; a hard quit can leave the app stopped.
  const windows = app.windows();
  for (const window of windows.slice(1)) await window.close().catch(() => undefined);
  await sleep(2000);
  writeFileSync(path.join(out, 'cdp-lldb.log'), cdpLog.join('\n'));
  await Promise.race([app.close(), sleep(15000)]);
}
