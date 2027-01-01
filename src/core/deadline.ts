export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

export class OperationTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`调用超时（${timeoutMs}ms）`);
  }
}

// 同时中断支持 signal 的 I/O，并让队列可以脱离忽略取消信号的第三方调用。
export async function withDeadline<T>(
  parent: AbortSignal | undefined,
  timeoutMs: number,
  execute: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  parent?.throwIfAborted();
  if (timeoutMs <= 0) throw new OperationTimeoutError(timeoutMs);
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort(parent?.reason);
  const timer = setTimeout(() => controller.abort(new OperationTimeoutError(timeoutMs)), timeoutMs);
  parent?.addEventListener("abort", cancel, { once: true });
  let onAbort: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([interrupted, execute(signal)]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", cancel);
    signal.removeEventListener("abort", onAbort);
  }
}
