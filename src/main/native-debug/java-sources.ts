import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** A Java or Kotlin file on disk, keyed the way JDWP names it: package path plus `SourceFile`. */
export interface SourceEntry {
  url: string;
  path: string;
  packagePath: string;
  sourceName: string;
}

const SOURCE_FILE = /\.(java|kt)$/;
const SKIPPED_DIRS = new Set(['build', '.gradle', 'node_modules', '.git', 'intermediates', 'generated']);
const MAX_DEPTH = 20;

export function javaSourceUrl(packagePath: string, sourceName: string): string {
  return `java://${packagePath ? `${packagePath}/` : ''}${sourceName}`;
}

export function parseJavaSourceUrl(url: string): { packagePath: string; sourceName: string } | null {
  if (!url.startsWith('java://')) return null;
  const relative = url.slice('java://'.length);
  const slash = relative.lastIndexOf('/');
  const sourceName = relative.slice(slash + 1);
  if (!SOURCE_FILE.test(sourceName)) return null;
  return { packagePath: slash < 0 ? '' : relative.slice(0, slash), sourceName };
}

/**
 * Where a class's code comes from. Nested and anonymous classes (`Outer$1`), Kotlin file facades
 * (`FooKt`) and lambdas all record the `SourceFile` of the file they were declared in, so it and
 * the package name the file; the class's own name only matters when `SourceFile` is absent.
 */
export function classSource(signature: string, sourceFile: string | null): { packagePath: string; sourceName: string; url: string } {
  const binaryName = signature.startsWith('L') && signature.endsWith(';') ? signature.slice(1, -1) : signature;
  const slash = binaryName.lastIndexOf('/');
  const packagePath = slash < 0 ? '' : binaryName.slice(0, slash);
  const sourceName = sourceFile ?? `${binaryName.slice(slash + 1).split('$')[0]}.java`;
  return { packagePath, sourceName, url: javaSourceUrl(packagePath, sourceName) };
}

export function isInPackage(signature: string, packagePath: string): boolean {
  const binaryName = signature.slice(1, -1);
  const slash = binaryName.lastIndexOf('/');
  return (slash < 0 ? '' : binaryName.slice(0, slash)) === packagePath;
}

/** A JDWP ClassMatch pattern for every class of a package; it also matches subpackages. */
export function packagePattern(packagePath: string): string | null {
  return packagePath ? `${packagePath.replaceAll('/', '.')}.*` : null;
}

export function packageOf(text: string): string {
  const match = /^\s*package\s+([\w.`]+)/m.exec(text);
  return match ? match[1].replaceAll('`', '').replaceAll('.', '/') : '';
}

export function readProjectConfig(dir: string): { id?: string; appResourcesPath?: string } | null {
  for (const name of ['nativescript.config.ts', 'nativescript.config.js']) {
    let text: string;
    try {
      text = readFileSync(path.join(dir, name), 'utf8');
    } catch {
      continue;
    }
    const value = (key: string) => new RegExp(`\\b${key}\\s*:\\s*['"\`]([^'"\`]+)['"\`]`).exec(text)?.[1];
    return { id: value('id'), appResourcesPath: value('appResourcesPath') };
  }
  return null;
}

/**
 * The NativeScript projects whose sources back the app: `NS_DEVTOOLS_PROJECT_DIR` (path-delimited),
 * otherwise the working directory when its `nativescript.config` names this app.
 */
export function projectDirs(appId: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string[] {
  const configured = (env.NS_DEVTOOLS_PROJECT_DIR ?? '').split(path.delimiter).filter(Boolean);
  if (configured.length) return configured.map((dir) => path.resolve(dir));
  return readProjectConfig(cwd)?.id === appId ? [cwd] : [];
}

/**
 * Source roots of a project, most specific first, so that a file the build copies (App_Resources
 * into `platforms/android`) is served from the copy the user edits.
 */
export function projectSourceRoots(dir: string): string[] {
  const resources = path.resolve(dir, readProjectConfig(dir)?.appResourcesPath ?? 'App_Resources', 'Android', 'src', 'main');
  const appSources = path.join(dir, 'platforms', 'android', 'app', 'src', 'main');
  return [
    path.join(resources, 'java'),
    path.join(resources, 'kotlin'),
    ...pluginSourceRoots(path.join(dir, 'node_modules')),
    path.join(appSources, 'java'),
    path.join(appSources, 'kotlin'),
  ];
}

function pluginSourceRoots(nodeModules: string): string[] {
  const roots: string[] = [];
  const packages = (dir: string): string[] => {
    try {
      return readdirSync(dir).filter((name) => !name.startsWith('.'));
    } catch {
      return [];
    }
  };
  for (const name of packages(nodeModules)) {
    const names = name.startsWith('@') ? packages(path.join(nodeModules, name)).map((inner) => `${name}/${inner}`) : [name];
    for (const pkg of names) {
      const root = path.join(nodeModules, pkg, 'platforms', 'android');
      if (existsSync(root)) roots.push(root);
    }
  }
  return roots;
}

export function javaSourceRoots(appId: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string[] {
  return [
    ...projectDirs(appId, env, cwd).flatMap(projectSourceRoots),
    ...(env.NS_DEVTOOLS_JAVA_SOURCES ?? '').split(path.delimiter).filter(Boolean),
  ];
}

/** Indexes the Java and Kotlin files under the roots by their JDWP url; the first root to have one wins. */
export function indexSources(roots: string[]): Map<string, SourceEntry> {
  const index = new Map<string, SourceEntry>();
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_DEPTH) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      const full = path.join(dir, name);
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (!SKIPPED_DIRS.has(name)) walk(full, depth + 1);
      } else if (SOURCE_FILE.test(name)) {
        let text: string;
        try {
          text = readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        const packagePath = packageOf(text);
        const url = javaSourceUrl(packagePath, name);
        if (!index.has(url)) index.set(url, { url, path: full, packagePath, sourceName: name });
      }
    }
  };
  for (const root of roots) walk(path.resolve(root), 0);
  return index;
}

/** The Android SDK's `sources;android-<api>` copy of a framework class, preferring the device's API level. */
export function findSdkSource(packagePath: string, sourceName: string, apiLevel: number | null, env: NodeJS.ProcessEnv = process.env): string | null {
  const sdk = env.ANDROID_HOME ?? env.ANDROID_SDK_ROOT ?? path.join(os.homedir(), 'Library', 'Android', 'sdk');
  const sourcesDir = path.join(sdk, 'sources');
  let levels: number[];
  try {
    levels = readdirSync(sourcesDir)
      .map((name) => /^android-(\d+)$/.exec(name)?.[1])
      .filter((level): level is string => level !== undefined)
      .map(Number);
  } catch {
    return null;
  }
  levels.sort((a, b) => (a === apiLevel ? -1 : b === apiLevel ? 1 : b - a));
  for (const level of levels) {
    const file = path.join(sourcesDir, `android-${level}`, packagePath, sourceName);
    if (existsSync(file)) return file;
  }
  return null;
}
