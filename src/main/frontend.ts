import { existsSync } from 'node:fs';
import path from 'node:path';

/** Entrypoint of the NativeScript frontend build (`front_end/entrypoints/ns_app` in the fork). */
const NS_ENTRYPOINT = 'ns_app.html';

/**
 * Finds the NativeScript DevTools frontend build: `NS_DEVTOOLS_FRONTEND_PATH` when set (e.g. a
 * fork checkout's `out/Default/gen/front_end`), else the copy vendored into this repo.
 * Returns null when neither exists, in which case windows fall back to Electron's bundled frontend.
 */
export function resolveFrontendDist(appRoot: string): string | null {
  const candidates = [process.env.NS_DEVTOOLS_FRONTEND_PATH, path.join(appRoot, 'vendor', 'devtools-frontend')];
  return candidates.find((dir): dir is string => Boolean(dir) && existsSync(path.join(dir!, NS_ENTRYPOINT))) ?? null;
}

/**
 * Finds the Angular DevTools UI build hosted by the frontend's Angular panel:
 * `NS_DEVTOOLS_ANGULAR_UI_PATH` when set, else the copy vendored into this repo.
 */
export function resolveAngularDevtoolsDist(appRoot: string): string | null {
  const candidates = [process.env.NS_DEVTOOLS_ANGULAR_UI_PATH, path.join(appRoot, 'vendor', 'angular-devtools')];
  return candidates.find((dir): dir is string => Boolean(dir) && existsSync(path.join(dir!, 'index.html'))) ?? null;
}

/**
 * Builds the DevTools frontend URL for a proxy tab endpoint (see TabSession). Every window gets
 * its URL from here.
 */
export function devtoolsFrontendUrl(tabWebSocketUrl: string, frontendBaseUrl: string | null): string {
  const url = new URL(tabWebSocketUrl);
  const params = new URLSearchParams();
  params.set(url.protocol === 'wss:' ? 'wss' : 'ws', `${url.host}${url.pathname}${url.search}`);
  params.set('targetType', 'tab');
  return frontendBaseUrl
    ? `${frontendBaseUrl}/${NS_ENTRYPOINT}?${params}`
    : `devtools://devtools/bundled/devtools_app.html?${params}`;
}
