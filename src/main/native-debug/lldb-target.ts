import { randomUUID } from 'node:crypto';
import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { delay, run } from '../exec.ts';
import type { ExtraTarget, ExtraTargetProvider } from '../proxy/extra-target.ts';
import { DapClient, type DapMessage } from './dap-client.ts';

interface CdpMessage {
  id?: number;
  method?: string;
  params?: any;
  sessionId?: string;
  [key: string]: unknown;
}

const EXECUTION_CONTEXT_ID = 1;
const MAX_FRAMES = 40;
const STARTUP_GRACE_MS = 3000;
/** debugserver answers slowly while the profiler's signals keep stopping the app. */
const DETACH_TIMEOUT_MS = 5000;
const USER_STOP_REASONS = new Set(['breakpoint', 'function breakpoint', 'step', 'pause', 'entry']);
/** Instructions shown before the instruction pointer in a disassembly script. */
const DISASSEMBLY_CONTEXT = 24;
/** Where NativeScript's CI checks out the iOS runtime; its dSYM records source paths under it. */
const RUNTIME_CI_ROOT = '/Users/runner/work/ios/ios';
const DSYM_SEARCH_DEPTH = 4;
const NATIVE_SOURCE = /\.(swift|m|mm|c|cc|cpp|cxx|h|hh|hpp)$/i;
/** Frameworks in the app bundle that belong to NativeScript rather than to the app. */
const RUNTIME_FRAMEWORKS = ['NativeScript.framework', 'TKLiveSync.framework'];
/** Compile units outside the app's sources: SDKs, toolchains, and files the CLI or Xcode generate into the build. */
const NOT_APP_SOURCE = /^\/(System|usr\/(lib|include))\/|^\/Applications\/Xcode|\.sdk\/|\/Library\/Developer\/|\/DerivedSources\/|\/Target Support Files\/|\/platforms\/ios\/internal\//;
const SOURCES_MARKER = 'ns-devtools-sources:';
/**
 * Prints the source file of every compile unit in the app's own modules: the executable and the
 * frameworks in its bundle. Run through the `script` command because DAP has no request for it.
 */
const LIST_SOURCES_SCRIPT = [
  'import json',
  'target = lldb.debugger.GetSelectedTarget()',
  `skip = ${JSON.stringify(RUNTIME_FRAMEWORKS.map((name) => `/${name}/`))}`,
  "modules = [m for m in target.module_iter() if '.app/' in m.file.fullpath and not any(s in m.file.fullpath for s in skip)]",
  'files = {m.GetCompileUnitAtIndex(i).file.fullpath for m in modules for i in range(m.GetNumCompileUnits())}',
  `print(${JSON.stringify(SOURCES_MARKER)} + json.dumps(sorted(f for f in files if f)))`,
].join('; ');

/**
 * Attach arguments that give LLDB source lines for frames in prebuilt frameworks.
 * - `NS_DEVTOOLS_NATIVE_SYMBOLS`: directories (separated by `:`) searched for `.dSYM` bundles,
 *   e.g. the app's `platforms/ios/build/Debug-iphonesimulator`. Spotlight doesn't index build
 *   folders, so LLDB can't find them by UUID on its own; it skips any whose UUID doesn't match.
 * - `NS_DEVTOOLS_RUNTIME_SOURCES`: a checkout of the iOS runtime at the commit the framework was
 *   built from, which the CI paths in its dSYM are mapped onto.
 */
async function symbolArguments(): Promise<{ sourceMap?: string[][]; postRunCommands?: string[] }> {
  const args: { sourceMap?: string[][]; postRunCommands?: string[] } = {};
  const runtimeSources = process.env.NS_DEVTOOLS_RUNTIME_SOURCES;
  if (runtimeSources) args.sourceMap = [[RUNTIME_CI_ROOT, runtimeSources]];
  const dirs = (process.env.NS_DEVTOOLS_NATIVE_SYMBOLS ?? '').split(':').filter(Boolean);
  const dsyms = (await Promise.all(dirs.map((dir) => findDsyms(dir, DSYM_SEARCH_DEPTH)))).flat();
  if (dsyms.length) args.postRunCommands = dsyms.map((dsym) => `target symbols add ${JSON.stringify(dsym)}`);
  return args;
}

