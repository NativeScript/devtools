// Reads a Mach-O file's architectures from its header, so the check works where `lipo` doesn't
// exist (Linux CI).
import { closeSync, openSync, readSync } from 'node:fs';

const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const MH_MAGIC_64 = 0xfeedfacf;
const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_SUBTYPE_ARM64E = 2;
const CPU_NAMES = new Map([
  [0x01000007, 'x86_64'],
  [CPU_TYPE_ARM64, 'arm64'],
  [0x0200000c, 'arm64_32'],
  [7, 'i386'],
  [12, 'arm'],
]);
// Java class files share the fat magic; their version field reads as a count far above this.
const MAX_FAT_ARCHS = 16;

function cpuName(cputype, cpusubtype) {
  if (cputype === CPU_TYPE_ARM64 && (cpusubtype & 0xffffff) === CPU_SUBTYPE_ARM64E) return 'arm64e';
  return CPU_NAMES.get(cputype) ?? `cputype 0x${(cputype >>> 0).toString(16)}`;
}

/** The architectures in a universal or thin Mach-O file, or null when it is not one. */
export function machOArchs(file) {
  const header = Buffer.alloc(8 + MAX_FAT_ARCHS * 32);
  const fd = openSync(file, 'r');
  let length;
  try {
    length = readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  if (length < 8) return null;
  const magic = header.readUInt32BE(0);
  if (magic === FAT_MAGIC || magic === FAT_MAGIC_64) {
    const count = header.readUInt32BE(4);
    const entrySize = magic === FAT_MAGIC ? 20 : 32;
    if (count === 0 || count > MAX_FAT_ARCHS || length < 8 + count * entrySize) return null;
    return Array.from({ length: count }, (_, i) => {
      const entry = 8 + i * entrySize;
      return cpuName(header.readInt32BE(entry), header.readInt32BE(entry + 4));
    });
  }
  if (length >= 12 && header.readUInt32LE(0) === MH_MAGIC_64) return [cpuName(header.readInt32LE(4), header.readInt32LE(8))];
  return null;
}
