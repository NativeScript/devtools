/**
 * A target the proxy serves next to the app's page target in the same DevTools window, such as
 * the app's JVM. TabSession attaches it under the tab and routes its session's commands to it.
 */
export interface ExtraTarget {
  readonly sessionId: string;
  readonly targetInfo: { targetId: string; type: string; title: string; url: string };
  /** Handles a command for `sessionId`; replies and events go through the `send` it was created with. */
  handle(message: { id?: number; method?: string; params?: unknown; sessionId?: string }): void;
  onClose(listener: (reason: string) => void): void;
  close(): void;
  /**
   * For debuggers that stop the app on every signal it receives, such as LLDB on Darwin: V8's CPU
   * profiler sends one per sample, which leaves the app stopped most of the time. Called before a
   * recording starts; resolves once the debugger lets go of the app. If the app is paused at a
   * native stop, it waits for that stop to be resumed first. The target stays attached to the
   * frontend meanwhile.
   */
  suspendForProfiling?(): Promise<void>;
  /** Called once no recording runs any more; takes the app back, with every breakpoint. */
  resumeAfterProfiling?(): Promise<void>;
}

export type ExtraTargetProvider = (targetId: string, send: (message: Record<string, unknown>) => void) => Promise<ExtraTarget[]>;
