/**
 * JSR-045 source maps ("SMAP"), which a class carries in its SourceDebugExtension. Kotlin writes
 * one for every class that inlines a function: the inlined body gets line numbers past the end of
 * the caller's file, and the SMAP maps them back to the file and line they were inlined from.
 */
export interface SmapFile {
  name: string;
  /** Kotlin records the internal name of the class the inlined function belongs to here, e.g. `com/example/FooKt`. */
  path: string | null;
}

interface LineRange {
  inputStart: number;
  fileId: number;
  repeat: number;
  outputStart: number;
  increment: number;
}

export interface Smap {
  defaultStratum: string;
  strata: Map<string, { files: Map<number, SmapFile>; lines: LineRange[] }>;
}

export function parseSmap(text: string): Smap | null {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== 'SMAP' || lines.length < 3) return null;
  const smap: Smap = { defaultStratum: lines[2].trim(), strata: new Map() };
  let stratum: { files: Map<number, SmapFile>; lines: LineRange[] } | null = null;
  let section = '';
  let lastFileId = 0;
  for (let i = 3; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('*')) {
      section = line[1];
      if (section === 'S') {
        stratum = { files: new Map(), lines: [] };
        smap.strata.set(line.slice(2).trim(), stratum);
        lastFileId = 0;
      } else if (section === 'E') {
        stratum = null;
      }
      continue;
    }
    if (!stratum || !line.trim()) continue;
    if (section === 'F') {
      const withPath = line.startsWith('+ ');
      const match = /^(\d+)\s+(.*)$/.exec((withPath ? line.slice(2) : line).trim());
      if (!match) continue;
      const path = withPath ? (lines[++i]?.trim() ?? null) : null;
      stratum.files.set(Number(match[1]), { name: match[2], path: path || null });
    } else if (section === 'L') {
      const match = /^(\d+)(?:#(\d+))?(?:,(\d+))?:(\d+)(?:,(\d+))?$/.exec(line.trim());
      if (!match) continue;
      if (match[2] !== undefined) lastFileId = Number(match[2]);
      stratum.lines.push({
        inputStart: Number(match[1]),
        fileId: lastFileId,
        repeat: match[3] === undefined ? 1 : Number(match[3]),
        outputStart: Number(match[4]),
        increment: match[5] === undefined ? 1 : Number(match[5]),
      });
    }
  }
  return smap;
}

/** Maps a line of the class's line table to the file and line it came from, in the default stratum. */
export function mapSmapLine(smap: Smap, outputLine: number): { file: SmapFile; line: number } | null {
  const stratum = smap.strata.get(smap.defaultStratum);
  if (!stratum) return null;
  for (const range of stratum.lines) {
    if (range.increment < 1) continue;
    const offset = outputLine - range.outputStart;
    if (offset < 0 || offset >= range.repeat * range.increment) continue;
    const file = stratum.files.get(range.fileId);
    if (!file) return null;
    return { file, line: range.inputStart + Math.floor(offset / range.increment) };
  }
  return null;
}
