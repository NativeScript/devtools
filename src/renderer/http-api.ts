import type { ShellApi, Target } from '../shared/types.ts';

const POLL_INTERVAL_MS = 2000;

/** The launcher's shell API over the proxy's /api/ routes, for when it is served to a browser. */
export function httpApi(): ShellApi {
  const request = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
    const response = await fetch(path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = (await response.json().catch(() => ({}))) as T & { error?: string };
    if (!response.ok) throw new Error(result.error ?? `${response.status} ${response.statusText}`);
    return result;
  };
  const listTargets = () => request<Target[]>('GET', '/api/targets');

  return {
    listTargets,
    onTargetsChanged: (listener) => {
      let last = '';
      const timer = setInterval(() => {
        if (document.visibilityState !== 'visible') return;
        void listTargets().then(
          (targets) => {
            const snapshot = JSON.stringify(targets);
            if (snapshot === last) return;
            last = snapshot;
            listener(targets);
          },
          () => undefined,
        );
      }, POLL_INTERVAL_MS);
      return () => clearInterval(timer);
    },
    openTarget: (targetId) => request('POST', '/api/targets/open', { targetId }),
    connectManual: (manual) => request('POST', '/api/manual', manual),
    proxyInfo: () => request('GET', '/api/proxy'),
  };
}