async function findDsyms(dir: string, depth: number): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name);
    if (entry.name.endsWith('.dSYM')) found.push(path);
    else if (depth > 0 && !entry.name.endsWith('.app')) found.push(...(await findDsyms(path, depth - 1)));
  }
  return found;
}

/**
 * Exposes LLDB, attached to an iOS simulator app, as a worker target that speaks just enough
 * CDP for the Sources panel: pause/resume/step, native call frames, scopes and variables, and
 * line breakpoints in native source files.
 */
export const lldbTargets: ExtraTargetProvider = async (targetId, send) => {
  const [platform, udid, bundleId] = targetId.split(':');
  if (platform !== 'ios-simulator' || !udid || !bundleId) return [];
  const target = new LldbTarget(send);
  try {
    await target.start(udid, bundleId);
  } catch (error) {
    target.close();
    throw error;
  }
  return [target];
};

async function simulatorAppPid(udid: string, bundleId: string): Promise<number | null> {
  const { stdout } = await run('xcrun', ['simctl', 'spawn', udid, 'launchctl', 'list']);
  for (const line of stdout.split('\n')) {
    const [pid, , label] = line.split('\t');
    if (label?.startsWith(`UIKitApplication:${bundleId}[`) && Number(pid) > 0) return Number(pid);
  }
  return null;
}

interface LineBreakpoint {
  path: string;
  line: number;
  dapId?: number;
  resolved?: { scriptId: string; lineNumber: number; columnNumber: number };
}

interface Script {
  scriptId: string;
  url: string;
  path?: string;
  instructionPointer?: string;
  disassembly?: string;
  instructionPointerLine?: number;
}

class LldbTarget implements ExtraTarget {
  readonly sessionId = randomUUID();
  /** Null while detached for a CPU profile. */
  private client: DapClient | null = null;
  private pid = 0;
  private readonly send: (message: CdpMessage) => void;
  private debuggerEnabled = false;
  private disposed = false;
  private stoppedThreadId: number | null = null;
  private mainThreadId: number | null = null;
  private lastPaused: CdpMessage | null = null;
  private scripts = new Map<string, Script>();
  private scriptsById = new Map<string, Script>();
  /** By CDP id. DAP replaces a file's whole set on every change, so each change resends the file's lines. */
  private lineBreakpoints = new Map<string, LineBreakpoint>();
  private functionBreakpoints = new Map<string, { name: string; dapId?: number }>();
  private breakpointSync: Promise<unknown> = Promise.resolve();
  private nextBreakpointId = 1;
  private queue: Promise<unknown> = Promise.resolve();
  private pauseRequested = false;
  private startupUntil = Number.POSITIVE_INFINITY;
  private closeListeners: ((reason: string) => void)[] = [];
  private suspended = false;
  /** Set while LLDB attaches again after a CPU profile; commands from the frontend wait for it. */
  private reattaching: Promise<void> | null = null;
  private resumedListeners: (() => void)[] = [];

  constructor(send: (message: CdpMessage) => void) {
    this.send = send;
  }

  get targetInfo() {
    return { targetId: `lldb:${this.pid}`, type: 'worker', title: 'Native (LLDB)', url: `lldb://pid/${this.pid}` };
  }

  onClose(listener: (reason: string) => void): void {
    this.closeListeners.push(listener);
  }

  async start(udid: string, bundleId: string): Promise<void> {
    const pid = await simulatorAppPid(udid, bundleId);
    if (!pid) throw new Error(`${bundleId} is not running`);
    this.pid = pid;
    await this.connect();
    void this.listAppSources();
  }

  private get dap(): DapClient {
    if (!this.client) throw new Error('The native debugger is detached while the CPU profiler records');
    return this.client;
  }

