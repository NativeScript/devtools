import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../exec.ts';
import type { ExtraTarget, ExtraTargetProvider } from '../proxy/extra-target.ts';
import { EventKind, JdwpClient, StepDepth, Tag, type Location, type Value } from './jdwp.ts';

interface CdpMessage {
  id?: number;
  method?: string;
  params?: unknown;
  sessionId?: string;
}

type Handle =
  | { kind: 'locals'; thread: bigint; frameId: bigint; location: Location }
  | { kind: 'object'; id: bigint }
  | { kind: 'array'; id: bigint };

interface Script {
  scriptId: string;
  url: string;
  className: string;
}

const ACC_STATIC = 0x0008;
const MAX_ARRAY_ITEMS = 100;
const MAX_FRAMES = 40;
/** Placeholder sources need as many lines as the highest line a frame can stop on. */
const PLACEHOLDER_LINES = 20000;
const IDLE_CLASSES = ['Landroid/os/MessageQueue;'];

/**
 * Exposes an Android app's JVM as a second debugger target over JDWP, so Java and Kotlin frames
 * of the main thread show up in the same DevTools window as the app's JavaScript.
 *
 * Opt in with `NS_DEVTOOLS_JAVA_DEBUG=1`; source roots for Java and Kotlin files go in
 * `NS_DEVTOOLS_JAVA_SOURCES` (path-delimited), otherwise Sources shows a placeholder.
 */
export const javaTargets: ExtraTargetProvider = async (targetId, send) => {
  const match = /^android:([^:]+):(.+)$/.exec(targetId);
  if (!match) return [];
  const [, serial, appId] = match;
  const adb = 'adb';
  const { stdout: pidOut } = await run(adb, ['-s', serial, 'shell', 'pidof', appId]);
  const pid = pidOut.trim().split(/\s+/)[0];
  if (!pid) throw new Error(`${appId} is not running`);
  const { stdout: portOut } = await run(adb, ['-s', serial, 'forward', 'tcp:0', `jdwp:${pid}`]);
  const port = Number(portOut.trim());
  let client: JdwpClient;
  try {
    client = await JdwpClient.connect(port);
  } catch (error) {
    await run(adb, ['-s', serial, 'forward', '--remove', `tcp:${port}`]).catch(() => undefined);
    throw error;
  }
  client.onClosed(() => void run(adb, ['-s', serial, 'forward', '--remove', `tcp:${port}`]).catch(() => undefined));
  const target = await JavaTarget.create(client, targetId, appId, send);
  return [target];
};

export class JavaTarget implements ExtraTarget {
  readonly sessionId = randomUUID();
  readonly targetInfo: ExtraTarget['targetInfo'];
  private readonly client: JdwpClient;
  private readonly appId: string;
  private readonly send: (message: Record<string, unknown>) => void;
  private readonly mainThread: bigint;
  private closeListeners: ((reason: string) => void)[] = [];
  private enabled = false;
  private pausedThread: bigint | null = null;
  private stepRequest: number | null = null;
  private handles = new Map<string, Handle>();
  private nextHandle = 1;
  private scriptsByUrl = new Map<string, Script>();
  private scriptsById = new Map<string, Script>();
  private classNames = new Map<bigint, string>();
  private breakpoints = new Map<string, number[]>();
  private sourceIndex: string[] | null = null;

  private constructor(client: JdwpClient, targetId: string, appId: string, mainThread: bigint, send: (message: Record<string, unknown>) => void) {
    this.client = client;
    this.appId = appId;
    this.mainThread = mainThread;
    this.send = send;
    this.targetInfo = { targetId: `${targetId}#java`, type: 'worker', title: 'Java (main)', url: `java://${appId}` };
    client.onEvents((events) => void this.onEvents(events));
    client.onClosed((reason) => {
      for (const listener of this.closeListeners) listener(reason);
    });
  }

  static async create(client: JdwpClient, targetId: string, appId: string, send: (message: Record<string, unknown>) => void): Promise<JavaTarget> {
    let mainThread: bigint | null = null;
    for (const thread of await client.allThreads()) {
      if ((await client.threadName(thread)) === 'main') mainThread = thread;
    }
    if (mainThread === null) throw new Error('the JVM has no main thread');
    return new JavaTarget(client, targetId, appId, mainThread, send);
  }

