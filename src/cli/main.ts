import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { OpenResult, Target } from '../shared/types.ts';
import { delay } from '../main/exec.ts';
import { resolveFrontendDist } from '../main/frontend.ts';
import { startProxyServer, type ProxyServer } from '../main/proxy/server.ts';
import { createShell } from '../main/shell.ts';
import { AppWindowLauncher, browserProfileDir, findChromium } from './browser.ts';
import { findElectron, inCaretRange, runElectronApp } from './electron.ts';

const DEFAULT_PORT = 9339;
const POLL_INTERVAL_MS = 2000;
const SHUTDOWN_TIMEOUT_MS = 2000;
const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..', '..');

const USAGE = `Usage: nativescript-devtools [options]

Lists running NativeScript apps and opens Chrome DevTools for them in your default
browser when it is Chromium-based, else an installed Chrome, Chromium, Edge, Brave or
Vivaldi (app mode, separate profile).

Options:
  --port <n>          Proxy and launcher port (default ${DEFAULT_PORT}; a free one if busy)
  --no-open           Don't open the launcher window
  --inspect <target>  Open DevTools for a target once it is listed: a target id from
                      /json/list, or an app id such as org.nativescript.myapp
  --browser <path>    Chromium-based browser executable to use
  --no-native-logs    Leave the app's native log (logcat, os_log) out of the Console,
                      whatever the Console's "Show native logs" setting says
  --electron          Run the Electron app instead, with an Electron you installed
                      (only --port and --no-native-logs apply)
  -h, --help          Show this help

Environment: NS_DEVTOOLS_FRONTEND_PATH, NS_DEVTOOLS_SIM_CAPTURE,
NS_DEVTOOLS_LOG_CDP=1, NS_DEVTOOLS_BROWSER, NS_DEVTOOLS_NATIVE_LOGS=0,
NS_DEVTOOLS_NATIVE_LOG_LEVEL=debug|info|default
(see https://github.com/NativeScript/devtools/blob/main/docs/development.md).`;

