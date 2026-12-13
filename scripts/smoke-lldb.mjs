#!/usr/bin/env node
// Prototype check for native (LLDB) debugging next to the JS target, on an iOS simulator app
// that is already running:
//
//   node scripts/smoke-lldb.mjs --udid <simulator udid> --bundle <app bundle id> [--out <dir>] [--hold <seconds>]
//
// Pauses the whole process through LLDB for --hold seconds, so it also shows what the JS
// inspector does while native is stopped. --js-to-native also stops on a symbolic breakpoint
// hit from JS (NSTemporaryDirectory) to show the mixed backtrace.
//
// --user-sources --app <project dir> checks the app's own native code, before anything else
// stops: the test app's Swift class in App_Resources/iOS/src and its Reachability pod must be
// listed in Sources without a stop, and a line breakpoint set from the frontend in each must hit
// when JS calls it, with source locals.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
    'user-sources': { type: 'boolean', default: false },
    app: { type: 'string' },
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
if (values['user-sources'] && !values.app) {
  console.error('--user-sources needs --app <app project dir>');
  process.exit(2);
}

/** 1-based line of the first line in `file` that contains `text`, after the line containing `after`. */
function lineOf(file, text, after) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const start = after ? lines.findIndex((line) => line.includes(after)) : 0;
  const index = lines.findIndex((line, i) => i >= start && line.includes(text));
  if (start < 0 || index < 0) throw new Error(`${text} not found in ${file}`);
  return index + 1;
}

/** Waits until the native target lists `paths` as scripts, without pausing it. */
async function waitForListedSources(devtools, paths) {
  return devtools.evaluate(async (paths) => {
    const SDK = await import('./core/sdk/sdk.js');
    const native = SDK.TargetManager.TargetManager.instance()
      .targets()
      .find((t) => t.name() === 'Native (LLDB)');
    const model = native.model(SDK.DebuggerModel.DebuggerModel);
    const urls = () => model.scripts().map((script) => script.sourceURL);
    for (let i = 0; i < 100 && !paths.every((path) => urls().includes(`file://${path}`)); i++) await new Promise((r) => setTimeout(r, 100));
    return { urls: urls(), pausedSoFar: model.isPaused() };
  }, paths);
}

/**
 * Sets a line breakpoint the way a click in the gutter does, runs `trigger` in the JS target without
 * waiting for it, and describes the native pause it causes.
 */
