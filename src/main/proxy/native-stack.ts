/** A frame of `Runtime.StackTrace`, as DevTools shows async stack segments. */
export interface StackFrame {
  functionName: string;
  scriptId: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
}

export interface NativeStack {
  description: string;
  callFrames: StackFrame[];
}

const MAX_FRAMES = 64;

/**
 * Evaluated on the paused JS frame, on the thread that paused: the Java stack on Android
 * (only Java frames, so the debugger's native message loop doesn't show), the symbolicated
 * native stack on iOS.
 */
export const NATIVE_STACK_EXPRESSION = `(() => {
  if (typeof java !== 'undefined' && typeof android !== 'undefined') {
    const trace = java.lang.Thread.currentThread().getStackTrace();
    const frames = [];
    for (let i = 0; i < trace.length; i++) {
      const e = trace[i];
      frames.push([String(e.getClassName()), String(e.getMethodName()), String(e.getFileName()), e.getLineNumber()]);
    }
    return { platform: 'android', frames };
  }
  if (typeof NSThread !== 'undefined') {
    const symbols = NSThread.callStackSymbols;
    const frames = [];
    for (let i = 0; i < symbols.count; i++) frames.push(String(symbols.objectAtIndex(i)));
    return { platform: 'ios', frames };
  }
  return null;
})()`;

type JavaFrame = [className: string, methodName: string, fileName: string, lineNumber: number];

export function toNativeStack(value: unknown): NativeStack | null {
  const result = value as { platform?: string; frames?: unknown[] } | null;
  if (!result || !Array.isArray(result.frames)) return null;
  if (result.platform === 'android') return javaStack(result.frames as JavaFrame[]);
  if (result.platform === 'ios') return iosStack(result.frames as string[]);
  return null;
}

function javaStack(frames: JavaFrame[]): NativeStack | null {
  const callFrames = frames
    .filter(([className, methodName]) => !(className === 'dalvik.system.VMStack' || (className === 'java.lang.Thread' && methodName === 'getStackTrace')))
    .slice(0, MAX_FRAMES)
    .map(([className, methodName, fileName, lineNumber]) => ({
      functionName: `${className}.${methodName}`,
      scriptId: '',
      url: fileName && fileName !== 'null' ? `java:///${className.split('.').slice(0, -1).join('/')}/${fileName}` : '',
      lineNumber: Math.max(0, lineNumber - 1),
      columnNumber: 0,
    }));
  return callFrames.length ? { description: 'Java', callFrames } : null;
}

/**
 * `callStackSymbols` lines look like `12  UIKitCore  0x0000000184a2c1f0 -[UIApplication sendEvent:] + 300`.
 * The NativeScript framework ships without local symbols, so its frames (V8, the inspector's
 * pause loop, this evaluation) would show misleading names: each run of them becomes one marker.
 * Frames above the first runtime frame are `callStackSymbols` itself.
 */
function iosStack(lines: string[]): NativeStack | null {
  const parsed = lines.map((line) => {
    const match = /^\s*\d+\s+(\S+)\s+0x[0-9a-f]+\s+(.*?)(?:\s+\+\s+\d+)?$/i.exec(line);
    return match ? { module: match[1], symbol: match[2] } : { module: '', symbol: line.trim() };
  });
  const first = parsed.findIndex(({ module }) => module === 'NativeScript');
  const callFrames: StackFrame[] = [];
  let inRuntime = false;
  for (const { module, symbol } of first >= 0 ? parsed.slice(first) : parsed) {
    if (module === 'NativeScript') {
      if (!inRuntime) callFrames.push(frame('(NativeScript runtime)'));
      inRuntime = true;
      continue;
    }
    inRuntime = false;
    if (!/^0x[0-9a-f]+$/i.test(symbol)) callFrames.push(frame(module ? `${symbol} (${module})` : symbol));
  }
  // The first marker is the pause loop and this evaluation, above the paused code's caller.
  if (callFrames[0]?.functionName === '(NativeScript runtime)') callFrames.shift();
  return callFrames.length ? { description: 'Native', callFrames: callFrames.slice(0, MAX_FRAMES) } : null;
}

function frame(functionName: string): StackFrame {
  return { functionName, scriptId: '', url: '', lineNumber: 0, columnNumber: 0 };
}
