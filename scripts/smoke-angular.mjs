#!/usr/bin/env node
// Angular DevTools acceptance test: the Angular panel of the NativeScript DevTools frontend shows the
// component tree of a NativeScript Angular app (with the app-side backend), keeps working across an
// app restart, and reports "not detected" for a non-Angular app.
//
//   node scripts/smoke-angular.mjs --udid <sim> | --serial <adb serial>
//     --ng-bundle <angular app id> --plain-bundle <non-Angular app id>
//
// The Angular app may import the backend, or leave it to the panel to inject (needs a
// @nativescript/core with `__inspector.getRootView`); --expect-injected checks for the latter.
//
// Needs NS_DEVTOOLS_FRONTEND_PATH and NS_DEVTOOLS_ANGULAR_UI_PATH (or vendored copies). Apps on the
// same simulator suspend each other when backgrounded, so the app under test is relaunched first.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';

const { values } = parseArgs({
  options: {
    udid: { type: 'string' },
    serial: { type: 'string' },
    'expect-injected': { type: 'boolean', default: false },
    'ng-bundle': { type: 'string' },
    'plain-bundle': { type: 'string' },
    out: { type: 'string', default: 'smoke-output/angular' },
    port: { type: 'string', default: '9460' },
  },
});
const { udid, serial, port } = values;
const ngBundle = values['ng-bundle'];
const plainBundle = values['plain-bundle'];
if (!(udid || serial) || !ngBundle || !plainBundle) {
  console.error('usage: smoke-angular.mjs --udid <udid> | --serial <adb serial> --ng-bundle <id> --plain-bundle <id>');
  process.exit(2);
}
const out = path.resolve(values.out);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const targetId = (bundle) => (serial ? `android:${serial}:${bundle}` : `ios-simulator:${udid}:${bundle}`);
const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8' });
const adb = (...args) => execFileSync('adb', ['-s', serial, ...args], { encoding: 'utf8' });
const relaunch = (bundle) => {
  if (serial) {
    adb('shell', 'am', 'force-stop', bundle);
    adb('shell', 'am', 'start', '-n', `${bundle}/com.tns.NativeScriptActivity`);
    return;
  }
  try {
    simctl('terminate', udid, bundle);
  } catch {
    // Not running.
  }
  simctl('launch', udid, bundle);
};

function check(condition, message) {
  if (!condition) throw new Error(`FAILED: ${message}`);
  console.log(`ok - ${message}`);
}

async function openAngularPanel(app, launcher, bundle) {
  const row = launcher.locator(`li[data-target-id="${targetId(bundle)}"]`);
  await row.waitFor({ timeout: 20000 });
  const [devtools] = await Promise.all([app.waitForEvent('window'), row.locator('button').click()]);
  await devtools.waitForLoadState('domcontentloaded');
  await sleep(2000);
  await devtools.evaluate(async () => {
    const UI = await import('./ui/legacy/legacy.js');
    await UI.ViewManager.ViewManager.instance().showView('angular-devtools');
  });
  return devtools;
}

/** The Angular DevTools UI iframe, once it has (re)loaded. */
async function uiFrame(devtools) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const frame = devtools.frames().find((candidate) => candidate.url().includes('/angular-devtools/index.html'));
    if (frame) return frame;
    await sleep(250);
  }
  throw new Error('Angular DevTools iframe never loaded');
}

async function waitForText(devtools, text, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const frame = await uiFrame(devtools);
    const found = await frame
      .locator(`text=${text}`)
      .first()
      .isVisible()
      .catch(() => false);
    if (found) return true;
    await sleep(500);
  }
  return false;
}

relaunch(ngBundle);
await sleep(4000);

const app = await electron.launch({ args: ['.'], env: { ...process.env, NS_DEVTOOLS_PORT: port, NS_DEVTOOLS_USER_DATA_DIR: path.join(out, 'user-data') } });
app.process().stdout.on('data', (chunk) => {
  for (const line of chunk.toString().split('\n')) if (line.startsWith('[proxy]')) console.log(line);
});

