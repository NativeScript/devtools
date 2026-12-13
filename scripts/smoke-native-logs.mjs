#!/usr/bin/env node
// Native logs on Android: a line the app writes with android.util.Log shows up in the Console
// as a Log entry, once, and a JS console.log still shows up once. Also after an app restart.
//
//   node scripts/smoke-native-logs.mjs --serial <adb serial> --app <package> [--out <dir>]
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';

const { values } = parseArgs({
  options: {
    serial: { type: 'string' },
    app: { type: 'string' },
    out: { type: 'string', default: 'smoke-output/native-logs' },
    port: { type: 'string', default: '9531' },
  },
});
const { serial, port } = values;
const appId = values.app;
if (!serial || !appId) {
  console.error('usage: smoke-native-logs.mjs --serial <adb serial> --app <package>');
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

let failures = 0;
function check(condition, message) {
  console.log(`${condition ? 'ok' : 'FAILED'} - ${message}`);
  if (!condition) failures++;
}

/** Logs a native and a JS line tagged with `nonce`, then returns the Console's messages mentioning it. */
const probe = (devtools, nonce) =>
  devtools.evaluate(async (nonce) => {
    const SDK = await import('./core/sdk/sdk.js');
    const target = SDK.TargetManager.TargetManager.instance().primaryPageTarget();
    await target.runtimeAgent().invoke_evaluate({
      expression: `android.util.Log.w("NSDevtoolsSmoke", "native-${nonce}"); console.log("js-${nonce}")`,
    });
    await new Promise((resolve) => setTimeout(resolve, 3000));
    return SDK.ConsoleModel.ConsoleModel.allMessagesUnordered(SDK.TargetManager.TargetManager.instance())
      .filter((message) => message.messageText.includes(nonce))
      .map((message) => ({ source: message.source, level: message.level, text: message.messageText }));
  }, nonce);

const verify = async (devtools, label) => {
  const nonce = `${label}-${Date.now()}`;
  const messages = await probe(devtools, nonce);
  console.log('info -', JSON.stringify(messages));
  const native = messages.filter((message) => message.text.includes(`native-${nonce}`));
  const js = messages.filter((message) => message.text.includes(`js-${nonce}`));
  check(
    native.length === 1 && native[0].source === 'other' && native[0].level === 'warning' && native[0].text === `NSDevtoolsSmoke: native-${nonce}`,
    `${label}: the native Log.w line is in the Console once, as a warning from source "other"`,
  );
  check(js.length === 1 && js[0].source === 'console-api', `${label}: console.log is in the Console once (${js.map((m) => m.source)})`);
  return messages;
};

relaunch();
await sleep(5000);
const app = await electron.launch({ args: ['.'], env: { ...process.env, NS_DEVTOOLS_PORT: port, NS_DEVTOOLS_USER_DATA_DIR: path.join(out, 'user-data') } });
app.process().stdout.on('data', (chunk) => {
  for (const line of chunk.toString().split('\n')) if (/^\[(proxy|logs)\]/.test(line)) console.log(line);
});
try {
  const launcher = await app.firstWindow();
  const row = launcher.locator(`li[data-target-id="android:${serial}:${appId}"]`);
  await row.waitFor({ timeout: 20000 });
  const [devtools] = await Promise.all([app.waitForEvent('window'), row.locator('button').click()]);
  await devtools.waitForLoadState('domcontentloaded');
  await sleep(6000);

  await verify(devtools, 'first');
  const tags = await devtools.evaluate(async () => {
    const SDK = await import('./core/sdk/sdk.js');
    const counts = {};
    for (const message of SDK.ConsoleModel.ConsoleModel.allMessagesUnordered(SDK.TargetManager.TargetManager.instance())) {
      if (message.source !== 'other') continue;
      const tag = message.messageText.split(':')[0];
      counts[tag] = (counts[tag] ?? 0) + 1;
    }
    return counts;
  });
  writeFileSync(path.join(out, 'native-tags.json'), JSON.stringify(tags, null, 2));
  console.log('info - native tags:', JSON.stringify(tags));

  relaunch();
  let reattached = false;
  for (let i = 0; i < 40 && !reattached; i++) {
    await sleep(500);
    reattached = await devtools
      .evaluate(async () => {
        const SDK = await import('./core/sdk/sdk.js');
        const target = SDK.TargetManager.TargetManager.instance().primaryPageTarget();
        const response = await target?.runtimeAgent().invoke_evaluate({ expression: 'typeof android', returnByValue: true });
        return response?.result?.value === 'object';
      })
      .catch(() => false);
  }
  check(reattached, 'DevTools re-attaches after the app restarts');
  await sleep(3000);
  await verify(devtools, 'restarted');
  await devtools.evaluate(async () => {
    const UI = await import('./ui/legacy/legacy.js');
    await UI.ViewManager.ViewManager.instance().showView('console');
  });
  await sleep(1000);
  await devtools.screenshot({ path: path.join(out, 'console.png') });
} finally {
  const closed = await Promise.race([app.close().then(() => true), sleep(15000).then(() => false)]);
  if (!closed) {
    app.process().kill('SIGKILL');
    process.exitCode = 1;
  }
}
console.log(`\n${failures ? `${failures} FAILED` : 'all passed'}; output in ${out}`);
if (failures) process.exitCode = 1;
