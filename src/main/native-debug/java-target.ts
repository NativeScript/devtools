import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { run } from '../exec.ts';
import type { ExtraTarget, ExtraTargetProvider } from '../proxy/extra-target.ts';
import {
  classSource,
  findSdkSource,
  indexSources,
  isInPackage,
  javaSourceRoots,
  javaSourceUrl,
  packagePattern,
  parseJavaSourceUrl,
  type SourceEntry,
} from './java-sources.ts';
import { EventKind, JdwpClient, StepDepth, SuspendPolicy, Tag, type JdwpEvent, type Location, type Value } from './jdwp.ts';
import { mapSmapLine, parseSmap, type Smap } from './smap.ts';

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
  text: string;
}

/** A line-table entry, mapped through the class's SMAP to the file and line it came from. */
interface MappedLine {
  index: bigint;
  url: string;
  line: number;
}

interface ClassInfo {
  signature: string;
  url: string;
  smap: Smap | null;
  methods?: Map<bigint, string>;
  lines: Map<bigint, MappedLine[]>;
}

interface Breakpoint {
  url: string;
  /** 1-based, as in line tables. */
  line: number;
  requests: Set<number>;
  boundAt: Set<string>;
}

/** The classes of one source file, kept current by a CLASS_PREPARE request while it has breakpoints. */
interface Watch {
  url: string;
  packagePath: string;
  requests: number[];
  classes: Set<bigint>;
}

const ACC_STATIC = 0x0008;
const MAX_ARRAY_ITEMS = 100;
const MAX_FRAMES = 40;
/** Placeholder sources need as many lines as the highest line a frame can stop on. */
const PLACEHOLDER_LINES = 20000;
/** JDWP ClassStatus.PREPARED: breakpoints can only be set in prepared classes. */
const CLASS_PREPARED = 2;

