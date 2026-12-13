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
}

export type ExtraTargetProvider = (targetId: string, send: (message: Record<string, unknown>) => void) => Promise<ExtraTarget[]>;