  private async connect(): Promise<void> {
    const started = Date.now();
    const { stdout } = await run('xcrun', ['-f', 'lldb-dap']);
    if (this.disposed) throw new Error('closed while attaching');
    const dap = new DapClient(stdout.trim());
    this.client = dap;
    // A client left behind by suspendForProfiling still sends its exit and its last events.
    dap.onEvent((event) => {
      if (this.client === dap) void this.onDapEvent(event);
    });
    dap.onExit(() => {
      if (this.client === dap) this.detachFromFrontend('lldb-dap exited');
    });
    await dap.call('initialize', {
      adapterID: 'lldb',
      clientID: 'nativescript-devtools',
      linesStartAt1: true,
      columnsStartAt1: true,
      pathFormat: 'path',
    });
    await dap.call('attach', { pid: this.pid, ...(await symbolArguments()) });
    await dap.call('configurationDone');
    // A stopped process also freezes the JS inspector, so any stop left over from the attach
    // is resumed; lldb-dap normally resumes after configurationDone and this is then a no-op.
    this.startupUntil = Date.now() + STARTUP_GRACE_MS;
    await dap.request('continue', { threadId: 0 });
    if (this.disposed) throw new Error('closed while attaching');
    const { threads } = await dap.call('threads');
    this.mainThreadId = threads[0]?.id ?? null;
    console.log(`[lldb] attached to pid ${this.pid} in ${Date.now() - started} ms`);
  }

  async suspendForProfiling(): Promise<void> {
    if (this.suspended || this.disposed) return;
    this.suspended = true;
    while (this.stoppedThreadId !== null && !this.disposed) await new Promise<void>((resolve) => this.resumedListeners.push(resolve));
    const dap = this.client;
    this.client = null;
    if (!dap || this.disposed) return;
    const started = Date.now();
    await Promise.race([dap.request('disconnect', { terminateDebuggee: false }), delay(DETACH_TIMEOUT_MS)]);
    dap.kill();
    console.log(`[lldb] detached from pid ${this.pid} for a CPU profile in ${Date.now() - started} ms`);
  }

  async resumeAfterProfiling(): Promise<void> {
    if (!this.suspended || this.disposed) return;
    this.suspended = false;
    this.reattaching = this.reattach();
    await this.reattaching;
    this.reattaching = null;
  }

  private async reattach(): Promise<void> {
    try {
      await this.connect();
    } catch (error) {
      this.detachFromFrontend(`could not attach again: ${(error as Error).message}`);
      return;
    }
    const paths = new Set([...this.lineBreakpoints.values()].map((breakpoint) => breakpoint.path));
    await Promise.all([...[...paths].map((path) => this.syncBreakpoints(path)), this.syncFunctionBreakpoints()]).catch((error: Error) =>
      console.log(`[lldb] could not restore breakpoints: ${error.message}`),
    );
  }

