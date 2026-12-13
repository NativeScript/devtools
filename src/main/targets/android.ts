import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Target } from '../../shared/types.ts';
import { connectWebSocketChannel, type Channel } from '../proxy/channel.ts';
import { run } from '../exec.ts';
import { parseLogcatLine } from './logcat.ts';
import { spawnLogStream, type NativeLogStream } from './native-logs.ts';
import type { TargetProvider } from './provider.ts';

/**
 * Debuggable NativeScript Android apps serve CDP over a WebSocket on the abstract unix socket
 * `<appId>-inspectorServer` from launch onwards (android-runtime AndroidJsV8Inspector.java),
 * so no attach request is needed; `adb forward` makes it reachable.
 */
const SOCKET_SUFFIX = '-inspectorServer';
/** Kept under the rate limit, so that the replay doesn't crowd out the first live lines. */
const LOGCAT_REPLAY_LINES = 150;

interface AndroidDevice {
  serial: string;
  name: string;
}

export class AndroidProvider implements TargetProvider {
  readonly platform = 'android' as const;
  private adbPath: string | null | undefined;
  private forwards = new Map<string, { serial: string; port: number }>();

  async list(): Promise<Target[]> {
    const adb = this.adb();
    if (!adb) return [];
    const devices = await listDevices(adb).catch(() => []);
    const perDevice = await Promise.all(
      devices.map(async (device) => {
        const appIds = await inspectorSockets(adb, device.serial).catch(() => []);
        return appIds.map(
          (appId): Target => ({
            id: `android:${device.serial}:${appId}`,
            platform: this.platform,
            deviceId: device.serial,
            deviceName: device.name,
            appId,
            appName: appId,
            inspectorListening: true,
          }),
        );
      }),
    );
    return perDevice.flat();
  }

  async connect(target: Target): Promise<Channel> {
    const adb = this.adb();
    if (!adb) throw new Error('adb not found; set ANDROID_HOME');
    const socketName = `${target.appId}${SOCKET_SUFFIX}`;
    if (!(await inspectorSockets(adb, target.deviceId)).includes(target.appId)) {
      throw new Error(`${target.appId} is not running on ${target.deviceName}, or is not a debug build`);
    }
    const port = (await existingForward(adb, target.deviceId, socketName)) ?? (await this.forward(adb, target, socketName));
    return connectWebSocketChannel(`ws://127.0.0.1:${port}`);
  }

  /** Replays the process's latest lines, then follows it. */
  async logs(target: Target): Promise<NativeLogStream | null> {
    const adb = this.adb();
    if (!adb) return null;
    const { stdout } = await run(adb, ['-s', target.deviceId, 'shell', 'pidof', target.appId]).catch(() => ({ stdout: '' }));
    const pid = Number(stdout.trim().split(/\s+/)[0]);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return spawnLogStream(adb, ['-s', target.deviceId, 'logcat', `--pid=${pid}`, '-T', String(LOGCAT_REPLAY_LINES), '-v', 'epoch'], parseLogcatLine, target.id);
  }

  async dispose(): Promise<void> {
    const adb = this.adb();
    if (!adb) return;
    await Promise.all(
      [...this.forwards.values()].map(({ serial, port }) =>
        run(adb, ['-s', serial, 'forward', '--remove', `tcp:${port}`]).catch(() => undefined),
      ),
    );
    this.forwards.clear();
  }

  private async forward(adb: string, target: Target, socketName: string): Promise<number> {
    // `tcp:0` makes adb pick a free host port and print it.
    const { stdout } = await run(adb, ['-s', target.deviceId, 'forward', 'tcp:0', `localabstract:${socketName}`]);
    const port = Number(stdout.trim());
    if (!Number.isInteger(port) || port <= 0) throw new Error(`Unexpected adb forward output: ${stdout}`);
    this.forwards.set(target.id, { serial: target.deviceId, port });
    return port;
  }

  /** GUI-launched apps don't inherit the shell PATH, so look in the SDK locations first. */
  private adb(): string | null {
    if (this.adbPath !== undefined) return this.adbPath;
    const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
    const sdkRoots = [
      process.env.ANDROID_HOME,
      process.env.ANDROID_SDK_ROOT,
      process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Android', 'sdk') : undefined,
      process.platform === 'linux' ? path.join(os.homedir(), 'Android', 'Sdk') : undefined,
      process.platform === 'win32' && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : undefined,
    ];
    const fromSdk = sdkRoots
      .filter((root): root is string => Boolean(root))
      .map((root) => path.join(root, 'platform-tools', exe))
      .find((candidate) => existsSync(candidate));
    const fromPath = (process.env.PATH ?? '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, exe))
      .find((candidate) => existsSync(candidate));
    this.adbPath = fromSdk ?? fromPath ?? null;
    return this.adbPath;
  }
}

async function listDevices(adb: string): Promise<AndroidDevice[]> {
  const { stdout } = await run(adb, ['devices', '-l']);
  const devices: AndroidDevice[] = [];
  for (const line of stdout.split('\n').slice(1)) {
    const [serial, state, ...details] = line.trim().split(/\s+/);
    if (!serial || state !== 'device') continue;
    const model = details.find((detail) => detail.startsWith('model:'))?.slice('model:'.length);
    devices.push({ serial, name: model ? `${model.replaceAll('_', ' ')} (${serial})` : serial });
  }
  return devices;
}

async function inspectorSockets(adb: string, serial: string): Promise<string[]> {
  const { stdout } = await run(adb, ['-s', serial, 'shell', 'cat', '/proc/net/unix']);
  const appIds = new Set<string>();
  for (const match of stdout.matchAll(/@(\S+)-inspectorServer\s*$/gm)) appIds.add(match[1]);
  return [...appIds];
}

async function existingForward(adb: string, serial: string, socketName: string): Promise<number | undefined> {
  const { stdout } = await run(adb, ['forward', '--list']);
  for (const line of stdout.split('\n')) {
    const [lineSerial, local, remote] = line.trim().split(/\s+/);
    if (lineSerial === serial && remote === `localabstract:${socketName}` && local?.startsWith('tcp:')) {
      return Number(local.slice(4));
    }
  }
  return undefined;
}
