export interface CdpEvent {
  method: string;
  params?: unknown;
}

/**
 * The events V8 reports once per connection: execution contexts, parsed scripts and the current
 * pause. A client that enables `Runtime` or `Debugger` after another client did gets no events
 * from V8 for them, so they are replayed from here.
 */
export class SessionState {
  private contexts = new Map<string, CdpEvent>();
  private scripts = new Map<string, CdpEvent>();
  private paused: CdpEvent | null = null;

  observe(event: CdpEvent): void {
    const params = (event.params ?? {}) as Record<string, any>;
    switch (event.method) {
      case 'Runtime.executionContextCreated':
        this.contexts.set(String(params.context?.uniqueId ?? params.context?.id), event);
        break;
      case 'Runtime.executionContextDestroyed':
        this.contexts.delete(String(params.executionContextUniqueId ?? params.executionContextId));
        break;
      case 'Runtime.executionContextsCleared':
        this.contexts.clear();
        break;
      case 'Debugger.scriptParsed':
      case 'Debugger.scriptFailedToParse':
        this.scripts.set(String(params.scriptId), event);
        break;
      case 'Debugger.paused':
        this.paused = event;
        break;
      case 'Debugger.resumed':
        this.paused = null;
        break;
    }
  }

  /** The app no longer reports the domain, and will report it afresh when it is enabled again. */
  forget(domain: string): void {
    if (domain === 'Runtime') this.contexts.clear();
    if (domain === 'Debugger') {
      this.scripts.clear();
      this.paused = null;
    }
  }

  replay(domain: string): CdpEvent[] {
    if (domain === 'Runtime') return [...this.contexts.values()];
    if (domain === 'Debugger') return [...this.scripts.values(), ...(this.paused ? [this.paused] : [])];
    return [];
  }

  /** Breakpoint ids the app is paused on, if it is paused. */
  pausedOn(): string[] {
    return ((this.paused?.params as { hitBreakpoints?: string[] } | undefined)?.hitBreakpoints ?? []).map(String);
  }
}