  onClose(listener: (reason: string) => void): void {
    this.closeListeners.push(listener);
  }

  close(): void {
    this.client.close();
  }

  handle(message: CdpMessage): void {
    void this.dispatch(message).then(
      (result) => this.reply(message, { result: result ?? {} }),
      (error: Error) => {
        if (process.env.NS_DEVTOOLS_LOG_CDP) console.log(`[proxy] java: ${message.method} failed: ${error.message}`);
        this.reply(message, { error: { code: -32000, message: error.message } });
      },
    );
  }

  private async dispatch(message: CdpMessage): Promise<unknown> {
    const params = (message.params ?? {}) as Record<string, unknown>;
    switch (message.method) {
      case 'Debugger.enable':
        this.enabled = true;
        void this.announceAppClasses();
        if (this.pausedThread !== null) void this.emitPaused(this.pausedThread, 'other');
        return { debuggerId: `java-${this.sessionId}` };
      case 'Debugger.disable':
        this.enabled = false;
        return {};
      case 'Debugger.pause':
        if (this.stepRequest !== null) {
          await this.client.clearRequest(EventKind.SINGLE_STEP, this.stepRequest).catch(() => undefined);
          this.stepRequest = null;
        }
        if (this.pausedThread === null) {
          await this.client.suspendThread(this.mainThread);
          this.pausedThread = this.mainThread;
          await this.emitPaused(this.mainThread, 'other');
        }
        return {};
      case 'Debugger.resume':
        await this.resume();
        return {};
      case 'Debugger.stepOver':
        return this.step(StepDepth.OVER);
      case 'Debugger.stepInto':
        return this.step(StepDepth.INTO);
      case 'Debugger.stepOut':
        return this.step(StepDepth.OUT);
      case 'Debugger.getScriptSource':
        return { scriptSource: this.source(String(params.scriptId)) };
      case 'Debugger.setBreakpointByUrl':
        return this.setBreakpoint(params as { url?: string; lineNumber: number });
      case 'Debugger.removeBreakpoint':
        for (const request of this.breakpoints.get(String(params.breakpointId)) ?? []) {
          await this.client.clearRequest(EventKind.BREAKPOINT, request).catch(() => undefined);
        }
        this.breakpoints.delete(String(params.breakpointId));
        return {};
      case 'Debugger.getPossibleBreakpoints':
        return { locations: [] };
      case 'Runtime.getProperties':
        return this.properties(String(params.objectId), Boolean(params.accessorPropertiesOnly));
      case 'Runtime.evaluate':
      case 'Debugger.evaluateOnCallFrame':
        return { result: { type: 'undefined' }, exceptionDetails: { exceptionId: 0, text: 'Java expressions are not supported', lineNumber: 0, columnNumber: 0 } };
      case 'Runtime.enable':
      case 'Runtime.runIfWaitingForDebugger':
      case 'Runtime.releaseObjectGroup':
      case 'Runtime.releaseObject':
      case 'Runtime.addBinding':
      case 'Debugger.setPauseOnExceptions':
      case 'Debugger.setAsyncCallStackDepth':
      case 'Debugger.setBlackboxPatterns':
      case 'Debugger.setBlackboxExecutionContexts':
      case 'Debugger.setBreakpointsActive':
      case 'Debugger.setSkipAllPauses':
      case 'Log.enable':
      case 'Target.setAutoAttach':
        return {};
      default:
        throw new Error(`'${message.method}' wasn't found`);
    }
  }

  private async resume(): Promise<void> {
    const thread = this.pausedThread;
    if (thread === null) return;
    this.pausedThread = null;
    this.handles.clear();
    this.send({ method: 'Debugger.resumed', params: {}, sessionId: this.sessionId });
    await this.client.resumeThread(thread);
  }

