import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run } from '../exec.ts';
import { DapClient, type DapMessage } from './dap-client.ts';

interface CdpMessage {
  id?: number;
  method?: string;
  params?: any;
  sessionId?: string;
  [key: string]: unknown;
}

export interface ExtraTarget {
  readonly sessionId: string;
  readonly active: boolean;
  handle(message: CdpMessage): void;
  dispose(): void;
}

const EXECUTION_CONTEXT_ID = 1;
const MAX_FRAMES = 40;
const STARTUP_GRACE_MS = 3000;
const USER_STOP_REASONS = new Set(['breakpoint', 'function breakpoint', 'step', 'pause', 'entry']);
/** Instructions shown before the instruction pointer in a disassembly script. */
const DISASSEMBLY_CONTEXT = 24;
/** Where NativeScript's CI checks out the iOS runtime; its dSYM records source paths under it. */
const RUNTIME_CI_ROOT = '/Users/runner/work/ios/ios';
const DSYM_SEARCH_DEPTH = 4;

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
 * line breakpoints in native source files. Opt-in through `NS_DEVTOOLS_NATIVE_DEBUG=1`.
 */
export function createNativeDebugTarget(targetId: string, send: (message: CdpMessage) => void): ExtraTarget | null {
  if (process.env.NS_DEVTOOLS_NATIVE_DEBUG !== '1') return null;
  const [platform, udid, bundleId] = targetId.split(':');
  if (platform !== 'ios-simulator' || !udid || !bundleId) return null;
  const target = new LldbTarget(send);
  void target.start(udid, bundleId).catch((error: Error) => {
    console.log(`[lldb] ${targetId}: not attached (${error.message})`);
    target.dispose();
  });
  return target;
}

