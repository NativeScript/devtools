import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import type { Target } from '../src/shared/types.ts';
import { IosSimulatorProvider } from '../src/main/targets/ios-simulator.ts';

const skip = process.platform !== 'darwin';

const DEFAULT_UDID = '11111111-1111-1111-1111-111111111111';
const EXTRA_UDID = '22222222-2222-2222-2222-222222222222';
const DEFAULT_PID = 4242;
const EXTRA_PID = 4343;

const root = mkdtempSync(path.join(tmpdir(), 'ns-devtools-ios-sim-'));
const bin = path.join(root, 'bin');
const extraSet = path.join(root, 'Extra Set');
const defaultSetAlias = path.join(root, 'Devices');
const callLog = path.join(root, 'xcrun.log');
const portFile = path.join(root, 'inspector-port');
const executable = path.join(root, 'Fake.app', 'Fake');
mkdirSync(path.join(root, 'Fake.app', 'Frameworks', 'NativeScript.framework'), { recursive: true });
mkdirSync(bin);

function deviceList(udid: string, name: string): string {
  return JSON.stringify({
    devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [{ udid, name, state: 'Booted' }] },
  });
}
writeFileSync(path.join(root, 'default.json'), deviceList(DEFAULT_UDID, 'iPhone Default'));
writeFileSync(path.join(root, 'extra.json'), deviceList(EXTRA_UDID, 'iPhone Extra'));

function fake(name: string, script: string): void {
  writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}`);
  chmodSync(path.join(bin, name), 0o755);
}

// Like simctl, each simulator is only reachable through the device set it lives in.
fake(
  'xcrun',
  `printf '%s\\n' "$*" >> '${callLog}'
shift
set_path=
if [ "$1" = --set ]; then set_path="$2"; shift 2; fi
case "$1" in
  list)
    if [ -z "$set_path" ] || [ "$set_path" = '${defaultSetAlias}' ]; then cat '${root}/default.json'
    elif [ "$set_path" = '${extraSet}' ]; then cat '${root}/extra.json'
    else echo '{"devices":{}}'; fi ;;
  spawn)
    if [ -z "$set_path" ] && [ "$2" = ${DEFAULT_UDID} ]; then pid=${DEFAULT_PID}; bundle=org.example.default
    elif [ "$set_path" = '${extraSet}' ] && [ "$2" = ${EXTRA_UDID} ]; then pid=${EXTRA_PID}; bundle=org.example.extra
    else echo 'Invalid device' >&2; exit 148; fi
    case "$3" in
      launchctl) printf '%s\\t0\\tUIKitApplication:%s[1a2b][rb-legacy]\\n' "$pid" "$bundle" ;;
      notifyutil) cp '${portFile}.pending' '${portFile}' ;;
    esac ;;
esac
`,
);
fake(
  'ps',
  `for pid in $(printf '%s' "$4" | tr ',' ' '); do printf '%s %s\\n' "$pid" '${executable}'; done
`,
);
fake(
  'lsof',
  `[ -f '${portFile}' ] || exit 1
