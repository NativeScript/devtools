import type { Target } from '../../shared/types.ts';
import type { Channel } from '../proxy/channel.ts';
import { connectEndpoint, describeEndpoint, type Endpoint } from '../proxy/endpoint.ts';
import type { ScreencastOptions, ScreencastStream } from '../screencast/source.ts';
import { nativeLogsEnabled, type NativeLogStream } from './native-logs.ts';
import type { TargetProvider } from './provider.ts';

/**
 * An endpoint an external process registered for an app, such as a session hub that holds the
 * app's one inspector connection and serves CDP on its behalf.
 */
export interface EndpointOverride {
  deviceId: string;
  appId: string;
  endpoint: Endpoint;
  owner?: string;
}

export class TargetRegistry {
  private targets = new Map<string, Target>();
  private listeners: ((targets: Target[]) => void)[] = [];
  private inFlight: Promise<Target[]> | null = null;
  private lastSnapshot = '';
  private overrides = new Map<string, EndpointOverride>();
  private readonly providers: TargetProvider[];

  constructor(providers: TargetProvider[]) {
    this.providers = providers;
  }

  current(): Target[] {
    return [...this.targets.values()];
  }

  onChange(listener: (targets: Target[]) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((candidate) => candidate !== listener);
    };
  }

  refresh(): Promise<Target[]> {
    this.inFlight ??= this.collect().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /** Looks the id up in a fresh listing if needed, so a reconnecting DevTools window finds a restarted app. */
  async get(id: string): Promise<Target | undefined> {
    return this.targets.get(id) ?? (await this.refresh()).find((target) => target.id === id);
  }

  /**
   * Dials the app's registered endpoint when there is one. When nothing listens there, the provider
   * dials the app directly. That can't tell an owner that exited without unregistering from one that
   * still holds the app with its listener down: the direct connection takes the app from either.
   */
  async connect(id: string): Promise<{ target: Target; channel: Channel }> {
    const target = await this.get(id);
    if (!target) throw new Error(`Target ${id} is not running`);
    const provider = this.providers.find((candidate) => candidate.platform === target.platform);
    if (!provider) throw new Error(`No provider for ${target.platform}`);
    const override = this.overrides.get(overrideKey(target.deviceId, target.appId));
    if (override) {
      try {
        return { target, channel: await connectEndpoint(override.endpoint) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error;
        console.log(`[registry] ${id}: nothing listens on ${describeEndpoint(override.endpoint)}; connecting directly`);
      }
    }
    return { target, channel: await provider.connect(target) };
  }

  async startScreencast(id: string, options: ScreencastOptions): Promise<ScreencastStream | null> {
    const target = await this.get(id);
    if (!target) return null;
    const provider = this.providers.find((candidate) => candidate.platform === target.platform);
    return provider?.startScreencast?.(target, options) ?? null;
  }

  async logs(id: string): Promise<NativeLogStream | null> {
    if (!nativeLogsEnabled()) return null;
    const target = await this.get(id);
    if (!target) return null;
    const provider = this.providers.find((candidate) => candidate.platform === target.platform);
    return (await provider?.logs?.(target)) ?? null;
  }

  /** Replaces any endpoint registered for the same device and app. Open sessions keep their connection. */
  setEndpoint(override: EndpointOverride): void {
    this.overrides.set(overrideKey(override.deviceId, override.appId), override);
    void this.refresh();
  }

  removeEndpoint(deviceId: string, appId: string): boolean {
    const removed = this.overrides.delete(overrideKey(deviceId, appId));
    if (removed) void this.refresh();
    return removed;
  }

  endpoints(): EndpointOverride[] {
    return [...this.overrides.values()];
  }

  async dispose(): Promise<void> {
    await Promise.all(this.providers.map((provider) => provider.dispose?.()));
  }

  private async collect(): Promise<Target[]> {
    const lists = await Promise.all(this.providers.map((provider) => provider.list().catch(() => [])));
    const targets = lists.flat().map((target) => {
      const override = this.overrides.get(overrideKey(target.deviceId, target.appId));
      return override ? { ...target, via: override.owner ?? describeEndpoint(override.endpoint) } : target;
    });
    this.targets = new Map(targets.map((target) => [target.id, target]));
    const snapshot = JSON.stringify(targets);
    if (snapshot !== this.lastSnapshot) {
      this.lastSnapshot = snapshot;
      for (const listener of this.listeners) listener(targets);
    }
    return targets;
  }
}

function overrideKey(deviceId: string, appId: string): string {
  return `${deviceId}\n${appId}`;
}
