#!/usr/bin/env node
// End-to-end smoke test against a NativeScript debug build running on an iOS simulator.
//
//   node scripts/smoke-ios-simulator.mjs --udid <simulator udid> --bundle <app bundle id> [--out <dir>]
//
// The app must already be installed on the (booted) simulator. The test relaunches it, so don't
// point it at an app you are debugging elsewhere.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';

const { values } = parseArgs({
  options: {
    udid: { type: 'string' },
    bundle: { type: 'string' },
    out: { type: 'string', default: 'smoke-output' },
    port: { type: 'string', default: '9440' },
  },
});
if (!values.udid || !values.bundle) {
  console.error('usage: smoke-ios-simulator.mjs --udid <udid> --bundle <bundle id> [--out dir]');
  process.exit(2);
}
const { udid, bundle, port } = values;
const out = path.resolve(values.out);
mkdirSync(out, { recursive: true });
const targetId = `ios-simulator:${udid}:${bundle}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8' });

function check(condition, message) {
  if (!condition) throw new Error(`FAILED: ${message}`);
  console.log(`ok - ${message}`);
}

/** Runs an expression in the app through the DevTools frontend's own runtime agent. */
async function evaluateViaFrontend(devtoolsPage, expression) {
  return devtoolsPage.evaluate(async (expr) => {
    const SDK = await import('./core/sdk/sdk.js');
    const manager = SDK.TargetManager.TargetManager.instance();
    for (let i = 0; i < 50 && !manager.primaryPageTarget(); i++) await new Promise((r) => setTimeout(r, 100));
    const target = manager.primaryPageTarget();
    if (!target) return { error: 'frontend has no target' };
    const response = await target.runtimeAgent().invoke_evaluate({ expression: expr, returnByValue: true });
    return response.getError() ? { error: response.getError() } : { value: response.result.value };
  }, expression);
}

/** Types into the Console panel like a user would, then screenshots the result. */
async function consoleEval(devtoolsPage, expression, screenshot) {
  await devtoolsPage.evaluate(async () => {
    const UI = await import('./ui/legacy/legacy.js');
    await UI.ViewManager.ViewManager.instance().showView('console');
  });
  await sleep(800);
  await devtoolsPage.keyboard.type(expression);
  await devtoolsPage.keyboard.press('Enter');
  await sleep(1200);
  await devtoolsPage.screenshot({ path: path.join(out, screenshot) });
}

try {
  simctl('terminate', udid, bundle);
} catch {
  // Not running.
}
simctl('launch', udid, bundle);
await sleep(2500);

const cdpLog = [];
const app = await electron.launch({
  args: ['.'],
  env: { ...process.env, NS_DEVTOOLS_LOG_CDP: '1', NS_DEVTOOLS_PORT: port, NS_DEVTOOLS_USER_DATA_DIR: path.join(out, 'user-data') },
});
app.process().stdout.on('data', (chunk) => {
  const lines = chunk.toString().split('\n').filter(Boolean);
  cdpLog.push(...lines);
  for (const line of lines) if (line.startsWith('[proxy]')) console.log(line);
});
app.process().stderr.on('data', (chunk) => process.stderr.write(chunk));

try {
  const launcher = await app.firstWindow();
  const row = launcher.locator(`li[data-target-id="${targetId}"]`);
  await row.waitFor({ timeout: 15000 });
  check(true, `launcher lists ${bundle} on the simulator`);
  check(/Inspector starts on connect/.test(await row.textContent()), 'inspector not started by passive discovery');
  await launcher.screenshot({ path: path.join(out, '1-launcher.png') });

  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  check(list.some((entry) => entry.id === targetId && entry.webSocketDebuggerUrl), '/json/list exposes the target');

  // 1. Inspect from the list.
  const [devtools] = await Promise.all([app.waitForEvent('window'), row.locator('button').click()]);
  await devtools.waitForLoadState('domcontentloaded');
  const first = await evaluateViaFrontend(devtools, 'typeof global.__nsSmoke === "undefined" ? (global.__nsSmoke = 41 + 1) : -1');
  check(first.value === 42, `frontend evaluates in the app (got ${JSON.stringify(first)})`);
  await consoleEval(devtools, 'global.__nsSmoke * 2', '2-console.png');
  check(
    cdpLog.some((line) => line.includes(`${targetId} frontend→proxy Runtime.enable`)) &&
      cdpLog.some((line) => line.includes(`${targetId} frontend→proxy Debugger.enable`)),
    'frontend-initiated Runtime.enable/Debugger.enable crossed the bridge',
  );
  await sleep(3000);
  const debugging = await devtools.evaluate(async () => {
    const SDK = await import('./core/sdk/sdk.js');
    const Workspace = await import('./models/workspace/workspace.js');
    const target = SDK.TargetManager.TargetManager.instance().primaryPageTarget();
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    await target.runtimeAgent().invoke_evaluate({ expression: 'console.log("ns-smoke-log")' });
    await wait(1000);
    const logged = target
      .model(SDK.ConsoleModel.ConsoleModel)
      .messages()
      .some((message) => message.messageText.includes('ns-smoke-log'));

    const debuggerModel = target.model(SDK.DebuggerModel.DebuggerModel);
    // Pause from app code: a `debugger` evaluated directly inside Runtime.evaluate crashes
    // @nativescript/ios releases without NativeScript/ios#612.
    await target.runtimeAgent().invoke_evaluate({
      expression: 'setTimeout(() => { debugger; globalThis.__nsSmokeResumed = true; }, 100)',
    });
    for (let i = 0; i < 30 && !debuggerModel.isPaused(); i++) await wait(100);
    const paused = debuggerModel.isPaused();
    if (paused) debuggerModel.resume();
    await wait(500);
    const resumed = (
      await target.runtimeAgent().invoke_evaluate({ expression: 'globalThis.__nsSmokeResumed === true', returnByValue: true })
    ).result?.value;

    const urls = Workspace.Workspace.WorkspaceImpl.instance()
      .uiSourceCodes()
      .map((code) => code.url());
    return {
      sourceCount: urls.length,
      logged,
      paused,
      resumed,
      tsSources: urls.filter((url) => /\.ts$/.test(url)),
      fileSources: urls.filter((url) => url.startsWith('file://')),
    };
  });
  console.log(`info - ${debugging.sourceCount} sources in workspace; by URL: ${JSON.stringify(debugging.fileSources)}`);
  check(debugging.logged, 'app console.log reaches the Console');
  check(debugging.paused, 'a debugger statement in app code pauses execution');
  check(debugging.resumed, 'resume continues execution');
  check(debugging.tsSources.length > 0, `source maps resolve to .ts sources (${debugging.tsSources.join(', ')})`);
  await devtools.evaluate(async () => {
    const UI = await import('./ui/legacy/legacy.js');
    await UI.ViewManager.ViewManager.instance().showView('sources');
  });
  await sleep(1000);
  await devtools.screenshot({ path: path.join(out, '2b-sources.png') });

  await launcher.waitForFunction(
    (id) => document.querySelector(`li[data-target-id="${id}"]`)?.textContent?.includes('Inspector listening'),
    targetId,
    { timeout: 10000 },
  );
  check(true, 'launcher shows the inspector as listening after connect');

  // 2. Kill and relaunch the app (what the CLI does on a change). The same window must pick up
  // the new process by itself, keeping the user's breakpoints.
  const breakpointSet = await devtools.evaluate(async () => {
    const Workspace = await import('./models/workspace/workspace.js');
    const Breakpoints = await import('./models/breakpoints/breakpoints.js');
    const code = Workspace.Workspace.WorkspaceImpl.instance().uiSourceCodeForURL('file:///app/bundle.mjs');
    if (!code) return false;
    await Breakpoints.BreakpointManager.BreakpointManager.instance().setBreakpoint(code, 5, undefined, '', true, false, 'USER_ACTION');
    return true;
  });
  check(breakpointSet, 'set a breakpoint in file:///app/bundle.mjs');
  await sleep(500);
  const breakpointRequests = () => cdpLog.filter((line) => line.includes('frontend→proxy Debugger.setBreakpointByUrl')).length;
  const breakpointsBeforeRestart = breakpointRequests();
  const windowsBeforeRestart = app.windows().length;

  simctl('terminate', udid, bundle);
  await sleep(1000);
  simctl('launch', udid, bundle);
  let second;
  for (let attempt = 0; attempt < 30; attempt++) {
    await sleep(500);
    second = await evaluateViaFrontend(devtools, 'typeof global.__nsSmoke').catch((error) => ({ error: error.message }));
    if (second.value === 'undefined') break;
  }
  check(second?.value === 'undefined', `same window re-attached to the relaunched app without a reload (got ${JSON.stringify(second)})`);
  check(app.windows().length === windowsBeforeRestart, 'no window was reopened');
  await sleep(1000);
  check(breakpointRequests() > breakpointsBeforeRestart, 'breakpoint was re-applied to the new process');
  const afterRestart = await devtools.evaluate(async () => {
    const SDK = await import('./core/sdk/sdk.js');
    const target = SDK.TargetManager.TargetManager.instance().primaryPageTarget();
    await target.runtimeAgent().invoke_evaluate({ expression: 'console.log("ns-smoke-after-restart")' });
    await new Promise((r) => setTimeout(r, 1000));
    return SDK.TargetManager.TargetManager.instance()
      .models(SDK.ConsoleModel.ConsoleModel)
      .flatMap((model) => model.messages())
      .some((m) => m.messageText.includes('ns-smoke-after-restart'));
  });
  check(afterRestart, 'console.log from the relaunched app reaches the Console');
  await consoleEval(devtools, '"restarted:" + typeof global.__nsSmoke', '2c-after-restart.png');
  await devtools.close();

  // 3. Manual connection to the raw iOS socket.
  const pid = simctl('spawn', udid, 'launchctl', 'list')
    .split('\n')
    .find((line) => line.split('\t')[2]?.startsWith(`UIKitApplication:${bundle}[`))
    ?.split('\t')[0];
  const lsof = execFileSync('lsof', ['-nP', '-a', '-p', pid, '-iTCP', '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' });
  const iosPort = lsof.match(/:(\d+)\n/)?.[1];
  check(Boolean(iosPort), `found the app's inspector port (${iosPort})`);
  await launcher.fill('#manual-input', `127.0.0.1:${iosPort}`);
  await launcher.selectOption('#manual-kind', 'ios-socket');
  const [manualWindow] = await Promise.all([app.waitForEvent('window'), launcher.click('#manual button[type=submit]')]);
  await manualWindow.waitForLoadState('domcontentloaded');
  const manual = await evaluateViaFrontend(manualWindow, '"manual:" + (6 * 7)');
  check(manual.value === 'manual:42', `manual iOS socket connection evaluates (got ${JSON.stringify(manual)})`);
  await launcher.screenshot({ path: path.join(out, '3-launcher-manual.png') });
  await manualWindow.close();

  // 4. Manual WebSocket connections, against a plain Node inspector.
  const nodePort = Number(port) + 1;
  const node = spawn(process.execPath, [`--inspect=127.0.0.1:${nodePort}`, '-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  try {
    await sleep(1000);
    const [{ webSocketDebuggerUrl }] = await (await fetch(`http://127.0.0.1:${nodePort}/json/list`)).json();
    const inputs = [
      `127.0.0.1:${nodePort}`,
      `devtools://devtools/bundled/inspector.html?ws=${webSocketDebuggerUrl.replace('ws://', '')}`,
    ];
    await launcher.selectOption('#manual-kind', 'websocket');
    for (const input of inputs) {
      await launcher.fill('#manual-input', input);
      const [window] = await Promise.all([app.waitForEvent('window'), launcher.click('#manual button[type=submit]')]);
      await window.waitForLoadState('domcontentloaded');
      const result = await evaluateViaFrontend(window, 'process.pid');
      check(result.value === node.pid, `manual WebSocket "${input}" reaches the Node inspector`);
      await window.close();
    }
  } finally {
    node.kill();
  }

  console.log(`\nscreenshots in ${out}`);
} finally {
  writeFileSync(path.join(out, 'cdp.log'), cdpLog.join('\n'));
  const closed = await Promise.race([app.close().then(() => true), sleep(15000).then(() => false)]);
  if (!closed) {
    const pid = app.process().pid;
    console.log(`WARN - app.close() timed out; sampling pid ${pid} into ${path.join(out, 'quit-hang-sample.txt')}`);
    try {
      execFileSync('sample', [String(pid), '3', '-file', path.join(out, 'quit-hang-sample.txt')], { stdio: 'ignore' });
    } catch {
      // Diagnostics only.
    }
    app.process().kill('SIGKILL');
    process.exitCode = 1;
  }
}
