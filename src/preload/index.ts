import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { ManualConnectionRequest, ShellApi, Target } from '../shared/types.ts';

const api: ShellApi = {
  listTargets: () => ipcRenderer.invoke('targets:list'),
  onTargetsChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, targets: Target[]) => listener(targets);
    ipcRenderer.on('targets:changed', handler);
    return () => ipcRenderer.removeListener('targets:changed', handler);
  },
  openTarget: (targetId: string) => ipcRenderer.invoke('targets:open', targetId),
  connectManual: (request: ManualConnectionRequest) => ipcRenderer.invoke('manual:connect', request),
  proxyInfo: () => ipcRenderer.invoke('proxy:info'),
};

contextBridge.exposeInMainWorld('nsDevtools', api);
