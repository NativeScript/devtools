import type { NativeLogEntry, NativeLogLevel } from './native-logs.ts';

/**
 * Tags whose lines the Console already shows: the runtime logs `console.*` under `JS`, and
 * the inspector's own diagnostics (AndroidJsV8Inspector.java) don't concern the app.
 */
const SKIPPED_TAGS = new Set(['JS', 'V8Inspector', '{N}.v8-inspector']);

const LEVELS: Record<string, NativeLogLevel> = {
  V: 'verbose',
  D: 'verbose',
  I: 'info',
  W: 'warning',
  E: 'error',
  F: 'error',
  A: 'error',
};

/** `<epoch seconds>.<ms> <pid> <tid> <level> <tag padded with spaces>: <message>` (`logcat -v epoch`). */
const LINE = /^\s*(\d+)\.(\d+)\s+\d+\s+\d+\s+([VDIWEFA])\s+(.*?)\s*: ?(.*)$/;

export function parseLogcatLine(line: string): NativeLogEntry | null {
  const match = LINE.exec(line);
  if (!match) return null;
  const [, seconds, fraction, levelCode, tag, message] = match;
  if (SKIPPED_TAGS.has(tag)) return null;
  return {
    source: 'other',
    level: LEVELS[levelCode],
    text: `${tag}: ${message}`,
    timestamp: Number(seconds) * 1000 + Math.floor(Number(`0.${fraction}`) * 1000),
  };
}
