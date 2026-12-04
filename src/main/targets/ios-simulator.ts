import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Target } from '../../shared/types.ts';
import type { Channel } from '../proxy/channel.ts';
import { connectIosSocketChannel } from '../proxy/ios-socket.ts';
import { startSimulatorScreencast } from '../screencast/sim-capture.ts';
import type { ScreencastOptions, ScreencastStream } from '../screencast/source.ts';
import { delay, run } from '../exec.ts';
import { spawnLogStream, type NativeLogStream } from './native-logs.ts';
import { parseOsLogLine } from './os-log.ts';
import type { TargetProvider } from './provider.ts';

/** The runtime binds the first free port counting up from here (InspectorServer.mm). */
const INSPECTOR_BASE_PORT = 18183;
const INSPECTOR_PORT_SEARCH_RANGE = 256;

interface Simulator {
  udid: string;
  name: string;
  osVersion: string;
  /** The `simctl --set` device set; undefined for Xcode's default set. */
  deviceSet?: string;
}

interface RunningApp {
  simulator: Simulator;
  bundleId: string;
  pid: number;
}

export class IosSimulatorProvider implements TargetProvider {
  readonly platform = 'ios-simulator' as const;
  private bundleNames = new Map<string, string>();
  private readonly simCaptureBinary: string | null;
  private readonly deviceSets: string[];
  private simulators = new Map<string, Simulator>();

  /**
   * `simCaptureBinary`: the native/sim-capture helper, for host-side screencasts.
   * `deviceSets`: `simctl --set` device set paths searched besides Xcode's default set.
   */
  constructor(options: { simCaptureBinary?: string | null; deviceSets?: string[] } = {}) {
    this.simCaptureBinary = options.simCaptureBinary ?? null;
    this.deviceSets = [...new Set(options.deviceSets ?? [])];
  }

  startScreencast(target: Target, options: ScreencastOptions): ScreencastStream | null {
    // sim-capture finds simulators only in the default device set.
    if (this.simulators.get(target.deviceId)?.deviceSet !== undefined) return null;
    return this.simCaptureBinary ? startSimulatorScreencast(this.simCaptureBinary, target.deviceId, options) : null;
  }

  async list(): Promise<Target[]> {
    if (process.platform !== 'darwin') return [];
    const simulators = await this.bootedSimulators().catch(() => []);
    const apps = (await Promise.all(simulators.map((sim) => runningApps(sim).catch(() => [])))).flat();
    if (apps.length === 0) return [];

    const executables = await executablePaths(apps.map((app) => app.pid));
    const nativeScriptApps = apps.filter((app) => {
      const executable = executables.get(app.pid);
      return executable && isNativeScriptBundle(path.dirname(executable));
    });
    const ports = await inspectorPorts(nativeScriptApps.map((app) => app.pid));

    return Promise.all(
      nativeScriptApps.map(async (app) => ({
        id: targetId(app.simulator.udid, app.bundleId),
        platform: this.platform,
        deviceId: app.simulator.udid,
        deviceName: `${app.simulator.name} (iOS ${app.simulator.osVersion})`,
        appId: app.bundleId,
        appName: await this.bundleName(path.dirname(executables.get(app.pid)!), app.bundleId),
        inspectorListening: ports.has(app.pid),
      })),
    );
  }

  async connect(target: Target): Promise<Channel> {
    const simulator = (await this.bootedSimulators()).find((sim) => sim.udid === target.deviceId);
    if (!simulator) throw new Error(`Simulator ${target.deviceName} is not booted`);
    const app = (await runningApps(simulator)).find((candidate) => candidate.bundleId === target.appId);
    if (!app) throw new Error(`${target.appId} is not running on ${target.deviceName}`);

    let port = (await inspectorPorts([app.pid])).get(app.pid);
    if (port === undefined) {
      await run('xcrun', simctl(simulator, 'spawn', simulator.udid, 'notifyutil', '-p', `${app.bundleId}:NativeScript.Debug.AttachRequest`));
      for (let attempt = 0; attempt < 25 && port === undefined; attempt++) {
        await delay(200);
        port = (await inspectorPorts([app.pid])).get(app.pid);
      }
    }
    if (port === undefined) {
      throw new Error(`${target.appId} did not open an inspector socket; is it a debug build?`);
    }
    return connectIosSocketChannel('127.0.0.1', port);
  }

  async logs(target: Target): Promise<NativeLogStream | null> {
    const simulator = (await this.bootedSimulators()).find((sim) => sim.udid === target.deviceId);
    const app = simulator && (await runningApps(simulator)).find((candidate) => candidate.bundleId === target.appId);
    if (!app) return null;
    return spawnLogStream(
      'xcrun',
      simctl(app.simulator, 'spawn', target.deviceId, 'log', 'stream', '--style', 'ndjson', '--level', 'debug', '--process', String(app.pid)),
      parseOsLogLine,
      target.id,
    );
  }