async function hitLineBreakpoint(devtools, file, line, trigger) {
  return devtools.evaluate(
    async ({ file, line, trigger }) => {
      const SDK = await import('./core/sdk/sdk.js');
      const UI = await import('./ui/legacy/legacy.js');
      const Common = await import('./core/common/common.js');
      const Workspace = await import('./models/workspace/workspace.js');
      const Breakpoints = await import('./models/breakpoints/breakpoints.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const manager = SDK.TargetManager.TargetManager.instance();
      const native = manager.targets().find((t) => t.name() === 'Native (LLDB)');
      const model = native.model(SDK.DebuggerModel.DebuggerModel);
      const uiSourceCode = Workspace.Workspace.WorkspaceImpl.instance().uiSourceCodeForURL(`file://${file}`);
      if (!uiSourceCode) return { error: `no UISourceCode for ${file}` };
      await Common.Revealer.reveal(uiSourceCode.uiLocation(line - 1, 0));
      const breakpoint = await Breakpoints.BreakpointManager.BreakpointManager.instance().setBreakpoint(
        uiSourceCode, line - 1, undefined, '', true, false, 'USER_ACTION');
      for (let i = 0; i < 50 && !breakpoint.bound(); i++) await wait(100);
      const bound = breakpoint.bound();
      void manager.primaryPageTarget().runtimeAgent().invoke_evaluate({ expression: `setTimeout(() => { ${trigger} }, 0); 1` });
      for (let i = 0; i < 100 && !model.isPaused(); i++) await wait(100);
      if (!model.isPaused()) return { bound, paused: false };
      const details = model.debuggerPausedDetails();
      const top = details.callFrames[0];
      UI.Context.Context.instance().setFlavor(SDK.Target.Target, native);
      UI.Context.Context.instance().setFlavor(SDK.DebuggerModel.CallFrame, top);
      const { properties } = await top.scopeChain()[0].object().getAllProperties(false, false);
      globalThis.__smokeBreakpoint = breakpoint;
      return {
        bound,
        paused: true,
        top: `${top.functionName} @ ${top.script.sourceURL}:${top.location().lineNumber + 1}`,
        topUrl: top.script.sourceURL,
        topLine: top.location().lineNumber + 1,
        hitBreakpoints: details.breakpointIds,
        locals: (properties ?? []).map((p) => `${p.name} = ${p.value?.description ?? p.value?.value}`),
      };
    },
    { file, line, trigger },
  );
}

/** Removes the breakpoint `hitLineBreakpoint` set and resumes the native target. */
async function removeBreakpointAndResume(devtools) {
  return devtools.evaluate(async () => {
    const SDK = await import('./core/sdk/sdk.js');
    const native = SDK.TargetManager.TargetManager.instance()
      .targets()
      .find((t) => t.name() === 'Native (LLDB)');
    const model = native.model(SDK.DebuggerModel.DebuggerModel);
    // The JS target can't answer while native is paused, so its half of the removal waits for the resume.
    void globalThis.__smokeBreakpoint.remove(false);
    await new Promise((r) => setTimeout(r, 500));
    model.resume();
    for (let i = 0; i < 50 && model.isPaused(); i++) await new Promise((r) => setTimeout(r, 100));
    return !model.isPaused();
  });
}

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

/** Opens DevTools for the app from the launcher and waits for the native target. */
async function openDevtools(launcher) {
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
  return devtools;
}

try {
  const launcher = await app.firstWindow();
  let devtools = await openDevtools(launcher);

  if (values['user-sources']) {
    const swift = path.join(path.resolve(values.app), 'App_Resources/iOS/src/NSDTSwiftDemo.swift');
    const pod = path.join(path.resolve(values.app), 'platforms/ios/Pods/Reachability/Reachability.m');
    const listed = await waitForListedSources(devtools, [swift, pod]);
    const fileUrls = listed.urls.filter((url) => url.startsWith('file://'));
    console.log(`info - native sources listed:\n  ${fileUrls.join('\n  ')}`);
    check(!listed.pausedSoFar && fileUrls.includes(`file://${swift}`), 'the Swift source is listed without a stop');
    check(fileUrls.includes(`file://${pod}`), 'the pod source is listed without a stop');
    check(!fileUrls.some((url) => /NativeScript\.framework|TKLiveSync|\/runner\/work\//.test(url)), 'no runtime sources are listed');
    // Breakpoints from earlier runs are restored from the profile; start without them.
    await devtools.evaluate(async () => {
      const Breakpoints = await import('./models/breakpoints/breakpoints.js');
      const manager = Breakpoints.BreakpointManager.BreakpointManager.instance();
      for (const location of manager.allBreakpointLocations()) void location.breakpoint.remove(false);
    });
    // ns_app has no Page navigator, so listed files are found through Quick Open.
    await devtools.evaluate(async () => {
      const QuickOpen = await import('./ui/legacy/components/quick_open/quick_open.js');
      QuickOpen.QuickOpen.QuickOpenImpl.show('');
    });
    await sleep(500);
    await devtools.keyboard.type('.swift');
    await sleep(1000);
    await devtools.screenshot({ path: path.join(out, 'lldb-sources-listed.png') });
    await devtools.keyboard.press('Escape');

    const swiftLine = lineOf(swift, 'let next = previous + current');
    const swiftHit = await hitLineBreakpoint(devtools, swift, swiftLine, 'NSDTSwiftDemo.fibonacci(10)');
    console.log(`info - Swift breakpoint: ${JSON.stringify(swiftHit)}`);
    check(swiftHit.bound, 'the Swift breakpoint resolves to a location');
    check(swiftHit.paused && swiftHit.topUrl === `file://${swift}` && swiftHit.topLine === swiftLine, `JS stops at the Swift breakpoint (${swiftHit.top})`);
    check(swiftHit.hitBreakpoints?.some((id) => id.startsWith('lldb-bp-')), `the pause names the breakpoint (${swiftHit.hitBreakpoints})`);
    check(['n = 10', 'previous = 0', 'current = 1'].every((local) => swiftHit.locals.includes(local)), 'Swift locals are shown');
    await sleep(2000);
    await devtools.screenshot({ path: path.join(out, 'lldb-swift-breakpoint.png') });
    check(await removeBreakpointAndResume(devtools), 'removing the Swift breakpoint and resuming works');

    const podLine = lineOf(pod, 'bzero(&zeroAddress', 'reachabilityForInternetConnection');
    const podHit = await hitLineBreakpoint(devtools, pod, podLine, 'Reachability.reachabilityForInternetConnection()');
    console.log(`info - pod breakpoint: ${JSON.stringify(podHit)}`);
    check(podHit.bound, 'the pod breakpoint resolves to a location');
    check(podHit.paused && podHit.topUrl === `file://${pod}` && podHit.topLine === podLine, `JS stops at the pod breakpoint (${podHit.top})`);
    check(podHit.hitBreakpoints?.some((id) => id.startsWith('lldb-bp-')), `the pause names the breakpoint (${podHit.hitBreakpoints})`);
    check(podHit.locals.some((local) => local.startsWith('zeroAddress')), 'pod locals are shown');
    await sleep(1000);
    await devtools.screenshot({ path: path.join(out, 'lldb-pod-breakpoint.png') });
    check(await removeBreakpointAndResume(devtools), 'removing the pod breakpoint and resuming works');

    const afterNative = await evaluateJs(devtools, 'NSDTSwiftDemo.fibonacci(10) + NSDTObjCDemo.sumTo(10)', 15000);
    check(afterNative.value === 110, `JS still calls the app's native code after the breakpoints (${JSON.stringify(afterNative)})`);

    // A breakpoint left set when DevTools closes is restored by the next window once LLDB lists its file.
    const kept = await devtools.evaluate(async ({ file, line }) => {
      const Workspace = await import('./models/workspace/workspace.js');
      const Breakpoints = await import('./models/breakpoints/breakpoints.js');
      const uiSourceCode = Workspace.Workspace.WorkspaceImpl.instance().uiSourceCodeForURL(`file://${file}`);
      const breakpoint = await Breakpoints.BreakpointManager.BreakpointManager.instance().setBreakpoint(
        uiSourceCode, line - 1, undefined, '', true, false, 'USER_ACTION');
      for (let i = 0; i < 50 && !breakpoint.bound(); i++) await new Promise((r) => setTimeout(r, 100));
      return breakpoint.bound();
    }, { file: swift, line: swiftLine });
    check(kept, 'a Swift breakpoint to keep across DevTools windows resolves');
    await devtools.close();
    await sleep(3000);
    devtools = await openDevtools(launcher);
    const restored = await devtools.evaluate(async ({ file, line }) => {
      const SDK = await import('./core/sdk/sdk.js');
      const Breakpoints = await import('./models/breakpoints/breakpoints.js');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const manager = SDK.TargetManager.TargetManager.instance();
      const native = manager.targets().find((t) => t.name() === 'Native (LLDB)');
      const model = native.model(SDK.DebuggerModel.DebuggerModel);
      const breakpoints = () =>
        Breakpoints.BreakpointManager.BreakpointManager.instance()
          .allBreakpointLocations()
          .map((location) => location.breakpoint)
          .filter((breakpoint) => breakpoint.url() === `file://${file}` && breakpoint.lineNumber() === line - 1);
      for (let i = 0; i < 100 && !breakpoints().some((b) => b.bound()); i++) await wait(100);
      const bound = breakpoints().some((b) => b.bound());
      void manager.primaryPageTarget().runtimeAgent().invoke_evaluate({ expression: 'setTimeout(() => NSDTSwiftDemo.fibonacci(10), 0); 1' });
      for (let i = 0; i < 100 && !model.isPaused(); i++) await wait(100);
      if (!model.isPaused()) return { bound, paused: false };
      const details = model.debuggerPausedDetails();
      const top = details.callFrames[0];
      globalThis.__smokeBreakpoint = breakpoints()[0];
      return { bound, paused: true, topUrl: top.script.sourceURL, topLine: top.location().lineNumber + 1, hitBreakpoints: details.breakpointIds };
    }, { file: swift, line: swiftLine });
    console.log(`info - restored breakpoint: ${JSON.stringify(restored)}`);
    check(restored.bound, 'the restored Swift breakpoint resolves in the new window');
    check(
      restored.paused && restored.topUrl === `file://${swift}` && restored.topLine === swiftLine && restored.hitBreakpoints.length > 0,
      'JS stops at the restored Swift breakpoint',
    );
    check(await removeBreakpointAndResume(devtools), 'removing the restored breakpoint and resuming works');
    const afterRestored = await evaluateJs(devtools, 'NSDTSwiftDemo.fibonacci(10)', 15000);
    check(afterRestored.value === 55, `JS still calls Swift afterwards (${JSON.stringify(afterRestored)})`);
  }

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
