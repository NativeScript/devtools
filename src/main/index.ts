import path from 'node:path';
import { app, BrowserWindow, ipcMain, shell } from 'electron';
import type { ManualConnectionRequest } from '../shared/types.ts';
import { DevtoolsWindows } from './devtools-windows.ts';
import { delay } from './exec.ts';
import { resolveAngularDevtoolsDist, resolveFrontendDist } from './frontend.ts';
import { startProxyServer, type ProxyServer } from './proxy/server.ts';
import { AndroidProvider } from './targets/android.ts';
import { IosSimulatorProvider } from './targets/ios-simulator.ts';
import { ManualProvider, resolveManualEndpoint } from './targets/manual.ts';
import { TargetRegistry } from './targets/registry.ts';
import { simCaptureBinary } from './screencast/sim-capture.ts';

const POLL_INTERVAL_MS = 2000;
const DEFAULT_PROXY_PORT = 9339;
const QUIT_CLEANUP_TIMEOUT_MS = 2000;

// Electron's default handler shows a modal error box, which also blocks quitting; log instead.
process.on('uncaughtException', (error) => {
  console.error('[main] uncaught exception:', error);
});

// The single-instance lock and all window storage live in userData, so a separate one lets a second
// shell (e.g. a test run) start next to one in use.
if (process.env.NS_DEVTOOLS_USER_DATA_DIR) {
  app.setPath('userData', path.resolve(process.env.NS_DEVTOOLS_USER_DATA_DIR));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void main();
}

async function main(): Promise<void> {
  const manual = new ManualProvider();
  const registry = new TargetRegistry([
    new IosSimulatorProvider({
      simCaptureBinary: simCaptureBinary(app.getAppPath()),
      deviceSets: (process.env.NS_DEVTOOLS_SIM_DEVICE_SETS ?? '')
        .split(path.delimiter)
        .filter(Boolean)
        .map((deviceSet) => path.resolve(deviceSet)),
    }),
    new AndroidProvider(),
    manual,
  ]);
  let launcher: BrowserWindow | null = null;
  let proxy: ProxyServer | null = null;
  let devtools: DevtoolsWindows | null = null;

  const showLauncher = () => {
    if (launcher && !launcher.isDestroyed()) {
      if (launcher.isMinimized()) launcher.restore();
      launcher.focus();
      return;
    }
    launcher = createLauncherWindow();
    launcher.on('closed', () => {
      launcher = null;
    });
  };

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  let cleanedUp = false;
  app.on('before-quit', (event) => {
    if (cleanedUp) return;
    event.preventDefault();
    const cleanup = Promise.allSettled([registry.dispose(), proxy?.close()]);
    void Promise.race([cleanup, delay(QUIT_CLEANUP_TIMEOUT_MS)]).then(() => {
      cleanedUp = true;
      app.quit();
    });
  });

  await app.whenReady();

  const frontendDist = resolveFrontendDist(app.getAppPath());
  proxy = await startProxyServer(registry, {
    preferredPort: Number(process.env.NS_DEVTOOLS_PORT) || DEFAULT_PROXY_PORT,
    logTraffic: process.env.NS_DEVTOOLS_LOG_CDP === '1',
    frontendDist,
    angularDevtoolsDist: resolveAngularDevtoolsDist(app.getAppPath()),
  });
  console.log(`[proxy] listening on http://127.0.0.1:${proxy.port}/json/list`);
  console.log(`[proxy] frontend: ${frontendDist ?? "Electron's bundled DevTools"}`);
  devtools = new DevtoolsWindows(proxy.frontendUrl);

  ipcMain.handle('targets:list', () => registry.refresh());
  ipcMain.handle('proxy:info', () => ({ port: proxy!.port }));
  ipcMain.handle('targets:open', async (_event, targetId: string) => {
    const target = await registry.get(targetId);
    if (!target) throw new Error('That app is no longer running');
    devtools!.open(target);
  });
  ipcMain.handle('manual:connect', async (_event, request: ManualConnectionRequest) => {
    const target = manual.add(await resolveManualEndpoint(request));
    await registry.refresh();
    devtools!.open(target);
  });
  registry.onChange((targets) => {
    if (launcher && !launcher.isDestroyed()) launcher.webContents.send('targets:changed', targets);
  });

  setInterval(() => {
    if (launcher && !launcher.isDestroyed() && !launcher.isMinimized()) void registry.refresh();
  }, POLL_INTERVAL_MS);

  app.on('second-instance', showLauncher);
  app.on('activate', showLauncher);
  showLauncher();
}

function createLauncherWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 760,
    height: 620,
    minWidth: 520,
    minHeight: 400,
    title: 'NativeScript DevTools',
    webPreferences: {
      preload: path.join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void window.loadFile(path.join(import.meta.dirname, '../renderer/index.html'));
  }
  return window;
}
