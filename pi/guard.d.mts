type Item = Readonly<{ id: string; text: string }>;
type Destination = { provider: string; id: string; api: string; baseUrl: string };
type Batch<M> = { model: M; items: readonly Item[] };

/**
 * Capture once before asynchronous work. Reuse this guard for every attempt.
 * Supply only explicit profile entries as configured ("provider/id"), never defaults.
 * Use opaque local IDs, not filenames or user data. Include all dynamic outbound text.
 * Dispatch immediately from the callback arguments, forwarding signal. Await the
 * full response (e.g. stream.result()) inside the callback: the lease ends on return.
 * Never queue the payload, retry inside the callback or fall back to raw on failure.
 * mode is a snapshot. Check isCurrent() before using results after other awaits.
 */
export declare function guardV1(
  pi: { getCommands(): readonly { name: string; source: string }[] },
  ctx: { readonly sessionManager: { getSessionId(): string }; readonly signal?: AbortSignal | undefined },
  signal?: AbortSignal,
): {
  readonly mode: 'absent' | 'off' | 'on' | 'locked' | 'blocked';
  isCurrent(): boolean;
  /** Only records direct Off → replacement. Check the actual child separately. */
  endedOff(reason: 'new' | 'fork'): boolean;
  run<M extends Destination, T>(
    request: Batch<M> & { configured?: string | undefined },
    dispatch: (attempt: Batch<M> & { signal: AbortSignal }) => T | Promise<T>,
  ): Promise<{ status: 'sent'; value: T } | { status: 'blocked' }>;
};
