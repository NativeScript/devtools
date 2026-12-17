import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  appWindowArgs,
  chromiumForBundleId,
  chromiumForDesktopFile,
  chromiumForProgId,
  macDefaultBrowserBundleId,
  windowsDefaultBrowserProgId,
} from '../src/cli/browser.ts';

test('reads the https handler from LaunchServices', () => {
  const json = JSON.stringify({
    LSHandlers: [
      { LSHandlerContentType: 'public.html', LSHandlerRoleAll: 'com.apple.safari' },
      { LSHandlerURLScheme: 'http', LSHandlerRoleAll: 'com.brave.browser' },
      { LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'com.brave.browser' },
    ],
  });
  assert.equal(macDefaultBrowserBundleId(json), 'com.brave.browser');
  assert.equal(macDefaultBrowserBundleId('{}'), null);
});

test('reads the https ProgId from reg query output', () => {
  const output = '\r\nHKEY_CURRENT_USER\\Software\\...\\https\\UserChoice\r\n    ProgId    REG_SZ    BraveHTML\r\n\r\n';
  assert.equal(windowsDefaultBrowserProgId(output), 'BraveHTML');
  assert.equal(windowsDefaultBrowserProgId(''), null);
});

test('maps a default browser to a Chromium-based one, or none', () => {
  assert.equal(chromiumForBundleId('com.brave.Browser')?.mac, 'Brave Browser');
  assert.equal(chromiumForBundleId('com.apple.safari'), null);
  assert.equal(chromiumForProgId('MSEdgeHTM')?.mac, 'Microsoft Edge');
  assert.equal(chromiumForProgId('VivaldiHTM.QWERTY123')?.mac, 'Vivaldi');
  assert.equal(chromiumForProgId('FirefoxURL-308046B0AF4A39CB'), null);
  assert.equal(chromiumForDesktopFile('brave-browser.desktop')?.mac, 'Brave Browser');
  assert.equal(chromiumForDesktopFile('firefox.desktop'), null);
});

test('launches app windows with the requested size and without throttling covered windows', () => {
  const args = appWindowArgs('http://127.0.0.1:9339/launcher/', '/tmp/profile', { width: 760, height: 620 });
  assert.equal(args[0], '--app=http://127.0.0.1:9339/launcher/');
  assert.ok(args.includes('--user-data-dir=/tmp/profile'));
  assert.ok(args.includes('--window-size=760,620'));
  for (const flag of ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling']) {
    assert.ok(args.includes(flag), flag);
  }
  assert.ok(appWindowArgs('http://x/', '/tmp/profile').includes('--window-size=1280,820'));
});
