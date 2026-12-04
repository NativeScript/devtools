import type { ManualConnectionRequest, OpenResult, Target } from '../shared/types.ts';
import { simCaptureBinary } from './screencast/sim-capture.ts';
import { AndroidProvider } from './targets/android.ts';
import { IosSimulatorProvider } from './targets/ios-simulator.ts';
import { ManualProvider, resolveManualEndpoint } from './targets/manual.ts';
import { TargetRegistry } from './targets/registry.ts';

/** What the launcher UI can ask of the shell, whether over Electron IPC or HTTP. */
export interface LauncherActions {
  listTargets(): Promise<Target[]>;
  openTarget(targetId: string): Promise<OpenResult | void>;
  connectManual(request: ManualConnectionRequest): Promise<OpenResult | void>;
}

export type OpenDevtools = (target: Target) => OpenResult | void | Promise<OpenResult | void>;

/**
 * The target providers and the actions on them, shared by the Electron app and the CLI.
 * `simDeviceSets`: extra `simctl --set` device sets to search for simulators.
 */
export function createShell(
  appRoot: string,
  open: OpenDevtools,
  options: { simDeviceSets?: string[] } = {},
): { registry: TargetRegistry; actions: LauncherActions } {
  const manual = new ManualProvider();
  const registry = new TargetRegistry([
    new IosSimulatorProvider({ simCaptureBinary: simCaptureBinary(appRoot), deviceSets: options.simDeviceSets }),
    new AndroidProvider(),
    manual,
  ]);
  const actions: LauncherActions = {
    listTargets: () => registry.refresh(),
    openTarget: async (targetId) => {
      const target = await registry.get(targetId);
      if (!target) throw new Error('That app is no longer running');
      return open(target);
    },
    connectManual: async (request) => {
      const target = manual.add(await resolveManualEndpoint(request));
      await registry.refresh();
      return open(target);
    },
  };
  return { registry, actions };
}