  /** Udids are unique across device sets, so a simulator seen in two sets is listed once. */
  private async bootedSimulators(): Promise<Simulator[]> {
    const lists = await Promise.all([
      bootedSimulatorsIn(undefined),
      ...this.deviceSets.map((deviceSet) => bootedSimulatorsIn(deviceSet).catch(() => [])),
    ]);
    const simulators = new Map<string, Simulator>();
    for (const simulator of lists.flat()) if (!simulators.has(simulator.udid)) simulators.set(simulator.udid, simulator);
    this.simulators = simulators;
    return [...simulators.values()];
  }

  private async bundleName(appPath: string, fallback: string): Promise<string> {
    const cached = this.bundleNames.get(appPath);
    if (cached) return cached;
    let name = fallback;
    try {
      const { stdout } = await run('plutil', ['-convert', 'json', '-o', '-', path.join(appPath, 'Info.plist')]);
      const info = JSON.parse(stdout) as Record<string, unknown>;
      const candidate = info.CFBundleDisplayName ?? info.CFBundleName;
      if (typeof candidate === 'string' && candidate) name = candidate;
    } catch {
      // Keep the bundle id as the name.
    }
    this.bundleNames.set(appPath, name);
    return name;
  }
}

function targetId(udid: string, bundleId: string): string {
  return `ios-simulator:${udid}:${bundleId}`;
}

function isNativeScriptBundle(appPath: string): boolean {
  return existsSync(path.join(appPath, 'Frameworks', 'NativeScript.framework'));
}

function simctl(simulator: { deviceSet?: string }, ...args: string[]): string[] {
  return simulator.deviceSet === undefined ? ['simctl', ...args] : ['simctl', '--set', simulator.deviceSet, ...args];
}

async function bootedSimulatorsIn(deviceSet: string | undefined): Promise<Simulator[]> {
  const { stdout } = await run('xcrun', simctl({ deviceSet }, 'list', 'devices', 'booted', '-j'));
  const parsed = JSON.parse(stdout) as { devices: Record<string, { udid: string; name: string; state: string }[]> };
  const simulators: Simulator[] = [];
  for (const [runtime, devices] of Object.entries(parsed.devices)) {
    const osVersion = runtime.match(/iOS-([\d-]+)$/)?.[1]?.replaceAll('-', '.');
    if (!osVersion) continue;
    for (const device of devices) {
      if (device.state === 'Booted') simulators.push({ udid: device.udid, name: device.name, osVersion, deviceSet });
    }
  }
  return simulators;
}

async function runningApps(simulator: Simulator): Promise<RunningApp[]> {
  const { stdout } = await run('xcrun', simctl(simulator, 'spawn', simulator.udid, 'launchctl', 'list'));
  const apps: RunningApp[] = [];
  for (const line of stdout.split('\n')) {
    const [pidField, , label] = line.split('\t');
    const bundleId = label?.match(/^UIKitApplication:([^[]+)\[/)?.[1];
    const pid = Number(pidField);
    if (bundleId && Number.isInteger(pid) && pid > 0) apps.push({ simulator, bundleId, pid });
  }
  return apps;
}

/** Simulator apps are host processes, so host `ps` resolves their executables. */
async function executablePaths(pids: number[]): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  if (pids.length === 0) return result;
  const { stdout } = await run('ps', ['-o', 'pid=,comm=', '-p', pids.join(',')]).catch((error) => ({
    stdout: (error as { stdout?: string }).stdout ?? '',
  }));
  for (const line of stdout.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (match) result.set(Number(match[1]), match[2]);
  }
  return result;
}

/**
 * Finds each process's inspector port from its listening sockets. Connecting to probe would
 * kick off any DevTools session already attached, because the runtime keeps only the newest client.
 */
async function inspectorPorts(pids: number[]): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  if (pids.length === 0) return result;
  // lsof exits 1 when nothing matches.
  const { stdout } = await run('lsof', ['-nP', '-a', '-p', pids.join(','), '-iTCP', '-sTCP:LISTEN', '-Fpn']).catch(
    (error) => ({ stdout: (error as { stdout?: string }).stdout ?? '' }),
  );
  let pid = 0;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1));
    } else if (line.startsWith('n')) {
      const port = Number(line.slice(line.lastIndexOf(':') + 1));
      const isInspectorRange = port >= INSPECTOR_BASE_PORT && port < INSPECTOR_BASE_PORT + INSPECTOR_PORT_SEARCH_RANGE;
      if (isInspectorRange && port < (result.get(pid) ?? Infinity)) result.set(pid, port);
    }
  }
  return result;
}
