#!/usr/bin/env node
// Java-over-JDWP prototype check: the "Java (main)" target shows up next to the JS page target,
// pauses the main thread with Java frames and scopes, and resumes with the app still working.
//
//   node scripts/smoke-java-debug.mjs --serial <adb serial> --app <package>
//
// With --user-sources, checks the app's own Java and Kotlin instead: the project's files are
// listed before any stop, and breakpoints set from the frontend before their classes load hit
// when JS calls them. It restarts the app so those classes aren't loaded yet. The project must
// contain the demo classes the checks call (see docs/native-debugging.md):
//
//   node scripts/smoke-java-debug.mjs --serial <adb serial> --app <package> --user-sources --project <dir>
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';

const { values } = parseArgs({
  options: {
    serial: { type: 'string' },
    app: { type: 'string' },
    out: { type: 'string', default: 'smoke-output' },
    port: { type: 'string', default: '9512' },
    'user-sources': { type: 'boolean', default: false },
    project: { type: 'string' },
  },
});
const { serial, port } = values;
const appId = values.app;
const userSources = values['user-sources'];
if (!serial || !appId || (userSources && !values.project)) {
  console.error('usage: smoke-java-debug.mjs --serial <adb serial> --app <package> [--user-sources --project <dir>]');
  process.exit(2);
}
const out = path.resolve(values.out);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const adb = (...args) => execFileSync('adb', ['-s', serial, ...args], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
const pidOf = () => {
  try {
    return adb('shell', 'pidof', appId).toString().trim();
  } catch {
    return '';
  }
};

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

if (userSources) adb('shell', 'am', 'force-stop', appId);
// Android freezes cached apps, which stops their JS inspector from answering; launching brings
// the app to the foreground either way.
adb('shell', 'monkey', '-p', appId, '-c', 'android.intent.category.LAUNCHER', '1');
for (let i = 0; i < 20 && !pidOf(); i++) await sleep(500);
await sleep(userSources ? 5000 : 1000);
const userData = path.join(out, userSources ? 'java-user-sources-data' : 'java-user-data');
// Breakpoints persist in the profile; a run must not inherit the last one's.
if (userSources) rmSync(userData, { recursive: true, force: true });
const env = { ...process.env, NS_DEVTOOLS_NATIVE_DEBUG: '1', NS_DEVTOOLS_PORT: port, NS_DEVTOOLS_USER_DATA_DIR: userData };
if (userSources) {
  env.NS_DEVTOOLS_PROJECT_DIR = path.resolve(values.project);
  delete env.NS_DEVTOOLS_JAVA_SOURCES;
} else {
  env.NS_DEVTOOLS_JAVA_SOURCES ??= path.join(process.env.HOME, 'projects/scratch/ns-devtools-ng-app/platforms/android/app/src');
}
const app = await electron.launch({ args: ['.'], env });
const launchedAt = Date.now();
app.process().stdout.on('data', (chunk) => {
  for (const line of chunk.toString().split('\n')) if (line.startsWith('[proxy]')) console.log(`${line} (+${((Date.now() - launchedAt) / 1000).toFixed(1)} s)`);
});
const screenshots = [];
try {
  const launcher = await app.firstWindow();
  const row = launcher.locator(`li[data-target-id="android:${serial}:${appId}"]`);
  await row.waitFor({ timeout: 20000 });
  const [devtools] = await Promise.all([app.waitForEvent('window'), row.locator('button').click()]);
  const openedAt = Date.now();
  await devtools.waitForLoadState('domcontentloaded');
  await devtools.setViewportSize?.({ width: 1400, height: 900 }).catch(() => undefined);
  if (userSources) await userSourceChecks(devtools, openedAt);
  else await runtimeChecks(devtools);
} finally {
  const closed = await Promise.race([app.close().then(() => true), sleep(15000).then(() => false)]);
  if (!closed) {
    app.process().kill('SIGKILL');
    process.exitCode = 1;
  }
}
console.log(`\n${failures ? `${failures} FAILED` : 'all passed'}; screenshots ${screenshots.join(', ')}`);
if (failures) process.exitCode = 1;

async function runtimeChecks(devtools) {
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
  screenshots.push(path.join(out, 'java-debug.png'));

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
}

async function userSourceChecks(devtools, openedAt) {
  const greeter = 'java://com/example/nsdebug/Greeter.java';
  const counter = 'java://com/example/nsdebug/Counter.kt';

  let listed = null;
  while (Date.now() - openedAt < 20000) {
    listed = await inDevTools(devtools, async ({ SDK, java }, urls) => {
      if (!java) return null;
      const Workspace = await import('./models/workspace/workspace.js');
      const scripts = java.model(SDK.DebuggerModel.DebuggerModel).scripts();
      const files = [];
      for (const url of urls) {
        const script = scripts.find((s) => s.sourceURL === url);
        if (!script) return null;
        const text = (await script.requestContentData()).text;
        files.push({ url, inWorkspace: Boolean(Workspace.Workspace.WorkspaceImpl.instance().uiSourceCodeForURL(url)), firstLine: text.split('\n')[0] });
      }
      return { count: scripts.length, files, paused: java.model(SDK.DebuggerModel.DebuggerModel).isPaused() };
    }, [greeter, counter]).catch(() => null);
    if (listed) break;
    await sleep(250);
  }
  const listedAfter = Date.now() - openedAt;
  check(
    listed?.files.every((f) => f.inWorkspace && f.firstLine.startsWith('package com.example.nsdebug')) && !listed.paused,
    `the app's Java and Kotlin files are in Sources from disk, without a stop, ${listedAfter} ms after opening (${listed?.count} scripts: ${listed?.files.map((f) => f.url).join(', ')})`,
  );
  if (!listed) return;

  await inDevTools(devtools, async ({ UI }) => UI.ViewManager.ViewManager.instance().showView('sources'));
  await sleep(1000);
  await inDevTools(devtools, async ({ UI }, urls) => {
    const Workspace = await import('./models/workspace/workspace.js');
    await UI.ViewManager.ViewManager.instance().showView('navigator-network');
    const navigator = await UI.ViewManager.ViewManager.instance().view('navigator-network').widget();
    for (const url of urls) navigator.revealUISourceCode(Workspace.Workspace.WorkspaceImpl.instance().uiSourceCodeForURL(url), false);
  }, [greeter, counter]).catch((error) => console.log(`info - revealing the files in the Page tree failed: ${error.message}`));
  await sleep(500);
  const inTree = await Promise.all(['Greeter.java', 'Counter.kt'].map((name) => devtools.getByRole('treeitem').filter({ hasText: name }).first().isVisible()));
  check(inTree.length === 2 && inTree.every(Boolean), `the Page tree shows com > example/nsdebug > Greeter.java and Counter.kt before any stop`);
  const listedShot = path.join(out, 'java-user-sources-listed.png');
  await devtools.screenshot({ path: listedShot });
  screenshots.push(listedShot);

  const specs = [
    { key: 'greet', url: greeter, line: 13 },
    { key: 'anonymous', url: greeter, line: 18 },
    { key: 'kotlin', url: counter, line: 7 },
    { key: 'inlined', url: counter, line: 27 },
  ];
  const set = await inDevTools(devtools, async ({ SDK, UI, java }, specs) => {
    const Workspace = await import('./models/workspace/workspace.js');
    const Breakpoints = await import('./models/breakpoints/breakpoints.js');
    const debug = java.model(SDK.DebuggerModel.DebuggerModel);
    const agent = java.debuggerAgent();
    window.__set = [];
    window.__resolved = [];
    const setByUrl = agent.invoke_setBreakpointByUrl.bind(agent);
    agent.invoke_setBreakpointByUrl = async (params) => {
      const started = performance.now();
      const response = await setByUrl(params);
      window.__set.push({ id: response.breakpointId, line: params.lineNumber + 1, locations: response.locations?.length ?? -1, ms: Math.round(performance.now() - started) });
      return response;
    };
    window.__removed = [];
    const removeById = agent.invoke_removeBreakpoint.bind(agent);
    agent.invoke_removeBreakpoint = async (params) => {
      const response = await removeById(params);
      window.__removed.push(params.breakpointId);
      return response;
    };
    const resolved = debug.breakpointResolved.bind(debug);
    debug.breakpointResolved = (id, location) => {
      window.__resolved.push({ id, line: location.lineNumber + 1 });
      resolved(id, location);
    };
    window.__pause = (ms) => new Promise((resolve) => {
      const done = (value) => { debug.removeEventListener(SDK.DebuggerModel.Events.DebuggerPaused, listener); clearTimeout(timer); resolve(value); };
      const listener = () => done(true);
      const timer = setTimeout(() => done(false), ms);
      debug.addEventListener(SDK.DebuggerModel.Events.DebuggerPaused, listener);
    });
    window.__top = async () => {
      const details = debug.debuggerPausedDetails();
      const frames = details.callFrames;
      UI.Context.Context.instance().setFlavor(SDK.Target.Target, java);
      debug.setSelectedCallFrame(frames[0]);
      const { properties } = await frames[0].scopeChain()[0].object().getAllProperties(false, false);
      return {
        hitBreakpoints: details.breakpointIds,
        url: frames[0].script.sourceURL,
        line: frames[0].location().lineNumber + 1,
        frames: frames.slice(0, 3).map((f) => `${f.functionName} ${f.script.sourceURL.split('/').pop()}:${f.location().lineNumber + 1}`),
        locals: properties.map((p) => `${p.name}=${p.value?.description ?? p.value?.value}`),
      };
    };
    const manager = Breakpoints.BreakpointManager.BreakpointManager.instance();
    window.__breakpoints = {};
    for (const { key, url, line } of specs) {
      const uiSourceCode = Workspace.Workspace.WorkspaceImpl.instance().uiSourceCodeForURL(url);
      window.__breakpoints[key] = await manager.setBreakpoint(uiSourceCode, line - 1, 0, '', true, false, 'USER_ACTION');
    }
    for (let i = 0; i < 40 && window.__set.length < specs.length; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    return window.__set;
  }, specs);
  check(
    set.length === specs.length && set.every((s) => s.locations === 0),
    `breakpoints set from the frontend before their classes load are pending (${set.map((s) => `${s.line}: ${s.locations} locations in ${s.ms} ms`).join(', ')})`,
  );

  const idOf = (line) => set.find((s) => s.line === line)?.id;

  // The JS call blocks while Java is paused, so it is only awaited after the last stop.
  const call = (expression) => inDevTools(devtools, async ({ page }, expression) => {
    const started = performance.now();
    const pause = window.__pause(10000);
    window.__value = page.runtimeAgent().invoke_evaluate({ expression, returnByValue: true }).then((r) => r.result?.value ?? r.exceptionDetails?.exception?.description);
    return (await pause) ? { ms: Math.round(performance.now() - started), ...(await window.__top()) } : null;
  }, expression);
  // The breakpoint is also set on the page target, whose removal only completes once the main
  // thread runs again, so only the Java target's removal is awaited.
  const removeAndResume = (key, line, expectStop) => inDevTools(devtools, async ({ SDK, java }, [key, id, expectStop]) => {
    void window.__breakpoints[key].remove(false);
    for (let i = 0; i < 50 && !window.__removed.includes(id); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    const pause = window.__pause(expectStop ? 10000 : 1500);
    java.model(SDK.DebuggerModel.DebuggerModel).resume();
    if (await pause) return { stop: await window.__top() };
    return { value: await Promise.race([window.__value, new Promise((resolve) => setTimeout(() => resolve('timeout'), 8000))]) };
  }, [key, idOf(line), expectStop]);

  const greet = await call('new com.example.nsdebug.Greeter("smoke").greet(2)');
  check(
    greet?.url === greeter && greet.line === 13 && greet.hitBreakpoints.includes(idOf(13)) && ['times=2', 'i=0'].every((l) => greet.locals.includes(l)),
    `a Java breakpoint hits when JS calls the class (${JSON.stringify(greet)})`,
  );
  const anonymous = await removeAndResume('greet', 13, true);
  check(
    anonymous.stop?.url === greeter && anonymous.stop.line === 18 && anonymous.stop.frames[0].startsWith('Greeter$1.format'),
    `removing it lets the loop run on, and a breakpoint in an anonymous class hits (${JSON.stringify(anonymous)})`,
  );
  const greeted = await removeAndResume('anonymous', 18, false);
  check(greeted.value === '[Hello, smoke!Hello, smoke!]', `the JS call returns after resume (${JSON.stringify(greeted)})`);

  const kotlin = await call('com.example.nsdebug.CounterKt.describe(3)');
  check(
    kotlin?.url === counter && kotlin.line === 7 && kotlin.hitBreakpoints.includes(idOf(7)) && kotlin.locals.some((l) => l.startsWith('total=')),
    `a Kotlin breakpoint hits, with locals (${JSON.stringify(kotlin)})`,
  );
  await inDevTools(devtools, async ({ UI }) => UI.ViewManager.ViewManager.instance().showView('navigator-network'));
  await sleep(1500);
  const screenshot = path.join(out, 'java-user-sources-kotlin.png');
  await devtools.screenshot({ path: screenshot });
  screenshots.push(screenshot);
  const inlined = await removeAndResume('kotlin', 7, true);
  check(
    inlined.stop?.line === 27 && inlined.stop.frames[1] === 'Counter.sum Counter.kt:22',
    `a frame in inlined Kotlin code maps through the SMAP to the inline function's line (${JSON.stringify(inlined)})`,
  );
  const described = await removeAndResume('inlined', 27, false);
  check(described.value === 'Counter: 6', `the Kotlin call returns after resume (${JSON.stringify(described)})`);

  const resolved = await inDevTools(devtools, () => window.__resolved);
  check(
    specs.every(({ line }) => resolved.some((r) => r.id === idOf(line) && r.line === line)),
    `each breakpoint was resolved as its class loaded (${JSON.stringify(resolved)})`,
  );
  const alive = await inDevTools(devtools, async ({ SDK, java, page }) => ({
    paused: java.model(SDK.DebuggerModel.DebuggerModel).isPaused(),
    value: await Promise.race([
      page.runtimeAgent().invoke_evaluate({ expression: '6 * 7', returnByValue: true }).then((r) => r.result?.value),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000)),
    ]),
  }));
  check(!alive.paused && alive.value === 42, `the app and its JS keep working (${JSON.stringify(alive)})`);
}