  private async step(depth: number): Promise<unknown> {
    const thread = this.pausedThread;
    if (thread === null) return {};
    if (this.stepRequest !== null) await this.client.clearRequest(EventKind.SINGLE_STEP, this.stepRequest).catch(() => undefined);
    this.stepRequest = await this.client.setStep(thread, depth);
    await this.resume();
    return {};
  }

  private async onEvents(events: { kind: number; requestId: number; thread?: bigint }[]): Promise<void> {
    for (const event of events) {
      if (event.thread === undefined) continue;
      if (event.kind === EventKind.SINGLE_STEP && event.requestId === this.stepRequest) {
        this.stepRequest = null;
        await this.client.clearRequest(EventKind.SINGLE_STEP, event.requestId).catch(() => undefined);
      }
      if (event.kind !== EventKind.SINGLE_STEP && event.kind !== EventKind.BREAKPOINT) continue;
      this.pausedThread = event.thread;
      const hit = [...this.breakpoints].filter(([, ids]) => ids.includes(event.requestId)).map(([id]) => id);
      await this.emitPaused(event.thread, event.kind === EventKind.BREAKPOINT ? 'other' : 'step', hit);
      return;
    }
  }

  private async emitPaused(thread: bigint, reason: string, hitBreakpoints: string[] = []): Promise<void> {
    if (!this.enabled) return;
    const frames = (await this.client.frames(thread)).slice(0, MAX_FRAMES);
    const callFrames = [];
    for (const [index, frame] of frames.entries()) {
      const { location } = frame;
      const script = await this.scriptFor(location.classId);
      const methods = await this.client.methods(location.classId);
      const method = methods.find((m) => m.methodId === location.methodId);
      const lineTable = await this.client.lineTable(location.classId, location.methodId);
      const line = lineFor(lineTable?.lines ?? [], location.index);
      const className = script.className;
      const handle = this.handle_({ kind: 'locals', thread, frameId: frame.frameId, location });
      const thisValue = await this.client.thisObject(thread, frame.frameId).catch(() => null);
      callFrames.push({
        callFrameId: `java-frame:${index}`,
        functionName: `${this.classNames.get(location.classId)?.slice(1, -1).split('/').pop() ?? className}.${method?.name ?? '?'}`,
        location: { scriptId: script.scriptId, lineNumber: Math.max(0, line - 1), columnNumber: 0 },
        url: script.url,
        scopeChain: [{ type: 'local', object: { type: 'object', className: 'Object', description: 'Locals', objectId: handle } }],
        this: thisValue && thisValue.value !== 0n ? await this.remote(thisValue) : { type: 'undefined' },
      });
    }
    this.send({ method: 'Debugger.paused', params: { callFrames, reason, hitBreakpoints }, sessionId: this.sessionId });
  }

  /** Announces the app's own classes up front so they can get breakpoints before they run. */
  private async announceAppClasses(): Promise<void> {
    const prefixes = [`L${this.appId.replaceAll('.', '/')}/`, 'Lcom/tns/', 'Lorg/nativescript/', ...IDLE_CLASSES];
    const classes = await this.client.allClasses().catch(() => []);
    for (const info of classes) {
      if (!prefixes.some((prefix) => info.signature.startsWith(prefix))) continue;
      this.classNames.set(info.typeId, info.signature);
      await this.scriptFor(info.typeId).catch(() => undefined);
    }
  }

