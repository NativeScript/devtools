import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseLogcatLine } from '../src/main/targets/logcat.ts';
import { LogRateLimiter, nativeLogsEnabled, truncate, type NativeLogEntry } from '../src/main/targets/native-logs.ts';
import { osLogStreamLevel, parseOsLogLine, parseOsLogTimestamp } from '../src/main/targets/os-log.ts';

test('parses logcat -v epoch lines into Log entries', () => {
  assert.deepEqual(parseLogcatLine('         1797145084.592 16443 16443 I TNS.Runtime: NativeScript Runtime Version 9.1.2'), {
    source: 'other',
    level: 'info',
    text: 'TNS.Runtime: NativeScript Runtime Version 9.1.2',
    timestamp: 1797145084592,
  });
  assert.equal(parseLogcatLine('1797145084.560 16443 16443 V GraphicsEnvironment: x')?.level, 'verbose');
  assert.equal(parseLogcatLine('1797145084.560 16443 16443 D ActivityThread: x')?.level, 'verbose');
  assert.equal(parseLogcatLine('1797145084.560 16443 16443 W Parcel  : x')?.text, 'Parcel: x');
  assert.equal(parseLogcatLine('1797145084.560 16443 16443 E AndroidRuntime: FATAL EXCEPTION: main')?.level, 'error');
  assert.equal(parseLogcatLine('1797145084.560 16443 16443 F libc    : Fatal signal 11')?.level, 'error');
  assert.equal(
    parseLogcatLine('1797145084.869 16443 16443 I DecorView: [INFO] isPopOver=false config=true')?.text,
    'DecorView: [INFO] isPopOver=false config=true',
  );
  assert.equal(
    parseLogcatLine('1797145084.869 16443 16443 D ViewRootImpl@c5d959e[NativeScriptActivity]: Relayout returned: x')?.text,
    'ViewRootImpl@c5d959e[NativeScriptActivity]: Relayout returned: x',
  );
  assert.equal(parseLogcatLine('1797145084.869 16443 16443 I Empty   :')?.text, 'Empty: ');
});

test('skips logcat lines the Console already shows, and non-entries', () => {
  assert.equal(parseLogcatLine('1797145084.956 16443 16443 I JS      : hello from console.log'), null);
  assert.equal(parseLogcatLine('1797145084.956 16443 16443 D V8Inspector: onOpen: ThreadID:  2'), null);
  assert.equal(parseLogcatLine('1797145084.956 16443 16443 D {N}.v8-inspector: http request for /'), null);
  assert.equal(parseLogcatLine('--------- beginning of main'), null);
  assert.equal(parseLogcatLine(''), null);
});

const osLog = (fields: Record<string, unknown>) =>
  JSON.stringify({
    eventType: 'logEvent',
    messageType: 'Default',
    subsystem: '',
    category: '',
    senderImagePath: '/Library/Developer/CoreSimulator/Volumes/iOS/System/Library/PrivateFrameworks/UIKitCore.framework/UIKitCore',
    timestamp: '2026-12-13 04:01:28.830520-0300',
    eventMessage: 'Unbalanced calls to begin/end appearance transitions',
    ...fields,
  });

test('parses log stream ndjson lines into Log entries', () => {
  assert.deepEqual(parseOsLogLine(osLog({})), {
    source: 'other',
    level: 'info',
    text: '[UIKitCore] Unbalanced calls to begin/end appearance transitions',
    timestamp: Date.UTC(2026, 11, 13, 7, 1, 28, 830),
  });
  assert.equal(parseOsLogLine(osLog({ messageType: 'Debug' }))?.level, 'verbose');
  assert.equal(parseOsLogLine(osLog({ messageType: 'Info' }))?.level, 'info');
  assert.equal(parseOsLogLine(osLog({ messageType: 'Error' }))?.level, 'error');
  assert.equal(parseOsLogLine(osLog({ messageType: 'Fault' }))?.level, 'error');
  assert.equal(
    parseOsLogLine(osLog({ subsystem: 'org.nativescript.stdio', category: 'stdout', eventMessage: 'printf output' }))?.text,
    '[org.nativescript.stdio:stdout] printf output',
  );
});

test('skips os_log lines the Console already shows, and non-entries', () => {
  assert.equal(parseOsLogLine(osLog({ eventMessage: 'CONSOLE LOG: hello' })), null);
  assert.equal(parseOsLogLine(osLog({ eventMessage: 'CONSOLE ERROR: boom', messageType: 'Error' })), null);
  assert.equal(parseOsLogLine(osLog({ eventMessage: 'CONSOLE INFO label: 1.000ms' })), null);
  assert.notEqual(parseOsLogLine(osLog({ subsystem: 'com.example', eventMessage: 'CONSOLE LOG: not the runtime' })), null);
  assert.equal(parseOsLogLine(osLog({ eventType: 'activityCreateEvent' })), null);
  assert.equal(parseOsLogLine('Filtering the log data using "processID == 123"'), null);
  assert.equal(parseOsLogLine('{not json'), null);
});

test('parses os_log timestamps with their zone', () => {
  assert.equal(parseOsLogTimestamp('2026-12-13 04:01:28.830520+0000'), Date.UTC(2026, 11, 13, 4, 1, 28, 830));
  assert.equal(parseOsLogTimestamp('garbage'), null);
});

test('rate-limits entries and reports how many were dropped', () => {
  let now = 0;
  const limiter = new LogRateLimiter({ max: 2, windowMs: 1000, now: () => now });
  const entry = (text: string): NativeLogEntry => ({ source: 'other', level: 'info', text, timestamp: 0 });
  assert.deepEqual(limiter.admit(entry('a')).map((e) => e.text), ['a']);
  assert.deepEqual(limiter.admit(entry('b')).map((e) => e.text), ['b']);
  assert.deepEqual(limiter.admit(entry('c')), []);
  assert.deepEqual(limiter.admit(entry('d')), []);
  now = 1000;
  const [notice, next] = limiter.admit(entry('e'));
  assert.equal(notice.level, 'info');
  assert.match(notice.text, /^2 native log lines dropped/);
  assert.equal(next.text, 'e');
  assert.equal(limiter.flush(), null);
});

test('caps line length', () => {
  assert.equal(truncate('abc', 5), 'abc');
  assert.equal(truncate('abcdefgh', 5), 'abcde… (3 more characters)');
});

test('native logs can be turned off with NS_DEVTOOLS_NATIVE_LOGS', () => {
  assert.equal(nativeLogsEnabled({}), true);
  assert.equal(nativeLogsEnabled({ NS_DEVTOOLS_NATIVE_LOGS: '1' }), true);
  assert.equal(nativeLogsEnabled({ NS_DEVTOOLS_NATIVE_LOGS: '0' }), false);
  assert.equal(nativeLogsEnabled({ NS_DEVTOOLS_NATIVE_LOGS: 'off' }), false);
});

test('the iOS log stream level defaults to info and can be set with NS_DEVTOOLS_NATIVE_LOG_LEVEL', () => {
  assert.equal(osLogStreamLevel({}), 'info');
  assert.equal(osLogStreamLevel({ NS_DEVTOOLS_NATIVE_LOG_LEVEL: 'debug' }), 'debug');
  assert.equal(osLogStreamLevel({ NS_DEVTOOLS_NATIVE_LOG_LEVEL: ' Default ' }), 'default');
  assert.equal(osLogStreamLevel({ NS_DEVTOOLS_NATIVE_LOG_LEVEL: 'info' }), 'info');
  assert.equal(osLogStreamLevel({ NS_DEVTOOLS_NATIVE_LOG_LEVEL: 'verbose' }), 'info');
});
