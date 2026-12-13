import type { Target } from '../../shared/types.ts';
import type { Channel } from '../proxy/channel.ts';
import type { ScreencastOptions, ScreencastStream } from '../screencast/source.ts';
import { nativeLogsEnabled, type NativeLogStream } from './native-logs.ts';
import type { TargetProvider } from './provider.ts';

export class TargetRegistry {
  private targets = new Map<string, Target>();
  private listeners: ((targets: Target[]) => void)[] = [];
  private inFlight: Promise<Target[]> | null = null;
  private lastSnapshot = '';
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

  async connect(id: string): Promise<{ target: Target; channel: Channel }> {
    const target = await this.get(id);
    if (!target) throw new Error(`Target ${id} is not running`);
    const provider = this.providers.find((candidate) => candidate.platform === target.platform);
    if (!provider) throw new Error(`No provider for ${target.platform}`);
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

  async dispose(): Promise<void> {
    await Promise.all(this.providers.map((provider) => provider.dispose?.()));
  }

  private async collect(): Promise<Target[]> {
    const lists = await Promise.all(this.providers.map((provider) => provider.list().catch(() => [])));
    const targets = lists.flat();
    this.targets = new Map(targets.map((target) => [target.id, target]));
    const snapshot = JSON.stringify(targets);
    if (snapshot !== this.lastSnapshot) {
      this.lastSnapshot = snapshot;
      for (const listener of this.listeners) listener(targets);
    }
    return targets;
  }
}