  /** Announces the app's own native sources, so they can get breakpoints before anything stops in them. */
  private async listAppSources(): Promise<void> {
    const started = Date.now();
    try {
      const body = await this.dap.call('evaluate', { expression: `\`script ${LIST_SOURCES_SCRIPT}`, context: 'repl' });
      const line = String(body.result ?? '')
        .split('\n')
        .find((candidate) => candidate.startsWith(SOURCES_MARKER));
      if (!line) throw new Error(String(body.result ?? 'no output'));
      const candidates = (JSON.parse(line.slice(SOURCES_MARKER.length)) as string[]).filter(
        (path) => NATIVE_SOURCE.test(path) && !NOT_APP_SOURCE.test(path),
      );
      const existing = await Promise.all(candidates.map((path) => access(path).then(() => path, () => null)));
      const paths = existing.filter((path): path is string => path !== null);
      for (const path of paths) this.scriptForPath(path);
      console.log(`[lldb] listed ${paths.length} app sources in ${Date.now() - started} ms`);
    } catch (error) {
      console.log(`[lldb] could not list app sources: ${(error as Error).message}`);
    }
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const listener of this.closeListeners) listener('closed');
    this.notifyResumed();
    const dap = this.client;
    this.client = null;
    if (!dap) return;
    // Never leave the app stopped: detach resumes it.
    void dap.request('disconnect', { terminateDebuggee: false }).finally(() => dap.kill());
  }

  private notifyResumed(): void {
    for (const resolve of this.resumedListeners.splice(0)) resolve();
  }

  handle(message: CdpMessage): void {
    void this.dispatch(message).then(
      (result) => this.reply(message, { result: result ?? {} }),
      (error: Error) =>
        this.reply(message, {
          error: { code: -32000, message: error.message },
        }),
    );
  }

  private async dispatch(message: CdpMessage): Promise<unknown> {
    if (this.reattaching) await this.reattaching;
    const params = message.params ?? {};
    switch (message.method) {
      case 'Runtime.enable':
        this.emit('Runtime.executionContextCreated', {
          context: {
            id: EXECUTION_CONTEXT_ID,
            origin: '',
            name: 'Native (LLDB)',
            uniqueId: `lldb-${this.pid}`,
            auxData: { isDefault: true },
          },
        });
        return {};
      case 'Debugger.enable':
        this.debuggerEnabled = true;
        for (const script of this.scripts.values()) this.emitScriptParsed(script);
        if (this.lastPaused) setTimeout(() => this.lastPaused && this.emit('Debugger.paused', this.lastPaused), 0);
        return { debuggerId: `lldb-${this.pid}` };
      case 'Debugger.pause': {
        this.pauseRequested = true;
        const threadId = this.mainThreadId ?? (await this.dap.call('threads')).threads[0].id;
        await this.dap.call('pause', { threadId });
        return {};
      }
      case 'Debugger.resume':
        await this.dap.call('continue', {
          threadId: this.stoppedThreadId ?? this.mainThreadId,
        });
        return {};
      case 'Debugger.stepOver':
        await this.dap.call('next', { threadId: this.stoppedThreadId });
        return {};
      case 'Debugger.stepInto':
        await this.dap.call('stepIn', { threadId: this.stoppedThreadId });
        return {};
      case 'Debugger.stepOut':
        await this.dap.call('stepOut', { threadId: this.stoppedThreadId });
        return {};
      case 'Debugger.getScriptSource':
        return { scriptSource: await this.scriptSource(params.scriptId) };
      case 'Debugger.setBreakpointByUrl':
        return this.setBreakpointByUrl(params);
      case 'Debugger.removeBreakpoint':
        return this.removeBreakpoint(params.breakpointId);
      case 'Debugger.evaluateOnCallFrame':
        return this.evaluate(params.expression, Number(params.callFrameId));
      case 'Runtime.evaluate':
        return this.evaluate(params.expression, undefined);
      case 'Runtime.getProperties':
        return this.getProperties(String(params.objectId));
      default:
        return {};
    }
  }

  private async onDapEvent(event: DapMessage): Promise<void> {
    switch (event.event) {
      case 'breakpoint':
        if (event.body?.reason === 'changed' || event.body?.reason === 'new') this.onDapBreakpoint(event.body.breakpoint);
        return;
      case 'stopped':
        if (!this.pauseRequested && Date.now() < this.startupUntil && !USER_STOP_REASONS.has(event.body.reason)) {
          void this.dap.request('continue', { threadId: event.body.threadId });
          return;
        }
        console.log(`[lldb] stopped: ${event.body.reason} ${event.body.description ?? ''}`);
        this.pauseRequested = false;
        this.stoppedThreadId = event.body.threadId ?? this.mainThreadId;
        this.lastPaused = await this.pausedParams(this.stoppedThreadId!, event.body.reason, this.hitBreakpoints(event.body));
        if (this.debuggerEnabled && this.lastPaused) this.emit('Debugger.paused', this.lastPaused);
        return;
      case 'continued':
        this.stoppedThreadId = null;
        this.lastPaused = null;
        this.emit('Debugger.resumed', {});
        this.notifyResumed();
        return;
      case 'exited':
      case 'terminated':
        this.detachFromFrontend(event.event);
        return;
      default:
    }
  }

  private async pausedParams(threadId: number, reason: string, hitBreakpoints: string[]): Promise<CdpMessage> {
    const { stackFrames } = await this.dap.call('stackTrace', {
      threadId,
      levels: MAX_FRAMES,
    });
    const callFrames = await Promise.all(
      (stackFrames as any[]).map(async (frame) => {
        const script = this.scriptForFrame(frame);
        const line = script.path ? Math.max(0, (frame.line || 1) - 1) : await this.disassemblyLine(script);
        return {
          callFrameId: String(frame.id),
          functionName: frame.name,
          location: {
            scriptId: script.scriptId,
            lineNumber: line,
            columnNumber: script.path ? Math.max(0, (frame.column || 1) - 1) : 0,
          },
          url: script.url,
          // lldb-dap hands out the same scope references for every frame, bound to the frame of
          // the latest `scopes` request, so scopes are resolved per frame when they're expanded.
          scopeChain: [
            {
              type: 'local',
              name: 'Locals',
              object: {
                type: 'object',
                className: 'Object',
                description: 'Locals',
                objectId: `scope:${frame.id}:Locals`,
              },
            },
            {
              type: 'block',
              name: 'Registers',
              object: {
                type: 'object',
                className: 'Object',
                description: 'Registers',
                objectId: `scope:${frame.id}:Registers`,
              },
            },
          ],
          this: { type: 'undefined' },
        };
      }),
    );
    return {
      callFrames,
      reason: 'other',
      data: { lldbReason: reason },
      hitBreakpoints,
    };
  }

  /**
   * Frames with line info map to their source file. The rest get a disassembly script around
   * their instruction pointer, since DevTools needs a script for every frame location.
   */
  private scriptForFrame(frame: any): Script {
    const path: string | undefined = frame.source?.path;
    if (path) return this.scriptForPath(path);
    const key = `asm:${frame.instructionPointerReference}`;
    return (
      this.scripts.get(key) ??
      this.addScript(key, {
        url: `lldb://disassembly/${encodeURIComponent(frame.name)}@${frame.instructionPointerReference}`,
        instructionPointer: frame.instructionPointerReference,
      })
    );
  }

  private scriptForPath(path: string): Script {
    return this.scripts.get(path) ?? this.addScript(path, { url: `file://${path}`, path });
  }

  private addScript(key: string, fields: Omit<Script, 'scriptId'>): Script {
    const script: Script = { scriptId: `lldb-${this.scripts.size + 1}`, ...fields };
    this.scripts.set(key, script);
    this.scriptsById.set(script.scriptId, script);
    if (this.debuggerEnabled) this.emitScriptParsed(script);
    return script;
  }

  /** Disassembles around the frame's instruction pointer and returns the pointer's line. */
  private async disassemblyLine(script: Script): Promise<number> {
    if (script.instructionPointerLine !== undefined) return script.instructionPointerLine;
    const body = await this.dap
      .call('disassemble', {
        memoryReference: script.instructionPointer,
        instructionOffset: -DISASSEMBLY_CONTEXT,
        instructionCount: DISASSEMBLY_CONTEXT * 2,
        resolveSymbols: true,
      })
      .catch(() => null);
    const instructions = (body?.instructions ?? []) as any[];
    const target = BigInt(script.instructionPointer!);
    const index = instructions.findIndex((instruction) => BigInt(instruction.address) === target);
    script.disassembly = instructions.length
      ? instructions.map((i) => `${i.address}  ${i.instruction}${i.symbol ? `    ; ${i.symbol}` : ''}`).join('\n')
      : undefined;
    script.instructionPointerLine = Math.max(0, index);
    return script.instructionPointerLine;
  }

  private emitScriptParsed(script: Script): void {
    this.emit('Debugger.scriptParsed', {
      scriptId: script.scriptId,
      url: script.url,
      startLine: 0,
      startColumn: 0,
      endLine: 100000,
      endColumn: 0,
      executionContextId: EXECUTION_CONTEXT_ID,
      hash: script.scriptId,
      isModule: false,
      hasSourceURL: false,
      scriptLanguage: 'JavaScript',
    });
  }

  private async scriptSource(scriptId: string): Promise<string> {
    const script = this.scriptsById.get(scriptId);
    if (!script) throw new Error(`No script ${scriptId}`);
    if (script.path) return readFile(script.path, 'utf8').catch(() => `// ${script.path} is not readable on this machine`);
    if (script.instructionPointer) {
      await this.disassemblyLine(script);
      if (script.disassembly) return script.disassembly;
    }
    return '// No source or disassembly for this frame.\n';
  }

  private async setBreakpointByUrl(params: any): Promise<unknown> {
    const breakpointId = `lldb-bp-${this.nextBreakpointId++}`;
    const path = this.pathForUrl(params.url);
    // The frontend sets every breakpoint on every target, so JS files arrive here too.
    if (!path || !NATIVE_SOURCE.test(path)) return { breakpointId, locations: [] };
    const breakpoint: LineBreakpoint = { path, line: params.lineNumber + 1 };
    this.lineBreakpoints.set(breakpointId, breakpoint);
    await this.syncBreakpoints(path, breakpointId);
    return { breakpointId, locations: breakpoint.resolved ? [breakpoint.resolved] : [] };
  }

  private pathForUrl(url: string | undefined): string | null {
    if (!url) return null;
    for (const script of this.scripts.values()) if (script.url === url && script.path) return script.path;
    return url.startsWith('file://') ? decodeURIComponent(url.slice('file://'.length)) : null;
  }

  private async removeBreakpoint(breakpointId: string): Promise<unknown> {
    const breakpoint = this.lineBreakpoints.get(breakpointId);
    if (breakpoint) {
      this.lineBreakpoints.delete(breakpointId);
      await this.syncBreakpoints(breakpoint.path);
    }
    if (this.functionBreakpoints.delete(breakpointId)) await this.syncFunctionBreakpoints();
    return {};
  }

  /** Symbolic breakpoints, e.g. `-[UIViewController viewDidLoad]`, for callers outside the frontend. */
  async setFunctionBreakpoint(name: string): Promise<string> {
    const breakpointId = `lldb-fbp-${this.nextBreakpointId++}`;
    this.functionBreakpoints.set(breakpointId, { name });
    await this.syncFunctionBreakpoints();
    return breakpointId;
  }

  /** `added` gets its location in the reply to `setBreakpointByUrl`; the others through `breakpointResolved`. */
  private syncBreakpoints(path: string, added?: string): Promise<void> {
    return this.serializeSync(async () => {
      // While detached, resumeAfterProfiling sends them.
      if (!this.client) return;
      const entries = [...this.lineBreakpoints].filter(([, breakpoint]) => breakpoint.path === path);
      const body = await this.dap.call('setBreakpoints', {
        source: { path },
        breakpoints: entries.map(([, breakpoint]) => ({ line: breakpoint.line })),
      });
      // lldb-dap answers in request order, and gives lines that share a location the same id.
      entries.forEach(([breakpointId, breakpoint], index) => {
        const dapBreakpoint = body.breakpoints?.[index];
        breakpoint.dapId = dapBreakpoint?.id;
        if (dapBreakpoint) this.resolve(breakpointId, breakpoint, dapBreakpoint, breakpointId !== added);
      });
    });
  }

  private syncFunctionBreakpoints(): Promise<void> {
    return this.serializeSync(async () => {
      if (!this.client) return;
      const entries = [...this.functionBreakpoints.values()];
      const body = await this.dap.call('setFunctionBreakpoints', {
        breakpoints: entries.map(({ name }) => ({ name })),
      });
      entries.forEach((entry, index) => (entry.dapId = body.breakpoints?.[index]?.id));
    });
  }

  private serializeSync(task: () => Promise<void>): Promise<void> {
    const result = this.breakpointSync.then(task, task);
    this.breakpointSync = result.catch(() => undefined);
    return result;
  }

  /** Breakpoints that LLDB binds or moves later, e.g. once their module loads. */
  private onDapBreakpoint(dapBreakpoint: any): void {
    for (const [breakpointId, breakpoint] of this.lineBreakpoints) {
      if (breakpoint.dapId === dapBreakpoint?.id) this.resolve(breakpointId, breakpoint, dapBreakpoint, true);
    }
  }

  private resolve(breakpointId: string, breakpoint: LineBreakpoint, dapBreakpoint: any, announce: boolean): void {
    if (!dapBreakpoint.verified) return;
    // A location without line info (line 0) still stops on the requested line.
    const line = dapBreakpoint.line > 0 ? dapBreakpoint.line : breakpoint.line;
    const location = { scriptId: this.scriptForPath(breakpoint.path).scriptId, lineNumber: line - 1, columnNumber: 0 };
    const previous = breakpoint.resolved;
    breakpoint.resolved = location;
    if (announce && (previous?.lineNumber !== location.lineNumber || previous?.scriptId !== location.scriptId))
      this.emit('Debugger.breakpointResolved', { breakpointId, location });
  }

  private hitBreakpoints(stopped: any): string[] {
    const dapIds = new Set<number>(
      stopped.hitBreakpointIds ?? [Number(String(stopped.description ?? '').match(/^breakpoint (\d+)\./)?.[1])].filter(Boolean),
    );
    if (!dapIds.size) return [];
    const hits: string[] = [];
    for (const [breakpointId, breakpoint] of this.lineBreakpoints) if (dapIds.has(breakpoint.dapId!)) hits.push(breakpointId);
    for (const [breakpointId, breakpoint] of this.functionBreakpoints) if (dapIds.has(breakpoint.dapId!)) hits.push(breakpointId);
    return hits;
  }

  private async evaluate(expression: string, frameId: number | undefined): Promise<unknown> {
    // `Runtime.evaluate` from the Console can name a symbolic breakpoint: `b <symbol>`.
    const symbolic = expression.match(/^b\s+(.+)$/);
    if (symbolic && frameId === undefined) {
      const id = await this.setFunctionBreakpoint(symbolic[1].trim());
      return {
        result: {
          type: 'string',
          value: `breakpoint ${id} on ${symbolic[1].trim()}`,
        },
      };
    }
    try {
      const body = await this.dap.call('evaluate', {
        expression,
        frameId,
        context: 'repl',
      });
      return {
        result: this.remoteObject(body.type, body.result, body.variablesReference),
      };
    } catch (error) {
      return {
        result: {
          type: 'object',
          subtype: 'error',
          className: 'Error',
          description: (error as Error).message,
        },
        exceptionDetails: {
          exceptionId: 1,
          text: (error as Error).message,
          lineNumber: 0,
          columnNumber: 0,
        },
      };
    }
  }

  private async getProperties(objectId: string): Promise<unknown> {
    const scope = objectId.match(/^scope:(\d+):(\w+)$/);
    const variables = scope
      ? await this.exclusive(async () => {
          const { scopes } = await this.dap.call('scopes', {
            frameId: Number(scope[1]),
          });
          const match = (scopes as any[]).find((candidate) => candidate.name === scope[2]);
          return match
            ? (
                await this.dap.call('variables', {
                  variablesReference: match.variablesReference,
                })
              ).variables
            : [];
        })
      : Number(objectId.match(/^var:(\d+)$/)?.[1])
        ? (
            await this.dap.call('variables', {
              variablesReference: Number(objectId.slice(4)),
            })
          ).variables
        : [];
    return {
      result: (variables as any[]).map((variable) => ({
        name: variable.name,
        value: this.remoteObject(variable.type, variable.value, variable.variablesReference),
        configurable: false,
        enumerable: true,
        writable: false,
        isOwn: true,
      })),
    };
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Native values aren't JS values; everything is shown by its LLDB summary. */
  private remoteObject(type: string | undefined, value: string, variablesReference: number): unknown {
    if (variablesReference > 0) {
      return {
        type: 'object',
        className: type ?? 'native',
        description: value || type || '',
        objectId: `var:${variablesReference}`,
      };
    }
    if (/^-?\d+(\.\d+)?$/.test(value)) return { type: 'number', value: Number(value), description: value };
    return { type: 'symbol', description: type ? `${value}` : value };
  }

  private detachFromFrontend(reason: string): void {
    if (this.disposed) return;
    this.disposed = true;
    console.log(`[lldb] detached from pid ${this.pid}: ${reason}`);
    for (const listener of this.closeListeners) listener(reason);
    this.notifyResumed();
    this.client?.kill();
    this.client = null;
  }

  private emit(method: string, params: unknown): void {
    if (this.disposed) return;
    this.send({ method, params, sessionId: this.sessionId });
  }

  private reply(request: CdpMessage, body: { result: unknown } | { error: { code: number; message: string } }): void {
    if (request.id === undefined) return;
    this.send({ id: request.id, sessionId: this.sessionId, ...body });
  }
}
