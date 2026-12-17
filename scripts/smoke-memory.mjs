#!/usr/bin/env node
// Memory check on iOS (simulator) or Android: a heap snapshot through the shell, the native
// nodes and cross-heap edges the runtime adds to it, and ns:runtime's leak probe.
//
//   node scripts/smoke-memory.mjs --udid <simulator udid> --bundle <bundle id> [--out <dir>]
//   node scripts/smoke-memory.mjs --serial <adb serial> --bundle <package> [--out <dir>]
//
// Needs a debug build: the leak probe ships in debug builds only.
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
    out: { type: 'string', default: 'smoke-output/memory' },
    port: { type: 'string', default: '9510' },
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
        const response = await target.runtimeAgent().invoke_evaluate({ expression, returnByValue: true, silent: true, includeCommandLineAPI: true });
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
app.process().stdout.on('data', (chunk) => {
  for (const line of chunk.toString().split('\n')) if (line.startsWith('[proxy]')) console.log(line);
});
try {
  const launcher = await app.firstWindow();
  const row = launcher.locator(`li[data-target-id="${targetId}"]`);
  await row.waitFor({ timeout: 20000 });
  const [devtools] = await Promise.all([app.waitForEvent('window'), row.locator('button').click()]);
  await devtools.waitForLoadState('domcontentloaded');
  await sleep(4000);

  const runtime = await inDevTools(devtools, ({ evaluate }) => evaluate('__runtimeVersion'));
  console.log(`info - runtime ${JSON.stringify(runtime)}`);

  const hasMemoryPanel = await inDevTools(devtools, ({ UI }) => Boolean(UI.ViewManager.ViewManager.instance().view('heap-profiler')));
  check(hasMemoryPanel, 'the Memory panel is available');

  // 1. A heap snapshot through the shell, summarized in the page: the JSON can be tens of MB.
  const started = Date.now();
  const snapshot = await inDevTools(devtools, async ({ SDK, target }, keep) => {
    const model = target.model(SDK.HeapProfilerModel.HeapProfilerModel);
    const chunks = [];
    const listener = model.addEventListener(SDK.HeapProfilerModel.Events.ADD_HEAP_SNAPSHOT_CHUNK, (event) => chunks.push(event.data));
    await model.takeHeapSnapshot({ reportProgress: false, captureNumericValue: false, exposeInternals: false });
    model.removeEventListener(SDK.HeapProfilerModel.Events.ADD_HEAP_SNAPSHOT_CHUNK, listener.listener);
    const text = chunks.join('');
    const json = JSON.parse(text);
    const { node_fields: nodeFields, edge_fields: edgeFields, node_types: nodeTypes, edge_types: edgeTypes } = json.snapshot.meta;
    const nodeStride = nodeFields.length;
    const edgeStride = edgeFields.length;
    const typeNames = nodeTypes[0];
    const edgeTypeNames = edgeTypes[0];
    const nameAt = nodeFields.indexOf('name');
    const typeAt = nodeFields.indexOf('type');
    const sizeAt = nodeFields.indexOf('self_size');
    const edgeCountAt = nodeFields.indexOf('edge_count');
    const nativeByPrefix = {};
    const nativeSamples = [];
    let nativeBytes = 0;
    let nativeNodes = 0;
    const nodeIndexOfOrdinal = [];
    for (let i = 0; i < json.nodes.length; i += nodeStride) {
      nodeIndexOfOrdinal.push(i);
      if (typeNames[json.nodes[i + typeAt]] !== 'native') continue;
      const name = json.strings[json.nodes[i + nameAt]];
      const prefix = name.split(' ')[0];
      nativeByPrefix[prefix] = (nativeByPrefix[prefix] ?? 0) + 1;
      if (/^(ObjC|Java) /.test(name)) {
        nativeNodes++;
        nativeBytes += json.nodes[i + sizeAt];
        if (nativeSamples.length < 8) nativeSamples.push(name);
      }
    }
    const nsEdges = {};
    let nativeToNative = 0;
    let edgeIndex = 0;
    const isOurs = (nodeIndex) => /^(ObjC|Java) /.test(json.strings[json.nodes[nodeIndex + nameAt]]) && typeNames[json.nodes[nodeIndex + typeAt]] === 'native';
    for (let i = 0; i < json.nodes.length; i += nodeStride) {
      const count = json.nodes[i + edgeCountAt];
      for (let e = 0; e < count; e++, edgeIndex += edgeStride) {
        const type = edgeTypeNames[json.edges[edgeIndex]];
        const to = json.edges[edgeIndex + 2];
        const name = type === 'element' || type === 'hidden' ? null : json.strings[json.edges[edgeIndex + 1]];
        if (name?.startsWith('ns:')) nsEdges[name] = (nsEdges[name] ?? 0) + 1;
        if (isOurs(i) && isOurs(to)) nativeToNative++;
      }
    }
    return {
      bytes: text.length,
      nodes: json.nodes.length / nodeStride,
      nativeNodes,
      nativeBytes,
      nativeByPrefix,
      nativeSamples,
      nsEdges,
      nativeToNative,
      raw: keep ? text : undefined,
    };
  }, values['keep-snapshot']);
  if (snapshot.raw) {
    writeFileSync(path.join(out, 'app.heapsnapshot'), snapshot.raw);
    delete snapshot.raw;
  }
  console.log(`info - snapshot in ${Date.now() - started} ms: ${JSON.stringify(snapshot)}`);
  check(snapshot.nodes > 1000, `a heap snapshot arrives through the shell (${snapshot.nodes} nodes)`);
  check(snapshot.nativeNodes > 0, `the snapshot has native object nodes (${snapshot.nativeNodes})`);
  check(Object.keys(snapshot.nsEdges).length > 0, `the snapshot has the runtime's cross-heap edges (${JSON.stringify(snapshot.nsEdges)})`);

  // 2. The leak probe, through Runtime.evaluate.
  const counts = await inDevTools(devtools, ({ evaluate }) =>
    evaluate('(() => { const c = require("ns:runtime").getWrapperClassCounts(); return { classes: Object.keys(c).length, sample: Object.entries(c).slice(0, 3) }; })()'));
  console.log(`info - getWrapperClassCounts ${JSON.stringify(counts)}`);
  check(counts.value?.classes > 0, 'getWrapperClassCounts answers');
  const mode = await inDevTools(devtools, ({ evaluate }) =>
    evaluate('(() => { const r = require("ns:runtime"); try { return r.getConfig("wrapperLifetimeMode"); } catch (e) { return String(e); } })()'));
  console.log(`info - wrapperLifetimeMode ${JSON.stringify(mode)}`);
  const cycles = await inDevTools(devtools, ({ evaluate }) =>
    evaluate('(() => { const r = require("ns:runtime").findLeakCycles(); return { keys: Object.keys(r), cycles: r.cycles?.length, first: r.cycles?.[0] }; })()'));
  console.log(`info - findLeakCycles ${JSON.stringify(cycles)}`);
  check(Array.isArray(cycles.value?.keys), 'findLeakCycles answers');

  // 3. The Native Leaks panel.
  await inDevTools(devtools, ({ UI }) => UI.ViewManager.ViewManager.instance().showView('native-leaks'));
  await sleep(1500);
  const panel = devtools.locator('.panel.native-leaks');
  await panel.getByRole('button', { name: 'Set baseline' }).click();
  await sleep(1000);
  const holdFive = serial
    ? 'globalThis.__nsSmokeHeld = Array.from({ length: 5 }, () => new java.lang.StringBuilder("held")), 0'
    : 'globalThis.__nsSmokeHeld = Array.from({ length: 5 }, () => NSObject.new()), 0';
  await inDevTools(devtools, ({ evaluate }, expression) => evaluate(expression), holdFive);
  await panel.getByRole('button', { name: 'Refresh counts' }).click();
  await sleep(1000);
  const grew = await panel.locator('td.grew').count();
  const rows = await panel.locator('tr').count();
  const heldClass = serial ? 'java.lang.StringBuilder' : 'NSObject';
  const heldRow = (await panel.locator('tr', { hasText: heldClass }).first().textContent().catch(() => null)) ?? '';
  check(rows > 2 && grew > 0 && /\+5\b/.test(heldRow), `the panel lists classes and what grew since the baseline (${heldRow.trim()})`);
  await panel.getByRole('button', { name: 'Find leak cycles' }).click();
  await panel.locator('.nl-status', { hasText: /cycle/ }).first().waitFor({ timeout: 60000 });
  const cycleSummary = await panel.locator('.nl-status', { hasText: /cycle/ }).first().textContent();
  check(/\d+ cycles?/.test(cycleSummary), `the panel shows the leak report (${cycleSummary})`);
  await devtools.screenshot({ path: path.join(out, 'native-leaks.png') });
} finally {
  await app.close();
}
console.log(failures ? `${failures} check(s) failed` : 'all memory checks passed');
process.exit(failures ? 1 : 0);
