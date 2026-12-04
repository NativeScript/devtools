export type Platform = 'ios-simulator' | 'android' | 'manual';

export interface Target {
  /** Stable across app restarts, so a DevTools window can reconnect to the same target. */
  id: string;
  platform: Platform;
  deviceId: string;
  deviceName: string;
  appId: string;
  appName: string;
  /** False when the app is running but its inspector server has not been started yet. */
  inspectorListening: boolean;
  /** Who connections are routed through, when an external process registered an endpoint for the app. */
  via?: string;
}

export type ManualConnectionKind = 'websocket' | 'ios-socket';

export interface ManualConnectionRequest {
  input: string;
  kind: ManualConnectionKind;
}

export interface OpenResult {
  /** Set when the shell could not open a DevTools window itself, for the launcher to open instead. */
  fallbackUrl?: string;
}

export interface ShellApi {
  listTargets(): Promise<Target[]>;
  onTargetsChanged(listener: (targets: Target[]) => void): () => void;
  openTarget(targetId: string): Promise<OpenResult | void>;
  connectManual(request: ManualConnectionRequest): Promise<OpenResult | void>;
  proxyInfo(): Promise<{ port: number }>;
}
