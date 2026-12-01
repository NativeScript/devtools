#!/usr/bin/env node
// Layout inspection check: screencast, Elements hover highlight (screencast + device), and
// inspect-by-pointing from the screencast and from the device.
//
//   node scripts/smoke-layout.mjs --udid <sim> --bundle <app id> --node-id <view id attribute>
//
// The app needs a @nativescript/core with the debugger's Overlay/Page/DOM layout support. Device
// tap-to-inspect needs a tap on the device: the script writes `<out>/READY-FOR-TAP` and waits up
// to 90s for a node to be selected that way; tap a view other than the current selection.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';

const { values } = parseArgs({
  options: {
    udid: { type: 'string' },
    bundle: { type: 'string' },
    'node-id': { type: 'string', default: 'boxed' },
    out: { type: 'string', default: 'smoke-output/layout' },
    port: { type: 'string', default: '9480' },
    'skip-device-tap': { type: 'boolean', default: false },
  },
});
const { udid, bundle, port } = values;
const viewId = values['node-id'];
if (!udid || !bundle) {
  console.error('usage: smoke-layout.mjs --udid <udid> --bundle <app id> [--node-id <id>]');
  process.exit(2);
}
const out = path.resolve(values.out);
mkdirSync(out, { recursive: true });
const readyFile = path.join(out, 'READY-FOR-TAP');
rmSync(readyFile, { force: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const simScreenshot = (name) =>
  execFileSync('xcrun', ['simctl', 'io', udid, 'screenshot', path.join(out, name)], { stdio: 'ignore' });

function check(condition, message) {
  if (!condition) throw new Error(`FAILED: ${message}`);
  console.log(`ok - ${message}`);
}

/** Runs in the DevTools page: helpers over the frontend's own models. */
const pageHelpers = `
  async function nsLayoutHelpers() {
    const SDK = await import('./core/sdk/sdk.js');
    const UI = await import('./ui/legacy/legacy.js');
    const target = SDK.TargetManager.TargetManager.instance().primaryPageTarget();
    const dom = target.model(SDK.DOMModel.DOMModel);
    const doc = await dom.requestDocument();
    const all = [];
    const walk = (node) => { all.push(node); for (const child of node.children() ?? []) walk(child); };
    walk(doc);
    const selected = () => UI.Context.Context.instance().flavor(SDK.DOMModel.DOMNode);
    const describe = (node) => node ? node.nodeName() + (node.getAttribute('id') ? '#' + node.getAttribute('id') : '') : null;
    return { SDK, UI, target, dom, all, selected, describe };
  }
`;

try {
  execFileSync('xcrun', ['simctl', 'terminate', udid, bundle], { stdio: 'ignore' });
} catch {
  // Not running.
}
execFileSync('xcrun', ['simctl', 'launch', udid, bundle], { stdio: 'ignore' });
await sleep(4000);

const app = await electron.launch({ args: ['.'], env: { ...process.env, NS_DEVTOOLS_PORT: port, NS_DEVTOOLS_USER_DATA_DIR: path.join(out, 'user-data') } });
try {
  const launcher = await app.firstWindow();
  const row = launcher.locator(`li[data-target-id="ios-simulator:${udid}:${bundle}"]`);
  await row.waitFor({ timeout: 20000 });
  const [devtools] = await Promise.all([app.waitForEvent('window'), row.locator('button').click()]);
  await devtools.waitForLoadState('domcontentloaded');
  await sleep(6000);

  // 1. Screencast shows the app.
  const canvas = devtools.locator('canvas.screencast-canvas, .screencast-canvas-container canvas').first();
  await canvas.waitFor({ timeout: 15000 });
  const box = await canvas.boundingBox();
  check(box && box.width > 100 && box.height > 100, `screencast canvas is shown (${box ? `${Math.round(box.width)}x${Math.round(box.height)}` : 'none'})`);
  const painted = await devtools.evaluate(() => {
    const el = document.querySelector('canvas.screencast-canvas') ?? document.querySelector('.screencast-canvas-container canvas');
    const ctx = el?.getContext('2d');
    if (!ctx || !el.width) return 0;
    const data = ctx.getImageData(0, 0, el.width, el.height).data;
    let nonWhite = 0;
    for (let i = 0; i < data.length; i += 4 * 97) if (data[i] < 240 || data[i + 1] < 240 || data[i + 2] < 240) nonWhite++;
    return nonWhite;
  });
  check(painted > 20, `screencast canvas has app pixels (${painted} sampled non-white)`);
  await devtools.screenshot({ path: path.join(out, '1-screencast.png') });

  // 2. Elements hover highlights the view on the screencast and on the device.
  const hovered = await devtools.evaluate(
    async ([helpers, id]) => {
      const { all, describe } = await (0, eval)(`${helpers}; nsLayoutHelpers`)();
      const node = all.find((n) => n.getAttribute?.('id') === id);
      if (!node) return null;
      node.highlight();
      return describe(node);
    },
    [pageHelpers, viewId],
  );
  check(hovered !== null, `found #${viewId} in the Elements tree (${hovered})`);
  await sleep(1500);
  await devtools.screenshot({ path: path.join(out, '2-hover-devtools.png') });
  simScreenshot('2-hover-device.png');
  console.log(`info - look at 2-hover-devtools.png (canvas) and 2-hover-device.png (device) for the #${viewId} highlight`);

  const reference = await devtools.evaluate(
    async ([helpers, id]) => {
      const { all, target } = await (0, eval)(`${helpers}; nsLayoutHelpers`)();
      const node = all.find((n) => n.getAttribute?.('id') === id);
      const object = await node.resolveToObject('smoke');
      const resolved = await object?.callFunctionJSON(function () { return this.id; });
      await target.domAgent().invoke_setInspectedNode({ nodeId: node.id });
      const dollar = await target.runtimeAgent().invoke_evaluate({ expression: '$0.id', returnByValue: true, includeCommandLineAPI: true });
      return [resolved, dollar.result?.value];
    },
    [pageHelpers, viewId],
  );
  check(reference.every((value) => value === viewId), `DOM.resolveNode and $0 give the view (${reference})`);

  // 3. Inspect from the screencast: hover and click the view's centre on the canvas.
  const target = await devtools.evaluate(
    async ([helpers, id]) => {
      const { all, dom } = await (0, eval)(`${helpers}; nsLayoutHelpers`)();
      const node = all.find((n) => n.getAttribute?.('id') === id);
      const { model } = await dom.target().domAgent().invoke_getBoxModel({ nodeId: node.id });
      const [x1, y1, , , x3, y3] = model.border;
      return { x: (x1 + x3) / 2, y: (y1 + y3) / 2 };
    },
    [pageHelpers, viewId],
  );
  const device = await devtools.evaluate(async () => {
    const SDK = await import('./core/sdk/sdk.js');
    const target = SDK.TargetManager.TargetManager.instance().primaryPageTarget();
    const r = await target.runtimeAgent().invoke_evaluate({
      expression: `(() => { const s = UIScreen.mainScreen.bounds.size; return { width: s.width, height: s.height }; })()`,
      returnByValue: true,
    });
    return r.result.value;
  });
  await devtools.evaluate(async () => {
    const UI = await import('./ui/legacy/legacy.js');
    void UI.ActionRegistry.ActionRegistry.instance().getAction('elements.toggle-element-search').execute();
  });
  await sleep(800);
  const point = { x: box.x + (target.x / device.width) * box.width, y: box.y + (target.y / device.height) * box.height };
  await devtools.mouse.move(point.x, point.y);
  await sleep(600);
  await devtools.mouse.click(point.x, point.y);
  await sleep(1500);
  const pickedFromScreencast = await devtools.evaluate(async (helpers) => {
    const { selected, describe } = await (0, eval)(`${helpers}; nsLayoutHelpers`)();
    return describe(selected());
  }, pageHelpers);
  check(pickedFromScreencast === hovered, `clicking #${viewId} on the screencast selects it (${pickedFromScreencast})`);
  await devtools.screenshot({ path: path.join(out, '3-inspect-screencast.png') });

  // 4. Inspect from the device: enter inspect mode and wait for a tap there.
  if (!values['skip-device-tap']) {
    await devtools.evaluate(async () => {
      const UI = await import('./ui/legacy/legacy.js');
      void UI.ActionRegistry.ActionRegistry.instance().getAction('elements.toggle-element-search').execute();
    });
    await sleep(1000);
    writeFileSync(readyFile, `${new Date().toISOString()}\n`);
    console.log(`info - inspect mode on; tap a view other than #${viewId} on the device within 90s`);
    let pickedOnDevice = null;
    for (let i = 0; i < 180 && !pickedOnDevice; i++) {
      await sleep(500);
      const current = await devtools.evaluate(async (helpers) => {
        const { selected, describe } = await (0, eval)(`${helpers}; nsLayoutHelpers`)();
        return describe(selected());
      }, pageHelpers);
      if (current && current !== pickedFromScreencast) pickedOnDevice = current;
    }
    rmSync(readyFile, { force: true });
    check(pickedOnDevice !== null, `tapping a view on the device selects it in Elements (${pickedOnDevice})`);
    await devtools.screenshot({ path: path.join(out, '4-inspect-device.png') });
  }
  console.log(`\nscreenshots in ${out}`);
} finally {
  rmSync(readyFile, { force: true });
  const closed = await Promise.race([app.close().then(() => true), sleep(15000).then(() => false)]);
  if (!closed) {
    app.process().kill('SIGKILL');
    process.exitCode = 1;
  }
}
if (existsSync(readyFile)) rmSync(readyFile);