async function simulatorAppPid(udid: string, bundleId: string): Promise<number | null> {
  const { stdout } = await run('xcrun', ['simctl', 'spawn', udid, 'launchctl', 'list']);
  for (const line of stdout.split('\n')) {
    const [pid, , label] = line.split('\t');
    if (label?.startsWith(`UIKitApplication:${bundleId}[`) && Number(pid) > 0) return Number(pid);
  }
  return null;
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
  private dap!: DapClient;
  private pid = 0;
  private readonly send: (message: CdpMessage) => void;
  private debuggerEnabled = false;
  private disposed = false;
  private stoppedThreadId: number | null = null;
  private mainThreadId: number | null = null;
  private lastPaused: CdpMessage | null = null;
  private scripts = new Map<string, Script>();
  private scriptsById = new Map<string, Script>();
  /** Breakpoint lines per source path; DAP replaces a file's whole set on every change. */
  private breakpoints = new Map<string, Map<string, number>>();
  private functionBreakpoints = new Map<string, string>();
  private nextBreakpointId = 1;
  private queue: Promise<unknown> = Promise.resolve();
  private pauseRequested = false;
  private startupUntil = Number.POSITIVE_INFINITY;

  constructor(send: (message: CdpMessage) => void) {
    this.send = send;
  }

  get active(): boolean {
    return !this.disposed;
  }

  async start(udid: string, bundleId: string): Promise<void> {
    const pid = await simulatorAppPid(udid, bundleId);
    if (!pid) throw new Error(`${bundleId} is not running`);
    this.pid = pid;
    const { stdout } = await run('xcrun', ['-f', 'lldb-dap']);
    if (this.disposed) return;
    this.dap = new DapClient(stdout.trim());
    this.dap.onEvent((event) => void this.onDapEvent(event));
    this.dap.onExit(() => this.detachFromFrontend('lldb-dap exited'));
    await this.dap.call('initialize', {
      adapterID: 'lldb',
      clientID: 'nativescript-devtools',
      linesStartAt1: true,
      columnsStartAt1: true,
      pathFormat: 'path',
    });
    await this.dap.call('attach', { pid: this.pid, ...(await symbolArguments()) });
    await this.dap.call('configurationDone');
    // A stopped process also freezes the JS inspector, so any stop left over from the attach
    // is resumed; lldb-dap normally resumes after configurationDone and this is then a no-op.
    this.startupUntil = Date.now() + STARTUP_GRACE_MS;
    await this.dap.request('continue', { threadId: 0 });
    if (this.disposed) {
      this.disposed = false;
      this.dispose();
      return;
    }
    const { threads } = await this.dap.call('threads');
    this.mainThreadId = threads[0]?.id ?? null;
    this.send({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: this.sessionId,
        targetInfo: {
          targetId: `lldb:${this.pid}`,
          type: 'worker',
          title: 'Native (LLDB)',
          url: `lldb://pid/${this.pid}`,
          attached: true,
          canAccessOpener: false,
        },
        waitingForDebugger: false,
      },
    });
    console.log(`[lldb] attached to pid ${this.pid}`);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (!this.dap) return;
    // Never leave the app stopped: detach resumes it.
    void this.dap.request('disconnect', { terminateDebuggee: false }).finally(() => this.dap.kill());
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
      case 'stopped':
        if (!this.pauseRequested && Date.now() < this.startupUntil && !USER_STOP_REASONS.has(event.body.reason)) {
          void this.dap.request('continue', { threadId: event.body.threadId });
          return;
        }
        console.log(`[lldb] stopped: ${event.body.reason} ${event.body.description ?? ''}`);
        this.pauseRequested = false;
        this.stoppedThreadId = event.body.threadId ?? this.mainThreadId;
        this.lastPaused = await this.pausedParams(this.stoppedThreadId!, event.body.reason);
        if (this.debuggerEnabled && this.lastPaused) this.emit('Debugger.paused', this.lastPaused);
        return;
      case 'continued':
        this.stoppedThreadId = null;
        this.lastPaused = null;
        this.emit('Debugger.resumed', {});
        return;
      case 'exited':
      case 'terminated':
        this.detachFromFrontend(event.event);
        return;
      default:
    }
  }

  private async pausedParams(threadId: number, reason: string): Promise<CdpMessage> {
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
      hitBreakpoints: [],
    };
  }

  /**
   * Frames with line info map to their source file. The rest get a disassembly script around
   * their instruction pointer, since DevTools needs a script for every frame location.
   */
  private scriptForFrame(frame: any): Script {
    const path: string | undefined = frame.source?.path;
    const key = path ?? `asm:${frame.instructionPointerReference}`;
    let script = this.scripts.get(key);
    if (!script) {
      script = {
        scriptId: `lldb-${this.scripts.size + 1}`,
        url: path ? `file://${path}` : `lldb://disassembly/${encodeURIComponent(frame.name)}@${frame.instructionPointerReference}`,
        path,
        instructionPointer: path ? undefined : frame.instructionPointerReference,
      };
      this.scripts.set(key, script);
      this.scriptsById.set(script.scriptId, script);
      if (this.debuggerEnabled) this.emitScriptParsed(script);
    }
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
    const url: string | undefined = params.url;
    if (!url?.startsWith('file://')) throw new Error('Native breakpoints need a file:// URL');
    const path = decodeURIComponent(url.slice('file://'.length));
    const breakpointId = `lldb-bp-${this.nextBreakpointId++}`;
    const lines = this.breakpoints.get(path) ?? new Map<string, number>();
    lines.set(breakpointId, params.lineNumber + 1);
    this.breakpoints.set(path, lines);
    await this.syncBreakpoints(path);
    return { breakpointId, locations: [] };
  }

  private async removeBreakpoint(breakpointId: string): Promise<unknown> {
    for (const [path, lines] of this.breakpoints) {
      if (lines.delete(breakpointId)) await this.syncBreakpoints(path);
    }
    if (this.functionBreakpoints.delete(breakpointId)) await this.syncFunctionBreakpoints();
    return {};
  }

  /** Symbolic breakpoints, e.g. `-[UIViewController viewDidLoad]`, for callers outside the frontend. */
  async setFunctionBreakpoint(name: string): Promise<string> {
    const breakpointId = `lldb-fbp-${this.nextBreakpointId++}`;
    this.functionBreakpoints.set(breakpointId, name);
    await this.syncFunctionBreakpoints();
    return breakpointId;
  }

  private async syncBreakpoints(path: string): Promise<void> {
    const lines = [...(this.breakpoints.get(path)?.values() ?? [])];
    await this.dap.call('setBreakpoints', {
      source: { path },
      breakpoints: lines.map((line) => ({ line })),
    });
  }

  private async syncFunctionBreakpoints(): Promise<void> {
    await this.dap.call('setFunctionBreakpoints', {
      breakpoints: [...this.functionBreakpoints.values()].map((name) => ({
        name,
      })),
    });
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
    this.send({
      method: 'Target.detachedFromTarget',
      params: { sessionId: this.sessionId, targetId: `lldb:${this.pid}` },
    });
    this.dap.kill();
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