  private async scriptFor(classId: bigint): Promise<Script> {
    const signature = this.classNames.get(classId) ?? (await this.client.signature(classId));
    this.classNames.set(classId, signature);
    const binaryName = signature.slice(1, -1);
    const packagePath = binaryName.includes('/') ? binaryName.slice(0, binaryName.lastIndexOf('/')) : '';
    const outerName = binaryName.slice(packagePath ? packagePath.length + 1 : 0).split('$')[0];
    const sourceFile = (await this.client.sourceFile(classId).catch(() => null)) ?? `${outerName}.java`;
    const url = `java://${packagePath ? `${packagePath}/` : ''}${sourceFile}`;
    let script = this.scriptsByUrl.get(url);
    if (!script) {
      script = { scriptId: `java-${this.scriptsByUrl.size + 1}`, url, className: `${packagePath.replaceAll('/', '.')}.${outerName}` };
      this.scriptsByUrl.set(url, script);
      this.scriptsById.set(script.scriptId, script);
      if (this.enabled) {
        this.send({
          method: 'Debugger.scriptParsed',
          params: {
            scriptId: script.scriptId,
            url,
            startLine: 0,
            startColumn: 0,
            endLine: PLACEHOLDER_LINES,
            endColumn: 0,
            executionContextId: 0,
            hash: script.scriptId,
            isLiveEdit: false,
            sourceMapURL: '',
            hasSourceURL: false,
            isModule: false,
            length: 0,
            scriptLanguage: 'JavaScript',
          },
          sessionId: this.sessionId,
        });
      }
    }
    return { ...script, className: `${packagePath.replaceAll('/', '.')}${packagePath ? '.' : ''}${binaryName.split('/').pop()?.replaceAll('$', '.')}` };
  }

  private source(scriptId: string): string {
    const script = this.scriptsById.get(scriptId);
    if (!script) return '';
    const relative = script.url.slice('java://'.length);
    const onDisk = this.sources().find((file) => file.endsWith(`/${relative}`));
    if (onDisk) return readFileSync(onDisk, 'utf8');
    return `// source not available: ${script.className}${'\n'.repeat(PLACEHOLDER_LINES)}`;
  }

