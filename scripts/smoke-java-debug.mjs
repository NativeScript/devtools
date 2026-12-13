#!/usr/bin/env node
// Java-over-JDWP prototype check: the "Java (main)" target shows up next to the JS page target,
// pauses the main thread with Java frames and scopes, and resumes with the app still working.
//
//   NS_DEVTOOLS_JAVA_DEBUG=1 node scripts/smoke-java-debug.mjs --serial <adb serial> --app <package>
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';

const { values } = parseArgs({
  options: {
    serial: { type: 'string' },
    app: { type: 'string' },
    out: { type: 'string', default: 'smoke-output' },
    port: { type: 'string', default: '9512' },
  },
});
const { serial, port } = values;
const appId = values.app;
if (!serial || !appId) {
  console.error('usage: smoke-java-debug.mjs --serial <adb serial> --app <package>');
  process.exit(2);
}
const out = path.resolve(values.out);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const adb = (...args) => execFileSync('adb', ['-s', serial, ...args], { maxBuffer: 1 << 28 });

let failures = 0;
function check(condition, message) {
  console.log(`${condition ? 'ok' : 'FAILED'} - ${message}`);
  if (!condition) failures++;
}

const inDevTools = (devtools, fn, arg) =>
  devtools.evaluate(
    async ([source, arg]) => {
      const run = (0, eval)(`(${source})`);
      const SDK = await import('./core/sdk/sdk.js');
      const UI = await import('./ui/legacy/legacy.js');
      const manager = SDK.TargetManager.TargetManager.instance();
      const page = manager.primaryPageTarget();
      const java = manager.targets().find((t) => t.name() === 'Java (main)');
      return run({ SDK, UI, manager, page, java }, arg);
    },
    [fn.toString(), arg],
  );