try {
  const launcher = await app.firstWindow();

  // 1. Angular app: component tree and properties.
  const devtools = await openAngularPanel(app, launcher, ngBundle);
  if (values['expect-injected']) {
    const scripts = await devtools.evaluate(async () => {
      const SDK = await import('./core/sdk/sdk.js');
      const pageTarget = () => SDK.TargetManager.TargetManager.instance().primaryPageTarget();
      for (let i = 0; i < 40 && !pageTarget(); i++) await new Promise((resolve) => setTimeout(resolve, 250));
      const target = pageTarget();
      const injected = () => target.model(SDK.DebuggerModel.DebuggerModel).scripts().some((s) => s.sourceURL === 'ns-angular-devtools-backend.js');
      for (let i = 0; i < 40 && !injected(); i++) await new Promise((resolve) => setTimeout(resolve, 250));
      const response = await target.runtimeAgent().invoke_evaluate({ expression: 'typeof globalThis.__nsDevtoolsGetRootView', returnByValue: true });
      return { injected: injected(), appAccessor: response.result?.value };
    });
    check(scripts.injected && scripts.appAccessor === 'undefined', `the panel injected the backend into an app without the workaround (${JSON.stringify(scripts)})`);
  }
  // The UI reopens on the last sub-tab it showed (kept in localStorage).
  check(await waitForText(devtools, 'Components', 30000), 'Angular DevTools UI loaded');
  await (await uiFrame(devtools)).locator('text=Components').first().click();
  check(await waitForText(devtools, 'PersonComponent', 30000), 'Angular panel shows PersonComponent in the component tree');
  check(await waitForText(devtools, 'ListViewComponent', 5000), 'tree includes ListViewComponent');
  await devtools.screenshot({ path: path.join(out, '1-tree.png') });

  const frame = await uiFrame(devtools);
  await frame.locator('text=PersonComponent').first().click();
  check(await waitForText(devtools, 'personService', 10000), 'selecting PersonComponent shows its properties');
  await devtools.screenshot({ path: path.join(out, '2-properties.png') });

  await frame.locator('text=Router Tree').first().click();
  await sleep(2000);
  await devtools.screenshot({ path: path.join(out, '2b-router.png') });
  const routerFrame = await uiFrame(devtools);
  const routes = await routerFrame.evaluate(() =>
    ['/items', '/item/:id'].filter((route) => document.body.textContent?.includes(route)),
  );
  check(routes.includes('/items') && routes.includes('/item/:id'), `Router Tree shows the app routes (${routes.join(', ')})`);

  await frame.locator('text=Injector Tree').first().click();
  await sleep(2000);
  await devtools.screenshot({ path: path.join(out, '2c-injectors.png') });
  check(await waitForText(devtools, 'Environment Hierarchy', 10000), 'Injector Tree renders');

  await frame.locator('text=Profiler').first().click();
  await frame.getByLabel('Start recording').click();
  await sleep(500);
  const changeDetected = await devtools.evaluate(async () => {
    const SDK = await import('./core/sdk/sdk.js');
    const target = SDK.TargetManager.TargetManager.instance().primaryPageTarget();
    const response = await target.runtimeAgent().invoke_evaluate({
      expression: `(() => {
        let component;
        const walk = (view) => {
          if (component || !view) return;
          try { component = ng.getComponent(view); } catch {}
          view.eachChildView?.((child) => { walk(child); return !component; });
        };
        walk((globalThis.__inspector?.getRootView ?? globalThis.__nsDevtoolsGetRootView)());
        if (component) ng.applyChanges(component);
        return Boolean(component);
      })()`,
      returnByValue: true,
    });
    return response.result?.value;
  });
  check(changeDetected === true, 'triggered change detection in the app while profiling');
  await sleep(1000);
  await frame.getByLabel('Stop recording').click();
  check(await waitForText(devtools, 'Clear recording', 10000) || (await frame.getByLabel('Clear recording').isVisible()), 'Profiler produced a recording');
  await devtools.screenshot({ path: path.join(out, '2d-profiler.png') });
  await frame.locator('text=Components').first().click();

  // 2. App restart: the panel reloads the UI for the new process by itself.
  const frameBefore = (await uiFrame(devtools)).url();
  relaunch(ngBundle);
  let reloaded = false;
  for (let attempt = 0; attempt < 60 && !reloaded; attempt++) {
    await sleep(500);
    reloaded = devtools.frames().some((f) => f.url().includes('/angular-devtools/index.html') && f.url() !== frameBefore);
  }
  check(reloaded, 'Angular UI reloaded for the relaunched app');
  check(await waitForText(devtools, 'PersonComponent', 30000), 'component tree is back after the restart');
  await devtools.screenshot({ path: path.join(out, '3-after-restart.png') });
  await devtools.close();

  // 3. Non-Angular app: the UI gives up cleanly instead of hanging.
  relaunch(plainBundle);
  await sleep(4000);
  const plain = await openAngularPanel(app, launcher, plainBundle);
  check(await waitForText(plain, 'Angular application not detected', 30000), 'non-Angular app shows "Angular application not detected"');
  await plain.screenshot({ path: path.join(out, '4-not-detected.png') });
  await plain.close();

  console.log(`\nscreenshots in ${out}`);
} finally {
  const closed = await Promise.race([app.close().then(() => true), sleep(15000).then(() => false)]);
  if (!closed) {
    console.log('WARN - app.close() timed out');
    app.process().kill('SIGKILL');
    process.exitCode = 1;
  }
}