export async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string' },
      open: { type: 'boolean', default: true },
      'no-open': { type: 'boolean' },
      inspect: { type: 'string' },
      browser: { type: 'string' },
      'no-native-logs': { type: 'boolean' },
      electron: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const preferredPort = Number(values.port ?? process.env.NS_DEVTOOLS_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(preferredPort) || preferredPort < 0 || preferredPort > 65535) {
    throw new Error(`Invalid --port ${values.port}`);
  }
  if (values.electron) {
    for (const option of ['no-open', 'inspect', 'browser'] as const) {
      if (values[option] !== undefined) throw new Error(`--${option} isn't supported with --electron`);
    }
    process.exit(
      await runElectron({
        ...(values.port === undefined ? {} : { NS_DEVTOOLS_PORT: String(preferredPort) }),
        ...(values['no-native-logs'] ? { NS_DEVTOOLS_NATIVE_LOGS: '0' } : {}),
      }),
    );
  }
  // nativeLogsEnabled() reads it each time a native log stream would start.
  if (values['no-native-logs']) process.env.NS_DEVTOOLS_NATIVE_LOGS = '0';
  const openLauncher = values.open && !values['no-open'];

  const browserPath = findChromium(values.browser ?? process.env.NS_DEVTOOLS_BROWSER);
  const browser = browserPath ? new AppWindowLauncher(browserPath, browserProfileDir()) : null;
  const frontendDist = resolveFrontendDist(PACKAGE_ROOT);
  const launcherRoot = path.join(PACKAGE_ROOT, 'out', 'renderer');
  let proxy: ProxyServer | null = null;

  const open = (target: Target): OpenResult => {
    if (!frontendDist) {
      throw new Error(
        `No DevTools frontend build found (see docs/development.md, NS_DEVTOOLS_FRONTEND_PATH). ` +
          `chrome://inspect can still debug the app: add 127.0.0.1:${proxy!.port} under Configure.`,
      );
    }
    // Browser windows can't be found and focused again, and a second frontend on the same app
    // would contend for its single inspector connection.
    if (proxy!.hasTabClient(target.id)) throw new Error(`DevTools is already open for ${target.appName}`);
    const url = proxy!.frontendUrl(target.id);
    if (!browser) {
      console.log(`[devtools] ${target.appName} (${target.deviceName}): open ${url} in a Chromium-based browser`);
      return { fallbackUrl: url };
    }
    browser.open(url);
    return {};
  };
  const { registry, actions } = createShell(PACKAGE_ROOT, open);

  proxy = await startProxyServer(registry, {
    preferredPort,
    logTraffic: process.env.NS_DEVTOOLS_LOG_CDP === '1',
    frontendDist,
    launcher: { root: existsSync(path.join(launcherRoot, 'index.html')) ? launcherRoot : null, actions },
  });
  const launcherUrl = `http://127.0.0.1:${proxy.port}/launcher/`;
  console.log(`[proxy] listening on http://127.0.0.1:${proxy.port}/json/list`);
  console.log(`[launcher] ${launcherUrl}`);
  if (!existsSync(path.join(launcherRoot, 'index.html'))) {
    console.warn('[launcher] not built; run `npm run build` (the proxy and /json/list still work)');
  }
  if (!frontendDist) console.warn('[devtools] no DevTools frontend build found; see docs/development.md "Frontend builds"');
  console.log(browser ? `[browser] ${browser.executable}` : '[browser] no Chromium-based browser found; open the URLs above yourself');

  let stopping = false;
  const shutdown = () => {
    if (stopping) process.exit(1);
    stopping = true;
    browser?.close();
    const cleanup = Promise.allSettled([registry.dispose(), proxy!.close()]);
    void Promise.race([cleanup, delay(SHUTDOWN_TIMEOUT_MS)]).then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (openLauncher) {
    if (browser) browser.open(launcherUrl, { width: 760, height: 620 });
    else console.log(`Open ${launcherUrl} in your browser.`);
  }

  const wanted = values.inspect;
  if (wanted) {
    console.log(`[devtools] waiting for ${wanted}…`);
    let found = false;
    const poll = async () => {
      const targets = await registry.refresh().catch(() => []);
      const byId = targets.find((candidate) => candidate.id === wanted);
      const matches = byId ? [byId] : targets.filter((candidate) => candidate.appId === wanted);
      if (matches.length === 0 || found) return;
      found = true;
      clearInterval(timer);
      if (matches.length > 1) {
        console.error(`[devtools] ${wanted} is running on several devices; pass one of these ids to --inspect:`);
        for (const candidate of matches) console.error(`  ${candidate.id}`);
        return;
      }
      const [target] = matches;
      try {
        open(target);
      } catch (error) {
        console.error(`[devtools] ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const timer = setInterval(() => void poll(), POLL_INTERVAL_MS);
    void poll();
  }
}

async function runElectron(env: NodeJS.ProcessEnv): Promise<number> {
  if (!existsSync(path.join(PACKAGE_ROOT, 'out', 'main', 'index.js'))) {
    throw new Error('The Electron app is not built; run `npm run build`');
  }
  const range: string = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).peerDependencies.electron;
  const problems: string[] = [];
  const electron = findElectron(PACKAGE_ROOT, problems);
  if (!electron) {
    // A bare major is a range to npm and, unlike `^`, means the same in every shell.
    const spec = `electron@${/^\^(\d+)\./.exec(range)?.[1] ?? range}`;
    throw new Error(
      [
        '--electron needs Electron, which @nativescript/devtools does not install.',
        ...problems.map((problem) => `Unusable Electron at ${problem}`),
        'Install it globally:',
        `  npm i -g ${spec}`,
        'or run both through npx:',
        `  npx -p ${spec} -p @nativescript/devtools nativescript-devtools --electron`,
      ].join('\n'),
    );
  }
  console.log(`[electron] ${electron.version} from ${electron.dir}`);
  if (!inCaretRange(electron.version, range)) {
    console.warn(`[electron] the DevTools frontend is built for Electron ${range}; ${electron.version} may differ in behavior`);
  }
  return runElectronApp(electron, PACKAGE_ROOT, env);
}
