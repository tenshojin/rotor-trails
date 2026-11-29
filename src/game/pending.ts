/** Optional artwork and scene assembly can wait on third-party image loaders.
 * Only lack of progress while the tab is visible should exhaust this budget. */
export function watchLoadIdle(ms: number, onIdle: () => void): { progress(): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = true;
  const progress = (): void => {
    clearTimeout(timer);
    if (active && !document.hidden) timer = setTimeout(onIdle, ms);
  };
  document.addEventListener('visibilitychange', progress);
  progress();
  return { progress, stop() {
    active = false;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', progress);
  } };
}

/** Bound a startup/GPU wait and stop waiting when its owning app is disposed. */
export async function waitForOperation<T>(work: Promise<T>, signal: AbortSignal, timeoutMs: number, label: string): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    throw new Error('游戏实例已停止');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  let visibility: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(new Error('游戏实例已停止'));
    signal.addEventListener('abort', abort, { once: true });
    let remaining = timeoutMs;
    let armedAt = 0;
    visibility = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        remaining -= Math.max(0, performance.now() - armedAt);
        timer = undefined;
      }
      if (typeof document !== 'undefined' && document.hidden) return;
      armedAt = performance.now();
      timer = setTimeout(() => reject(new Error(`${label}超时，请重试或降低画质`)), Math.max(0, remaining));
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', visibility);
    visibility();
  });
  try {
    // race also observes a late rejection from work after cancellation/timeout.
    return await Promise.race([work, interrupted]);
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener('abort', abort);
    if (visibility && typeof document !== 'undefined') document.removeEventListener('visibilitychange', visibility);
  }
}