/**
 * Exposes an Android app's JVM as a second debugger target over JDWP, so Java and Kotlin frames
 * of the main thread show up in the same DevTools window as the app's JavaScript.
 *
 * Sources lists the Java and Kotlin files of the app's project (see `java-sources.ts`) from the
 * start; classes are bound to them by package and `SourceFile` as they load.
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
  const apiLevel = Number((await run(adb, ['-s', serial, 'shell', 'getprop', 'ro.build.version.sdk']).catch(() => ({ stdout: '' }))).stdout.trim()) || null;
  const target = await JavaTarget.create(client, targetId, appId, send, apiLevel);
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
  private readonly apiLevel: number | null;
  private scriptsByUrl = new Map<string, Script>();
  private scriptsById = new Map<string, Script>();
  private classNames = new Map<bigint, string>();
  private classes = new Map<bigint, ClassInfo>();
  private breakpoints = new Map<string, Breakpoint>();
  private nextBreakpoint = 1;
  private watches = new Map<string, Promise<Watch>>();
  private watchesByRequest = new Map<number, string>();
  private sourceIndex: Map<string, SourceEntry> | null = null;
  private events = Promise.resolve();
  private breakpointsActive = true;
  private pausesSkipped = false;

  private constructor(
    client: JdwpClient,
    targetId: string,
    appId: string,
    mainThread: bigint,
    send: (message: Record<string, unknown>) => void,
    apiLevel: number | null,
  ) {
    this.client = client;
    this.appId = appId;
    this.mainThread = mainThread;
    this.send = send;
    this.apiLevel = apiLevel;
    this.targetInfo = { targetId: `${targetId}#java`, type: 'worker', title: 'Java (main)', url: `java://${appId}` };
    client.onEvents((events, suspendPolicy) => {
      this.events = this.events
        .then(() => this.onEvents(events, suspendPolicy))
        .catch((error: Error) => console.log(`[proxy] java: handling JDWP events failed: ${error.message}`));
    });
    client.onClosed((reason) => {
      for (const listener of this.closeListeners) listener(reason);
    });
  }

  static async create(
    client: JdwpClient,
    targetId: string,
    appId: string,
    send: (message: Record<string, unknown>) => void,
    apiLevel: number | null = null,
  ): Promise<JavaTarget> {
    let mainThread: bigint | null = null;
    for (const thread of await client.allThreads()) {
      if ((await client.threadName(thread)) === 'main') mainThread = thread;
    }
    if (mainThread === null) throw new Error('the JVM has no main thread');
    return new JavaTarget(client, targetId, appId, mainThread, send, apiLevel);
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
        for (const entry of this.sources().values()) if (!isRuntimeSource(entry.packagePath)) this.scriptForUrl(entry.url, false);
        this.enabled = true;
        for (const script of this.scriptsByUrl.values()) this.announce(script);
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
        return { scriptSource: this.scriptsById.get(String(params.scriptId))?.text ?? '' };
      case 'Debugger.setBreakpointByUrl':
        return this.setBreakpoint(params as { url?: string; lineNumber: number });
      case 'Debugger.removeBreakpoint':
        await this.removeBreakpoint(String(params.breakpointId));
        return {};
      case 'Debugger.getPossibleBreakpoints':
        return { locations: [] };
      case 'Runtime.getProperties':
        return this.properties(String(params.objectId), Boolean(params.accessorPropertiesOnly));
      case 'Runtime.evaluate':
      case 'Debugger.evaluateOnCallFrame':
        return { result: { type: 'undefined' }, exceptionDetails: { exceptionId: 0, text: 'Java expressions are not supported', lineNumber: 0, columnNumber: 0 } };
      case 'Debugger.setBreakpointsActive':
        this.breakpointsActive = Boolean(params.active);
        return {};
      case 'Debugger.setSkipAllPauses':
        this.pausesSkipped = Boolean(params.skip);
        return {};
      case 'Runtime.enable':
      case 'Runtime.runIfWaitingForDebugger':
      case 'Runtime.releaseObjectGroup':
      case 'Runtime.releaseObject':
      case 'Runtime.addBinding':
      case 'Debugger.setPauseOnExceptions':
      case 'Debugger.setAsyncCallStackDepth':
      case 'Debugger.setBlackboxPatterns':
      case 'Debugger.setBlackboxExecutionContexts':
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

  private async onEvents(events: JdwpEvent[], suspendPolicy: number): Promise<void> {
    let stopped = false;
    let suspended: bigint | undefined;
    try {
      for (const event of events) {
        if (event.kind === EventKind.CLASS_PREPARE) {
          suspended = event.thread;
          await this.onClassPrepare(event);
          continue;
        }
        if (event.thread === undefined) continue;
        if (event.kind === EventKind.BREAKPOINT && (!this.breakpointsActive || this.pausesSkipped)) {
          suspended = event.thread;
          continue;
        }
        if (event.kind === EventKind.SINGLE_STEP && event.requestId === this.stepRequest) {
          this.stepRequest = null;
          await this.client.clearRequest(EventKind.SINGLE_STEP, event.requestId).catch(() => undefined);
        }
        if (event.kind !== EventKind.SINGLE_STEP && event.kind !== EventKind.BREAKPOINT) continue;
        stopped = true;
        this.pausedThread = event.thread;
        const hit = [...this.breakpoints].filter(([, breakpoint]) => breakpoint.requests.has(event.requestId)).map(([id]) => id);
        await this.emitPaused(event.thread, event.kind === EventKind.BREAKPOINT ? 'other' : 'step', hit);
        return;
      }
    } finally {
      // Class-prepare events, and breakpoints while deactivated, leave their thread suspended; that
      // is usually the app's main thread.
      if (!stopped && suspended !== undefined && suspendPolicy !== SuspendPolicy.NONE) {
        if (suspended === 0n || suspendPolicy === SuspendPolicy.ALL) await this.client.resumeVm().catch(() => undefined);
        else await this.client.resumeThread(suspended).catch(() => undefined);
      }
    }
  }

  private async onClassPrepare(event: JdwpEvent): Promise<void> {
    let url = this.watchesByRequest.get(event.requestId);
    if (url === undefined) {
      // The event can come before the reply that names its request.
      await Promise.allSettled(this.watches.values());
      url = this.watchesByRequest.get(event.requestId);
    }
    const pending = url === undefined ? undefined : this.watches.get(url);
    if (!pending || event.classId === undefined || event.signature === undefined) return;
    const watch = await pending;
    if (!isInPackage(event.signature, watch.packagePath)) return;
    if (!watch.classes.has(event.classId)) {
      this.classNames.set(event.classId, event.signature);
      if ((await this.classInfo(event.classId)).url !== watch.url) return;
      watch.classes.add(event.classId);
    }
    // Binding again is a no-op for what setBreakpoint already bound, and makes sure nothing is
    // still unbound when the preparing thread resumes.
    for (const [breakpointId, breakpoint] of this.breakpoints) {
      if (breakpoint.url !== watch.url) continue;
      const wasBound = breakpoint.requests.size > 0;
      await this.bind(breakpoint, event.classId);
      if (wasBound || breakpoint.requests.size === 0) continue;
      this.send({
        method: 'Debugger.breakpointResolved',
        params: { breakpointId, location: { scriptId: this.scriptForUrl(breakpoint.url).scriptId, lineNumber: breakpoint.line - 1, columnNumber: 0 } },
        sessionId: this.sessionId,
      });
    }
  }

  private async emitPaused(thread: bigint, reason: string, hitBreakpoints: string[] = []): Promise<void> {
    if (!this.enabled) return;
    const frames = (await this.client.frames(thread)).slice(0, MAX_FRAMES);
    const callFrames = [];
    for (const [index, frame] of frames.entries()) {
      const { location } = frame;
      const info = await this.classInfo(location.classId);
      const methodName = (await this.methodNames(location.classId)).get(location.methodId);
      const mapped = lineAt(await this.methodLines(location.classId, location.methodId), location.index);
      const script = this.scriptForUrl(mapped?.url ?? info.url);
      const handle = this.handle_({ kind: 'locals', thread, frameId: frame.frameId, location });
      const thisValue = await this.client.thisObject(thread, frame.frameId).catch(() => null);
      callFrames.push({
        callFrameId: `java-frame:${index}`,
        functionName: `${info.signature.slice(1, -1).split('/').pop()}.${methodName ?? '?'}`,
        location: { scriptId: script.scriptId, lineNumber: Math.max(0, (mapped?.line ?? 0) - 1), columnNumber: 0 },
        url: script.url,
        scopeChain: [{ type: 'local', object: { type: 'object', className: 'Object', description: 'Locals', objectId: handle } }],
        this: thisValue && thisValue.value !== 0n ? await this.remote(thisValue) : { type: 'undefined' },
      });
    }
    this.send({ method: 'Debugger.paused', params: { callFrames, reason, hitBreakpoints }, sessionId: this.sessionId });
  }

  private async classInfo(classId: bigint): Promise<ClassInfo> {
    const known = this.classes.get(classId);
    if (known) return known;
    const signature = this.classNames.get(classId) ?? (await this.client.signature(classId));
    this.classNames.set(classId, signature);
    const sourceFile = await this.client.sourceFile(classId).catch(() => null);
    const smapText = await this.client.sourceDebugExtension(classId).catch(() => null);
    const info: ClassInfo = { signature, url: classSource(signature, sourceFile).url, smap: smapText ? parseSmap(smapText) : null, lines: new Map() };
    this.classes.set(classId, info);
    return info;
  }

  private async methodNames(classId: bigint): Promise<Map<bigint, string>> {
    const info = await this.classInfo(classId);
    info.methods ??= new Map((await this.client.methods(classId)).map((method) => [method.methodId, method.name]));
    return info.methods;
  }

  /** A method's line table, with inlined Kotlin code mapped back to the file it was inlined from. */
  private async methodLines(classId: bigint, methodId: bigint): Promise<MappedLine[]> {
    const info = await this.classInfo(classId);
    const known = info.lines.get(methodId);
    if (known) return known;
    const { packagePath } = classSource(info.signature, null);
    const table = await this.client.lineTable(classId, methodId);
    const lines = (table?.lines ?? []).map(({ index, line }) => {
      const mapped = info.smap ? mapSmapLine(info.smap, line) : null;
      if (!mapped) return { index, url: info.url, line };
      const filePackage = mapped.file.path?.includes('/') ? mapped.file.path.slice(0, mapped.file.path.lastIndexOf('/')) : packagePath;
      return { index, url: javaSourceUrl(filePackage, mapped.file.name), line: mapped.line };
    });
    info.lines.set(methodId, lines);
    return lines;
  }

  private sources(): Map<string, SourceEntry> {
    if (this.sourceIndex) return this.sourceIndex;
    const roots = javaSourceRoots(this.appId);
    this.sourceIndex = indexSources(roots);
    console.log(`[proxy] java: ${this.sourceIndex.size} source files under ${roots.length ? roots.join(path.delimiter) : '(no source roots)'}`);
    return this.sourceIndex;
  }

  private scriptForUrl(url: string, announce = true): Script {
    let script = this.scriptsByUrl.get(url);
    if (script) return script;
    script = { scriptId: `java-${this.scriptsByUrl.size + 1}`, url, text: this.sourceText(url) };
    this.scriptsByUrl.set(url, script);
    this.scriptsById.set(script.scriptId, script);
    if (announce) this.announce(script);
    return script;
  }

  private sourceText(url: string): string {
    const parsed = parseJavaSourceUrl(url);
    const file = this.sources().get(url)?.path ?? (parsed ? findSdkSource(parsed.packagePath, parsed.sourceName, this.apiLevel) : null);
    if (file) {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        // Fall through to the placeholder.
      }
    }
    return `// source not available: ${url.slice('java://'.length)}${'\n'.repeat(PLACEHOLDER_LINES)}`;
  }

  private announce(script: Script): void {
    if (!this.enabled) return;
    const lines = script.text.split('\n');
    this.send({
      method: 'Debugger.scriptParsed',
      params: {
        scriptId: script.scriptId,
        url: script.url,
        startLine: 0,
        startColumn: 0,
        endLine: lines.length - 1,
        endColumn: lines[lines.length - 1].length,
        executionContextId: 0,
        hash: script.scriptId,
        isLiveEdit: false,
        sourceMapURL: '',
        hasSourceURL: false,
        isModule: false,
        length: script.text.length,
        scriptLanguage: 'JavaScript',
      },
      sessionId: this.sessionId,
    });
  }

  private async setBreakpoint(params: { url?: string; lineNumber: number }): Promise<unknown> {
    const breakpointId = `java-bp:${this.nextBreakpoint++}`;
    const url = params.url ?? '';
    if (!parseJavaSourceUrl(url)) return { breakpointId, locations: [] };
    const breakpoint: Breakpoint = { url, line: params.lineNumber + 1, requests: new Set(), boundAt: new Set() };
    this.breakpoints.set(breakpointId, breakpoint);
    const watch = await this.watch(url);
    for (const classId of watch.classes) await this.bind(breakpoint, classId);
    const location = { scriptId: this.scriptForUrl(url).scriptId, lineNumber: params.lineNumber, columnNumber: 0 };
    return { breakpointId, locations: breakpoint.requests.size ? [location] : [] };
  }

  private async removeBreakpoint(breakpointId: string): Promise<void> {
    const breakpoint = this.breakpoints.get(breakpointId);
    if (!breakpoint) return;
    this.breakpoints.delete(breakpointId);
    for (const request of breakpoint.requests) await this.client.clearRequest(EventKind.BREAKPOINT, request).catch(() => undefined);
    if ([...this.breakpoints.values()].some((other) => other.url === breakpoint.url)) return;
    const pending = this.watches.get(breakpoint.url);
    this.watches.delete(breakpoint.url);
    const watch = await pending?.catch(() => null);
    for (const request of watch?.requests ?? []) {
      this.watchesByRequest.delete(request);
      await this.client.clearRequest(EventKind.CLASS_PREPARE, request).catch(() => undefined);
    }
  }

  /**
   * Starts following a file's classes: those loaded now, and through CLASS_PREPARE those that load
   * later, including nested, anonymous and Kotlin facade classes, which share its `SourceFile`.
   */
  private watch(url: string): Promise<Watch> {
    let pending = this.watches.get(url);
    if (!pending) {
      pending = this.createWatch(url);
      this.watches.set(url, pending);
      pending.catch(() => this.watches.delete(url));
    }
    return pending;
  }

  private async createWatch(url: string): Promise<Watch> {
    const { packagePath, sourceName } = parseJavaSourceUrl(url)!;
    const pattern = packagePattern(packagePath);
    const watch: Watch = { url, packagePath, requests: [], classes: new Set() };
    // Armed before listing loaded classes, so that none prepares unseen in between.
    const request = await this.client.setClassPrepare(pattern, sourceName).catch(() => this.client.setClassPrepare(pattern, null));
    watch.requests.push(request);
    this.watchesByRequest.set(request, url);
    for (const info of await this.client.allClasses()) {
      if (!(info.status & CLASS_PREPARED) || !isInPackage(info.signature, packagePath)) continue;
      this.classNames.set(info.typeId, info.signature);
      if ((await this.classInfo(info.typeId).catch(() => null))?.url === url) watch.classes.add(info.typeId);
    }
    return watch;
  }

  /** Sets JDWP breakpoints at the first code index of the breakpoint's line in each method of the class. */
  private async bind(breakpoint: Breakpoint, classId: bigint): Promise<void> {
    for (const methodId of (await this.methodNames(classId)).keys()) {
      let first: bigint | null = null;
      for (const entry of await this.methodLines(classId, methodId)) {
        if (entry.url === breakpoint.url && entry.line === breakpoint.line && (first === null || entry.index < first)) first = entry.index;
      }
      if (first === null) continue;
      const key = `${classId}:${methodId}:${first}`;
      if (breakpoint.boundAt.has(key)) continue;
      breakpoint.boundAt.add(key);
      breakpoint.requests.add(await this.client.setBreakpoint({ typeTag: 1, classId, methodId, index: first }));
    }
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

function lineAt(lines: MappedLine[], index: bigint): MappedLine | null {
  let best: MappedLine | null = null;
  for (const entry of lines) {
    if (entry.index <= index && (best === null || entry.index >= best.index)) best = entry;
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

/**
 * The runtime's classes and the bindings the build generates (`com.tns`, `com.tns.gen`) are served
 * when a frame is in them but not listed up front; nobody sets breakpoints there.
 */
function isRuntimeSource(packagePath: string): boolean {
  return packagePath === 'com/tns' || packagePath.startsWith('com/tns/');
}