  private sources(): string[] {
    if (this.sourceIndex) return this.sourceIndex;
    const roots = (process.env.NS_DEVTOOLS_JAVA_SOURCES ?? '').split(path.delimiter).filter(Boolean);
    const sdkSources = path.join(os.homedir(), 'Library', 'Android', 'sdk', 'sources');
    const files: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 20) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, depth + 1);
        else if (/\.(java|kt)$/.test(entry.name)) files.push(full);
      }
    };
    for (const root of [...roots, sdkSources]) walk(root, 0);
    this.sourceIndex = files;
    return files;
  }

  private async setBreakpoint(params: { url?: string; lineNumber: number }): Promise<unknown> {
    const breakpointId = `java:${params.url}:${params.lineNumber}`;
    const script = params.url ? this.scriptsByUrl.get(params.url) : undefined;
    if (!script) return { breakpointId, locations: [] };
    const line = params.lineNumber + 1;
    const requests: number[] = [];
    for (const [classId] of [...this.classNames].filter(([id]) => id !== undefined)) {
      if ((await this.scriptFor(classId)).url !== script.url) continue;
      for (const method of await this.client.methods(classId)) {
        const table = await this.client.lineTable(classId, method.methodId);
        const entry = table?.lines.find((l) => l.line === line);
        if (!entry) continue;
        requests.push(await this.client.setBreakpoint({ typeTag: 1, classId, methodId: method.methodId, index: entry.index }));
      }
    }
    this.breakpoints.set(breakpointId, requests);
    return { breakpointId, locations: requests.length ? [{ scriptId: script.scriptId, lineNumber: params.lineNumber, columnNumber: 0 }] : [] };
  }

  private handle_(handle: Handle): string {
    const id = `java-object:${this.nextHandle++}`;
    this.handles.set(id, handle);
    return id;
  }

  private async properties(objectId: string, accessorsOnly: boolean): Promise<unknown> {
    const handle = this.handles.get(objectId);
    if (!handle || accessorsOnly) return { result: [] };
    const properties: { name: string; value: unknown }[] = [];
    if (handle.kind === 'locals') {
      const { thread, frameId, location } = handle;
      // The frontend adds the call frame's `this` to the local scope itself.
      const table = await this.client.variableTable(location.classId, location.methodId);
      const live = (table?.variables ?? []).filter((v) => v.name !== 'this' && v.codeIndex <= location.index && location.index < v.codeIndex + BigInt(v.length));
      if (live.length) {
        const values = await this.client.frameValues(thread, frameId, live.map((v) => ({ slot: v.slot, tag: tagFor(v.signature) })));
        for (const [i, variable] of live.entries()) properties.push({ name: variable.name, value: await this.remote(values[i]) });
      } else if (!table) {
        properties.push({ name: '(locals)', value: { type: 'string', value: 'no local variable information' } });
      }
    } else if (handle.kind === 'object') {
      let { typeId } = await this.client.referenceType(handle.id);
      for (let depth = 0; typeId !== 0n && depth < 10; depth++) {
        const fields = (await this.client.fields(typeId)).filter((f) => !(f.modBits & ACC_STATIC));
        if (fields.length) {
          const values = await this.client.getFieldValues(handle.id, fields.map((f) => f.fieldId));
          for (const [i, field] of fields.entries()) properties.push({ name: field.name, value: await this.remote(values[i]) });
        }
        typeId = await this.client.superclass(typeId).catch(() => 0n);
      }
    } else {
      const length = await this.client.arrayLength(handle.id);
      const values = await this.client.arrayValues(handle.id, 0, Math.min(length, MAX_ARRAY_ITEMS));
      for (const [i, value] of values.entries()) properties.push({ name: String(i), value: await this.remote(value) });
      properties.push({ name: 'length', value: { type: 'number', value: length, description: String(length) } });
    }
    return {
      result: properties.map(({ name, value }) => ({ name, value, writable: false, configurable: false, enumerable: true, isOwn: true })),
    };
  }

  private async remote(value: Value): Promise<Record<string, unknown>> {
    switch (value.tag) {
      case Tag.BOOLEAN:
        return { type: 'boolean', value: value.value };
      case Tag.BYTE:
      case Tag.SHORT:
      case Tag.INT:
      case Tag.FLOAT:
      case Tag.DOUBLE:
        return { type: 'number', value: value.value, description: String(value.value) };
      case Tag.LONG:
        return { type: 'bigint', unserializableValue: `${value.value}n`, description: `${value.value}n` };
      case Tag.CHAR:
        return { type: 'string', value: String.fromCharCode(Number(value.value)) };
      case Tag.VOID:
        return { type: 'undefined' };
    }
    const id = value.value as bigint;
    if (id === 0n) return { type: 'object', subtype: 'null', value: null };
    if (value.tag === Tag.STRING) return { type: 'string', value: await this.client.stringValue(id).catch(() => '<collected>') };
    const { typeId } = await this.client.referenceType(id);
    const signature = this.classNames.get(typeId) ?? (await this.client.signature(typeId));
    this.classNames.set(typeId, signature);
    const className = javaName(signature);
    if (value.tag === Tag.ARRAY) {
      const length = await this.client.arrayLength(id).catch(() => 0);
      return {
        type: 'object',
        subtype: 'array',
        className,
        description: className.replace(/\[\]$/, `[${length}]`),
        objectId: this.handle_({ kind: 'array', id }),
      };
    }
    return { type: 'object', className, description: `${className}@${id.toString(16)}`, objectId: this.handle_({ kind: 'object', id }) };
  }

  private reply(request: CdpMessage, body: { result: unknown } | { error: { code: number; message: string } }): void {
    if (request.id === undefined) return;
    this.send({ id: request.id, sessionId: this.sessionId, ...body });
  }
}

function lineFor(lines: { index: bigint; line: number }[], index: bigint): number {
  let best = 0;
  let bestIndex = -1n;
  for (const entry of lines) {
    if (entry.index <= index && entry.index >= bestIndex) {
      best = entry.line;
      bestIndex = entry.index;
    }
  }
  return best;
}

function tagFor(signature: string): number {
  return signature[0] === 'L' ? Tag.OBJECT : signature.charCodeAt(0);
}

function javaName(signature: string): string {
  let dims = 0;
  while (signature[dims] === '[') dims++;
  const base = signature.slice(dims);
  const primitives: Record<string, string> = { Z: 'boolean', B: 'byte', C: 'char', S: 'short', I: 'int', J: 'long', F: 'float', D: 'double', V: 'void' };
  const name = base[0] === 'L' ? base.slice(1, -1).replaceAll('/', '.').replaceAll('$', '.') : (primitives[base] ?? base);
  return name + '[]'.repeat(dims);
}
