import type { Platform, Target } from '../../shared/types.ts';
import type { Channel } from '../proxy/channel.ts';
import type { ScreencastOptions, ScreencastStream } from '../screencast/source.ts';
import type { NativeLogStream } from './native-logs.ts';

export interface TargetProvider {
  readonly platform: Platform;
  /** Must be passive: listing may never connect to an inspector, since apps accept only one client. */
  list(): Promise<Target[]>;
  /** Resolves the target afresh (the app may have restarted since it was listed) and opens a CDP channel. */
  connect(target: Target): Promise<Channel>;
  /** A host-side capture of the target's screen, or null to leave screencasting to the app. */
  startScreencast?(target: Target, options: ScreencastOptions): ScreencastStream | null;
  /** Streams the native log of the target's current process, or null when there is none to read. */
  logs?(target: Target): Promise<NativeLogStream | null>;
  dispose?(): Promise<void>;
}
