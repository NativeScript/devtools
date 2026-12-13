import type { ExtraTargetProvider } from '../proxy/extra-target.ts';
import { javaTargets } from './java-target.ts';
import { lldbTargets } from './lldb-target.ts';

/** Native debugger targets for an app: its JVM on Android, LLDB on the iOS simulator. */
export const nativeTargets: ExtraTargetProvider = (targetId, send) => {
  if (targetId.startsWith('android:')) return javaTargets(targetId, send);
  if (targetId.startsWith('ios-simulator:')) return lldbTargets(targetId, send);
  return Promise.resolve([]);
};