printf 'p%s\\nn127.0.0.1:%s\\n' ${EXTRA_PID} "$(cat '${portFile}')"
`,
);
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;

after(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  rmSync(callLog, { force: true });
  rmSync(portFile, { force: true });
  rmSync(`${portFile}.pending`, { force: true });
});

function calls(): string[] {
  return existsSync(callLog) ? readFileSync(callLog, 'utf8').trim().split('\n') : [];
}

/** A listener on a free port in the inspector range, standing in for the app's inspector server. */
async function inspectorServer(): Promise<{ server: net.Server; port: number; connected: Promise<void> }> {
  let onConnection!: () => void;
  const connected = new Promise<void>((resolve) => (onConnection = resolve));
  const server = net.createServer((socket) => {
    socket.destroy();
    onConnection();
  });
  for (let port = 18183 + 128; port < 18183 + 256; port++) {
    const listening = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (listening) return { server, port, connected };
  }
  throw new Error('No free port in the inspector range');
}

async function extraTarget(provider: IosSimulatorProvider): Promise<Target> {
  const target = (await provider.list()).find((candidate) => candidate.deviceId === EXTRA_UDID);
  assert.ok(target);
  return target;
}

test('without device sets, lists the default set with plain simctl calls', { skip }, async () => {
  const targets = await new IosSimulatorProvider().list();
  assert.deepEqual(
    targets.map((target) => [target.id, target.deviceName, target.inspectorListening]),
    [[`ios-simulator:${DEFAULT_UDID}:org.example.default`, 'iPhone Default (iOS 26.0)', false]],
  );
  assert.deepEqual(calls(), ['simctl list devices booted -j', `simctl spawn ${DEFAULT_UDID} launchctl list`]);
});

test('lists apps in an extra device set through simctl --set', { skip }, async () => {
  const provider = new IosSimulatorProvider({ deviceSets: [extraSet, path.join(root, 'missing set')] });
  const targets = await provider.list();
  assert.deepEqual(targets.map((target) => target.id).sort(), [
    `ios-simulator:${DEFAULT_UDID}:org.example.default`,
    `ios-simulator:${EXTRA_UDID}:org.example.extra`,
  ]);
  assert.ok(calls().includes(`simctl --set ${extraSet} spawn ${EXTRA_UDID} launchctl list`));
  assert.ok(calls().includes(`simctl spawn ${DEFAULT_UDID} launchctl list`));
});

test('searches a repeated device set once', { skip }, async () => {
  const provider = new IosSimulatorProvider({ deviceSets: [extraSet, extraSet] });
  assert.equal((await provider.list()).length, 2);
  assert.equal(calls().filter((call) => call.startsWith(`simctl --set ${extraSet} list`)).length, 1);
});

test('lists a simulator once when a device set names the default one', { skip }, async () => {
  const targets = await new IosSimulatorProvider({ deviceSets: [defaultSetAlias] }).list();
  assert.deepEqual(targets.map((target) => target.deviceId), [DEFAULT_UDID]);
  assert.ok(!calls().some((call) => call.includes(`--set ${defaultSetAlias} spawn`)));
});

test('connect asks an app in an extra set to open its inspector through that set', { skip }, async () => {
  const provider = new IosSimulatorProvider({ deviceSets: [extraSet] });
  const target = await extraTarget(provider);
  const { server, port, connected } = await inspectorServer();
  try {
    writeFileSync(`${portFile}.pending`, String(port));
    const channel = await provider.connect(target);
    await connected;
    channel.close();
    assert.ok(
      calls().includes(
        `simctl --set ${extraSet} spawn ${EXTRA_UDID} notifyutil -p org.example.extra:NativeScript.Debug.AttachRequest`,
      ),
    );
  } finally {
    server.close();
  }
});

test('connect goes straight to a listening inspector in an extra set', { skip }, async () => {
  const provider = new IosSimulatorProvider({ deviceSets: [extraSet] });
  const { server, port, connected } = await inspectorServer();
  try {
    writeFileSync(portFile, String(port));
    const target = await extraTarget(provider);
    assert.equal(target.inspectorListening, true);
    const channel = await provider.connect(target);
    await connected;
    channel.close();
    assert.ok(!calls().some((call) => call.includes('notifyutil')));
  } finally {
    server.close();
  }
});

test('has no host screencast for a simulator in an extra set', { skip }, async () => {
  const provider = new IosSimulatorProvider({ simCaptureBinary: '/usr/bin/true', deviceSets: [extraSet] });
  const targets = await provider.list();
  const options = {};
  assert.equal(provider.startScreencast(targets.find((target) => target.deviceId === EXTRA_UDID)!, options), null);
  const stream = provider.startScreencast(targets.find((target) => target.deviceId === DEFAULT_UDID)!, options);
  assert.ok(stream);
  stream.stop();
});