if (!adb('shell', 'pidof', appId).toString().trim()) {
  adb('shell', 'am', 'start', '-n', `${appId}/com.tns.NativeScriptActivity`);
  await sleep(6000);
}
const app = await electron.launch({
  args: ['.'],
  env: {
    ...process.env,
    NS_DEVTOOLS_JAVA_DEBUG: '1',
    NS_DEVTOOLS_JAVA_SOURCES: process.env.NS_DEVTOOLS_JAVA_SOURCES ?? path.join(process.env.HOME, 'projects/scratch/ns-devtools-ng-app/platforms/android/app/src'), NS_DEVTOOLS_PORT: port, NS_DEVTOOLS_USER_DATA_DIR: path.join(out, 'java-user-data') },
});
app.process().stdout.on('data', (chunk) => {
  for (const line of chunk.toString().split('\n')) if (line.startsWith('[proxy]')) console.log(line);
});
try {
  const launcher = await app.firstWindow();
  const row = launcher.locator(`li[data-target-id="android:${serial}:${appId}"]`);
  await row.waitFor({ timeout: 20000 });
  const [devtools] = await Promise.all([app.waitForEvent('window'), row.locator('button').click()]);
  await devtools.waitForLoadState('domcontentloaded');
  await devtools.setViewportSize?.({ width: 1400, height: 900 }).catch(() => undefined);
  await sleep(6000);

  const targets = await inDevTools(devtools, ({ manager }) => manager.targets().map((t) => `${t.type()}:${t.name()}`));
  check(targets.includes('worker:Java (main)'), `the Java target is listed (${targets.join(', ')})`);

  const scripts = await inDevTools(devtools, async ({ SDK, java }) => {
    const all = java.model(SDK.DebuggerModel.DebuggerModel).scripts();
    const app = all.find((s) => s.sourceURL === 'java://com/tns/NativeScriptActivity.java') ?? all.find((s) => s.sourceURL.startsWith('java://com/tns/'));
    const content = app ? (await app.requestContentData()).text : null;
    return { count: all.length, app: app?.sourceURL, onDisk: content ? !content.startsWith('// source not available') : false };
  });
  check(scripts.app !== undefined, `the app's Java classes are in Sources (${scripts.count} scripts, e.g. ${scripts.app})`);
  check(scripts.onDisk, `an app class's source comes from disk (${scripts.app})`);

  // Open Sources so the threads and call stack panes render.
  await inDevTools(devtools, async ({ UI }) => UI.ViewManager.ViewManager.instance().showView('sources'));
  await sleep(1500);

  const paused = await inDevTools(devtools, async ({ SDK, UI, java }) => {
    const debug = java.model(SDK.DebuggerModel.DebuggerModel);
    const pausedEvent = new Promise((resolve) => {
      debug.addEventListener(SDK.DebuggerModel.Events.DebuggerPaused, resolve);
      setTimeout(() => resolve(null), 10000);
    });
    debug.pause();
    if (!(await pausedEvent)) return { didPause: false };
    UI.Context.Context.instance().setFlavor(SDK.Target.Target, java);
    const frames = debug.debuggerPausedDetails().callFrames;
    const top = frames.find((f) => f.functionName === 'MessageQueue.next') ?? frames[0];
    debug.setSelectedCallFrame(top);
    const scope = top.scopeChain()[0].object();
    const { properties } = await scope.getAllProperties(false, false);
    const thisObject = top.thisObject();
    const fields = thisObject ? (await thisObject.getAllProperties(false, false)).properties.map((p) => p.name) : [];
    return {
      didPause: true,
      frames: frames.map((f) => `${f.functionName}:${f.location().lineNumber + 1}`),
      top: top.functionName,
      locals: [`this=${thisObject?.description}`, ...properties.map((p) => `${p.name}=${p.value?.description ?? p.value?.value}`)],
      thisFields: fields.slice(0, 10),
    };
  });
  check(paused.didPause && paused.frames.length > 0, `pausing Java shows Java frames (${paused.frames?.slice(0, 6).join(' < ')})`);
  check(paused.locals?.some((l) => l.startsWith('this=')), `the top frame's scope lists this and locals (${paused.top}: ${paused.locals?.join(', ')})`);
  check(paused.thisFields?.length > 0, `this expands to its fields (${paused.thisFields?.join(', ')})`);

  const jsWhileJavaPaused = await inDevTools(devtools, async ({ page }) =>
    Promise.race([
      (window.__duringJavaPause = page.runtimeAgent().invoke_evaluate({ expression: '1 + 1', returnByValue: true }).then((r) => r.result?.value)),
      new Promise((resolve) => setTimeout(() => resolve('no answer within 3 s'), 3000)),
    ]));
  console.log(`info - JS evaluate while Java is paused: ${JSON.stringify(jsWhileJavaPaused)}`);

  await devtools.getByText('MessageQueue.next', { exact: true }).first().click().catch((error) => console.log(`info - ${error.message}`));
  await sleep(1000);
  await devtools.getByText('this', { exact: true }).first().click().catch(() => undefined);
  await sleep(1500);
  await devtools.screenshot({ path: path.join(out, 'java-debug.png') });

  const resumed = await inDevTools(devtools, async ({ SDK, java, page }) => {
    const debug = java.model(SDK.DebuggerModel.DebuggerModel);
    debug.resume();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const value = await Promise.race([
      page.runtimeAgent().invoke_evaluate({ expression: '20 + 22', returnByValue: true }).then((r) => r.result?.value),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000)),
    ]);
    const queued = await Promise.race([window.__duringJavaPause, new Promise((resolve) => setTimeout(() => resolve('lost'), 3000))]);
    return { isPaused: debug.isPaused(), value, queued };
  });
  check(!resumed.isPaused && resumed.value === 42, `resuming lets the app (and its JS) run again (${JSON.stringify(resumed)})`);

  // The idle main thread sits in nativePollOnce, which only returns for a queued message, and
  // input callbacks run inside it; a step into lands in the next Java line the main thread runs,
  // and a harmless key event makes sure there is one.
  setTimeout(() => adb('shell', 'input', 'keyevent', 'KEYCODE_SHIFT_LEFT'), 3000);
  const stepped = await inDevTools(devtools, async ({ SDK, java }) => {
    const debug = java.model(SDK.DebuggerModel.DebuggerModel);
    const once = () => new Promise((resolve) => {
      const listener = (event) => { debug.removeEventListener(SDK.DebuggerModel.Events.DebuggerPaused, listener); resolve(event); };
      debug.addEventListener(SDK.DebuggerModel.Events.DebuggerPaused, listener);
      setTimeout(() => resolve(null), 8000);
    });
    const top = () => { const f = debug.debuggerPausedDetails().callFrames[0]; return `${f.functionName}:${f.location().lineNumber + 1}`; };
    let event = once();
    debug.pause();
    if (!(await event)) return { didPause: false };
    const steps = [top()];
    for (const action of ['stepInto', 'stepOver', 'stepOver', 'stepOut']) {
      event = once();
      debug[action]();
      if (!(await event)) { steps.push(`${action}: no pause`); break; }
      steps.push(`${action} → ${top()}`);
    }
    debug.resume();
    return { didStep: steps.length === 5, steps };
  });
  check(stepped.didStep, `steps into, over and out (${stepped.steps?.join(' | ')})`);

  const idleStepOver = await inDevTools(devtools, async ({ SDK, java, page }) => {
    const debug = java.model(SDK.DebuggerModel.DebuggerModel);
    const once = () => new Promise((resolve) => {
      const listener = (event) => { debug.removeEventListener(SDK.DebuggerModel.Events.DebuggerPaused, listener); resolve(event); };
      debug.addEventListener(SDK.DebuggerModel.Events.DebuggerPaused, listener);
      setTimeout(() => resolve(null), 6000);
    });
    let event = once();
    debug.pause();
    if (!(await event)) return 'did not pause';
    event = once();
    debug.stepOver();
    void page.runtimeAgent().invoke_evaluate({ expression: '1', returnByValue: true });
    const stepped = (await event) !== null;
    const top = stepped ? debug.debuggerPausedDetails().callFrames[0] : null;
    if (stepped) debug.resume();
    else debug.pause();
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (debug.isPaused()) debug.resume();
    return stepped ? `stopped at ${top.functionName}:${top.location().lineNumber + 1}` : 'no stop within 6 s';
  });
  console.log(`info - step over from the idle native frame, then a JS evaluate posts a main-looper message: ${idleStepOver}`);

  // AndroidJsV8Inspector.send runs on the main thread for every message the JS inspector sends.
  const breakpoint = await inDevTools(devtools, async ({ SDK, java, page }) => {
    const debug = java.model(SDK.DebuggerModel.DebuggerModel);
    const set = await debug.setBreakpointByURL('java://com/tns/AndroidJsV8Inspector.java', 107, 0);
    const hit = new Promise((resolve) => {
      debug.addEventListener(SDK.DebuggerModel.Events.DebuggerPaused, resolve);
      setTimeout(() => resolve(null), 8000);
    });
    void page.runtimeAgent().invoke_evaluate({ expression: '"ping"', returnByValue: true });
    const didHit = (await hit) !== null;
    const frames = didHit ? debug.debuggerPausedDetails().callFrames.slice(0, 4).map((f) => `${f.functionName}:${f.location().lineNumber + 1}`) : [];
    if (set.breakpointId) await debug.removeBreakpoint(set.breakpointId);
    if (didHit) debug.resume();
    return { locations: set.locations.length, didHit, frames };
  });
  check(breakpoint.didHit && breakpoint.frames[0]?.startsWith('AndroidJsV8Inspector.send:108'), `a line breakpoint in app Java code hits (${JSON.stringify(breakpoint)})`);
  await sleep(1000);
  const alive = await inDevTools(devtools, ({ page }) => Promise.race([
    page.runtimeAgent().invoke_evaluate({ expression: '6 * 7', returnByValue: true }).then((r) => r.result?.value),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000)),
  ]));
  check(alive === 42, `the app keeps working after the breakpoint is removed (${alive})`);
} finally {
  const closed = await Promise.race([app.close().then(() => true), sleep(15000).then(() => false)]);
  if (!closed) {
    app.process().kill('SIGKILL');
    process.exitCode = 1;
  }
}
console.log(`\n${failures ? `${failures} FAILED` : 'all passed'}; screenshot ${path.join(out, 'java-debug.png')}`);
if (failures) process.exitCode = 1;
