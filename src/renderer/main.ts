import type { ManualConnectionKind, OpenResult, Platform, ShellApi, Target } from '../shared/types.ts';
import { httpApi } from './http-api.ts';

declare global {
  interface Window {
    /** Set by the Electron preload; absent when a browser loads the launcher from the proxy. */
    nsDevtools?: ShellApi;
  }
}

const api = window.nsDevtools ?? httpApi();
const targetsEl = document.getElementById('targets')!;
const statusEl = document.getElementById('status')!;
const manualForm = document.getElementById('manual') as HTMLFormElement;
const manualInput = document.getElementById('manual-input') as HTMLInputElement;
const manualKind = document.getElementById('manual-kind') as HTMLSelectElement;
const manualError = document.getElementById('manual-error')!;

const PLATFORM_LABELS: Record<Platform, string> = {
  'ios-simulator': 'iOS Simulator',
  android: 'Android',
  manual: 'Manual',
};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function render(targets: Target[]): void {
  const running = targets.filter((target) => target.platform !== 'manual');
  const manual = targets.filter((target) => target.platform === 'manual');
  statusEl.textContent = `${running.length} app${running.length === 1 ? '' : 's'} found`;

  targetsEl.replaceChildren();
  if (running.length === 0) {
    targetsEl.append(
      element(
        'div',
        { className: 'empty' },
        element('p', { textContent: 'No debuggable NativeScript apps are running.' }),
        element('p', {
          className: 'muted',
          textContent: 'Start a debug build on a booted iOS simulator or an adb-connected Android device, for example with ns run ios.',
        }),
      ),
    );
  }

  const groups = new Map<string, Target[]>();
  for (const target of [...running, ...manual]) {
    const key = `${target.platform}:${target.deviceId}`;
    groups.set(key, [...(groups.get(key) ?? []), target]);
  }

  for (const group of groups.values()) {
    const [first] = group;
    const list = element('ul', { className: 'targets' });
    for (const target of group) list.append(renderTarget(target));
    targetsEl.append(
      element(
        'div',
        { className: 'device' },
        element(
          'h3',
          {},
          element('span', { className: `badge ${first.platform}`, textContent: PLATFORM_LABELS[first.platform] }),
          first.deviceName,
        ),
        list,
      ),
    );
  }
}

function renderTarget(target: Target): HTMLLIElement {
  const button = element('button', { type: 'button', textContent: 'Inspect' });
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      openFallback(await api.openTarget(target.id));
    } catch (error) {
      statusEl.textContent = errorMessage(error);
    } finally {
      button.disabled = false;
    }
  });
  const state =
    target.platform === 'manual'
      ? ''
      : target.via
        ? `Through ${target.via}`
        : target.inspectorListening
          ? 'Inspector listening'
          : 'Inspector starts on connect';
  const item = element(
    'li',
    {},
    element(
      'div',
      { className: 'target-info' },
      element('span', { className: 'app-name', textContent: target.appName }),
      element('span', { className: 'app-id', textContent: target.appId }),
    ),
    element('span', { className: 'muted state', textContent: state }),
    button,
  );
  item.dataset.targetId = target.id;
  return item;
}

function openFallback(result: OpenResult | void): void {
  if (result?.fallbackUrl) window.open(result.fallbackUrl, '_blank');
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

manualForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  manualError.hidden = true;
  const submit = manualForm.querySelector('button')!;
  submit.disabled = true;
  try {
    openFallback(await api.connectManual({ input: manualInput.value, kind: manualKind.value as ManualConnectionKind }));
  } catch (error) {
    manualError.textContent = errorMessage(error);
    manualError.hidden = false;
  } finally {
    submit.disabled = false;
  }
});

document.getElementById('refresh')!.addEventListener('click', () => void api.listTargets().then(render));

api.onTargetsChanged(render);
void api.listTargets().then(render);
void api.proxyInfo().then(({ port }) => {
  document.getElementById('discovery')!.textContent = `127.0.0.1:${port}`;
});
