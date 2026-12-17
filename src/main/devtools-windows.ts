import { BrowserWindow, shell } from 'electron';
import type { Target } from '../shared/types.ts';

/** One DevTools window per target; opening a target again focuses its window. */
export class DevtoolsWindows {
  private windows = new Map<string, BrowserWindow>();
  private readonly frontendUrl: (targetId: string) => string;

  constructor(frontendUrl: (targetId: string) => string) {
    this.frontendUrl = frontendUrl;
  }

  open(target: Target): BrowserWindow {
    const existing = this.windows.get(target.id);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.focus();
      return existing;
    }

    const title = `${target.appName} — ${target.deviceName}`;
    const window = new BrowserWindow({
      width: 1280,
      height: 820,
      title,
      backgroundColor: '#202124',
      // On macOS a fully covered window is otherwise hidden to the page: the screencast stops
      // painting and timers are throttled until it is uncovered.
      webPreferences: { contextIsolation: true, sandbox: true, partition: 'persist:devtools', backgroundThrottling: false },
    });
    window.on('page-title-updated', (event) => event.preventDefault());
    window.webContents.on('will-navigate', (event, url) => {
      if (url !== window.webContents.getURL()) event.preventDefault();
    });
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    window.on('closed', () => this.windows.delete(target.id));
    this.windows.set(target.id, window);
    void window.loadURL(this.frontendUrl(target.id));
    return window;
  }
}
