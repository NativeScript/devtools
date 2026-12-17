#!/usr/bin/env node
// Android check against a real device or emulator: attach, console, pause, node references,
// Elements highlight and inspect-by-tapping on the device, Performance, and re-attach after a restart.
//
//   node scripts/smoke-android.mjs --serial <adb serial> --app <package> [--out <dir>]
//
// The app needs #boxed, #left and #right views, a "TAP" button and "<n> taps left" label (the
// layout test app), and a @nativescript/core with `nscore` and the debugger's Overlay and view references.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';

const { values } = parseArgs({
  options: {
    serial: { type: 'string' },
    app: { type: 'string' },
    out: { type: 'string', default: 'smoke-output/android' },
    port: { type: 'string', default: '9500' },
  },
});
const { serial, port } = values;
const appId = values.app;
if (!serial || !appId) {
  console.error('usage: smoke-android.mjs --serial <adb serial> --app <package>');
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
const screenshot = (name) => writeFileSync(path.join(out, name), adb('exec-out', 'screencap', '-p'));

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
      const dom = target.model(SDK.DOMModel.DOMModel);
      const find = async (id) => {
        const all = [];
        const walk = (node) => { all.push(node); for (const child of node.children() ?? []) walk(child); };
        walk(await dom.requestDocument());
        return all.find((node) => node.getAttribute?.('id') === id);
      };
      const selected = () => {
        const node = UI.Context.Context.instance().flavor(SDK.DOMModel.DOMNode);
        return node ? node.nodeName() + (node.getAttribute('id') ? '#' + node.getAttribute('id') : '') : null;
      };
      const evaluate = async (expression, extra = {}) => {
        const response = await target.runtimeAgent().invoke_evaluate({ expression, returnByValue: true, ...extra });
        return response.exceptionDetails ? { error: response.exceptionDetails.exception?.description ?? 'threw' } : response.result?.value;
      };
      return run({ SDK, UI, target, dom, find, selected, evaluate }, arg);
    },
    [fn.toString(), arg],
  );

const boxOf = (devtools, id) =>
  inDevTools(devtools, async ({ find, target }, id) => {
    const { model } = await target.domAgent().invoke_getBoxModel({ nodeId: (await find(id)).id });
    const [left, top, , , right, bottom] = model.border;
    return { left, top, right, bottom };
  }, id);
const toggleInspect = (devtools) =>
  inDevTools(devtools, ({ UI }) => void UI.ActionRegistry.ActionRegistry.instance().getAction('elements.toggle-element-search').execute());
const tapsLeft = (devtools) =>
  inDevTools(devtools, ({ evaluate }) => evaluate(`(() => {
    let text;
    const walk = (view) => { if (/taps left/.test(view.text ?? '')) text = view.text; view.eachChildView?.((c) => { walk(c); return true; }); };
    walk(nscore.getWindows()[0].rootView);
    return text;
  })()`));

relaunch();
await sleep(5000);
adb('logcat', '-c');
const app = await electron.launch({ args: ['.'], env: { ...process.env, NS_DEVTOOLS_PORT: port, NS_DEVTOOLS_USER_DATA_DIR: path.join(out, 'user-data') } });
app.process().stdout.on('data', (chunk) => {
  for (const line of chunk.toString().split('\n')) if (line.startsWith('[proxy]')) console.log(line);
});
try {
  const launcher = await app.firstWindow();
  const row = launcher.locator(`li[data-target-id="android:${serial}:${appId}"]`);
  await row.waitFor({ timeout: 20000 });
  check(true, 'the app is listed');
  const [devtools] = await Promise.all([app.waitForEvent('window'), row.locator('button').click()]);
  const consoleErrors = [];
  devtools.on('console', (message) => message.type() === 'error' && consoleErrors.push(message.text()));
  await devtools.waitForLoadState('domcontentloaded');
  await sleep(6000);

  // 1. Console and debugger.
  check((await inDevTools(devtools, ({ evaluate }) => evaluate('__runtimeVersion + " " + typeof android'))).endsWith?.(' object'), 'evaluates in the app');
  const sources = await inDevTools(devtools, ({ SDK, target }) =>
    target.model(SDK.DebuggerModel.DebuggerModel).scripts().map((s) => [s.sourceURL, s.sourceMapURL ?? '']));
  check(sources.some(([url, map]) => url.includes('bundle') && map), `scripts carry source maps (${sources.filter(([, map]) => map).length} of ${sources.length})`);
  const tsSources = await devtools.evaluate(async () => {
    const Workspace = await import('./models/workspace/workspace.js');
    return Workspace.Workspace.WorkspaceImpl.instance().uiSourceCodes().map((code) => code.url()).filter((url) => /main-page\.ts|app\.ts/.test(url));
  });
  check(tsSources.length > 0, `Sources lists the app's TypeScript (${tsSources.slice(0, 2).join(', ')})`);
  const paused = await inDevTools(devtools, async ({ SDK, target }) => {
    const debug = target.model(SDK.DebuggerModel.DebuggerModel);
    const once = (event) => new Promise((resolve) => { debug.addEventListener(event, resolve); setTimeout(() => resolve(null), 8000); });
    const pausedEvent = once(SDK.DebuggerModel.Events.DebuggerPaused);
    void target.runtimeAgent().invoke_evaluate({ expression: 'setTimeout(() => { debugger; globalThis.__afterPause = 42; }, 50)' });
    const didPause = (await pausedEvent) !== null;
    const inPause = didPause ? (await target.runtimeAgent().invoke_evaluate({ expression: '1 + 1', returnByValue: true })).result?.value : null;
    if (didPause) debug.resume();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const after = await target.runtimeAgent().invoke_evaluate({ expression: 'globalThis.__afterPause', returnByValue: true });
    return { didPause, inPause, after: after.result?.value };
  });
  check(paused.didPause && paused.inPause === 2 && paused.after === 42, `debugger pauses, evaluates while paused, resumes (${JSON.stringify(paused)})`);

  // 2. Node references.
  const resolved = await inDevTools(devtools, async ({ find, dom }) => {
    const node = await find('boxed');
    const object = await node.resolveToObject('smoke');
    const text = object ? await object.callFunctionJSON(function () { return this.text; }) : null;
    return { className: object?.className ?? null, text };
  });
  check(resolved.text === 'Boxed', `DOM.resolveNode gives the view (${JSON.stringify(resolved)})`);
  const dollar = await inDevTools(devtools, async ({ find, evaluate, target }) => {
    const node = await find('boxed');
    await target.domAgent().invoke_setInspectedNode({ nodeId: node.id });
    return [await evaluate('$0.id'), await evaluate('$0.id', { includeCommandLineAPI: true })];
  });
  // Without the command line API, $0 is a global only on runtimes without ns:inspector.
  check(dollar[1] === 'boxed', `$0 is the inspected node in the console (${dollar[1]}; without the command line API: ${JSON.stringify(dollar[0])})`);

  // 3. Highlight on the device.
  screenshot('1-before.png');
  await inDevTools(devtools, async ({ find }) => (await find('boxed')).highlight());
  await sleep(1500);
  screenshot('2-highlight.png');
  await inDevTools(devtools, ({ SDK }) => SDK.OverlayModel.OverlayModel.hideDOMNodeHighlight(SDK.TargetManager.TargetManager.instance()));
  await sleep(1500);
  screenshot('3-highlight-off.png');
  const metrics = await inDevTools(devtools, ({ evaluate }) => evaluate(`(() => {
    const m = android.content.res.Resources.getSystem().getDisplayMetrics();
    const d = nscore.getWindows()[0].rootView._context.getResources().getDisplayMetrics();
    return { system: m.density, density: d.density };
  })()`));
  const boxes = {};
  for (const id of ['boxed', 'left', 'right']) boxes[id] = await boxOf(devtools, id);
  writeFileSync(path.join(out, 'boxes.json'), JSON.stringify({ metrics, boxes }, null, 2));
  console.log('info -', JSON.stringify({ metrics, boxes }));

  // 4. Inspect on the device, near the edges so that an offset shows up.
  const tap = (x, y) => adb('shell', 'input', 'tap', String(Math.round(x * metrics.density)), String(Math.round(y * metrics.density)));
  const points = [];
  for (const id of ['boxed', 'left', 'right']) {
    const b = boxes[id];
    const inset = 3;
    points.push([id, b.left + inset, b.top + inset], [id, b.right - inset, b.bottom - inset]);
  }
  for (const [id, x, y] of points) {
    const other = id === 'spinner' ? 'left' : id === 'boxed' ? 'left' : 'boxed';
    await inDevTools(devtools, async ({ SDK, find }, other) => {
      const Common = await import('./core/common/common.js');
      await Common.Revealer.reveal(await find(other));
    }, other);
    await sleep(500);
    await toggleInspect(devtools);
    await sleep(700);
    tap(x, y);
    await sleep(1500);
    const picked = await inDevTools(devtools, ({ selected }) => selected());
    check(picked === `Label#${id}`, `tapping #${id} at ${Math.round(x)},${Math.round(y)} selects it (${picked})`);
  }
  await devtools.screenshot({ path: path.join(out, '4-inspect-devtools.png') });

  // 5. Inspect mode swallows touches, and only then.
  const button = await inDevTools(devtools, async ({ target, dom }) => {
    const all = [];
    const walk = (node) => { all.push(node); for (const child of node.children() ?? []) walk(child); };
    walk(await dom.requestDocument());
    const node = all.find((n) => n.nodeName() === 'Button');
    const { model } = await target.domAgent().invoke_getBoxModel({ nodeId: node.id });
    return { x: (model.border[0] + model.border[2]) / 2, y: (model.border[1] + model.border[5]) / 2 };
  });
  const before = await tapsLeft(devtools);
  await toggleInspect(devtools);
  await sleep(700);
  tap(button.x, button.y);
  await sleep(1500);
  const during = await tapsLeft(devtools);
  const pickedButton = await inDevTools(devtools, ({ selected }) => selected());
  check(during === before && pickedButton?.startsWith('Button'), `a tap in inspect mode picks the button without pressing it (${before} → ${during}, ${pickedButton})`);
  tap(button.x, button.y);
  await sleep(1000);
  const after = await tapsLeft(devtools);
  check(after !== during, `taps reach the app again after the pick (${during} → ${after})`);

  // 6. Cancelling from DevTools gives touches back too.
  await toggleInspect(devtools);
  await sleep(500);
  await toggleInspect(devtools);
  await sleep(700);
  tap(button.x, button.y);
  await sleep(1000);
  check((await tapsLeft(devtools)) !== after, 'taps reach the app after inspect mode is cancelled from DevTools');

  // 7. CPU profile.
  const profile = await inDevTools(devtools, async ({ target }) => {
    const agent = target.profilerAgent();
    await agent.invoke_enable();
    await agent.invoke_start();
    await target.runtimeAgent().invoke_evaluate({ expression: 'for (let t = Date.now(); Date.now() - t < 300;);' });
    return (await agent.invoke_stop()).profile?.samples?.length ?? 0;
  });
  check(profile > 10, `records a CPU profile (${profile} samples)`);

  // 8. Restart: re-attaches by itself.
  relaunch();
  let reattached = null;
  for (let i = 0; i < 40 && reattached === null; i++) {
    await sleep(500);
    reattached = await inDevTools(devtools, ({ evaluate, find }) => find('boxed').then((node) => (node ? evaluate('typeof __inspector.getViewById') : null))).catch(() => null);
  }
  check(reattached === 'function', 'DevTools re-attaches after the app restarts, with no click');
  await sleep(3000);
  await inDevTools(devtools, async ({ find }) => (await find('right')).highlight());
  await sleep(1500);
  screenshot('5-highlight-after-restart.png');
  await devtools.screenshot({ path: path.join(out, '5-devtools.png') });

  writeFileSync(path.join(out, 'devtools-errors.txt'), consoleErrors.join('\n'));
  console.log(`info - ${consoleErrors.length} DevTools console errors, see devtools-errors.txt`);
} finally {
  writeFileSync(path.join(out, 'logcat.txt'), adb('logcat', '-d'));
  const closed = await Promise.race([app.close().then(() => true), sleep(15000).then(() => false)]);
  if (!closed) {
    app.process().kill('SIGKILL');
    process.exitCode = 1;
  }
}
console.log(`\n${failures ? `${failures} FAILED` : 'all passed'}; output in ${out}`);
if (failures) process.exitCode = 1;
