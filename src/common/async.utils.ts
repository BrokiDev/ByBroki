/**
 * Normalizes anything thrown (Error, string, plain object, etc.)
 * into a real Error with a useful message.
 */
export function toError(err: unknown): Error {
  if (err instanceof Error) return err;
  if (typeof err === 'string') return new Error(err);
  if (err && typeof err === 'object') {
    const o = err as Record<string, unknown>;
    // Binance error shape: { code, msg }
    if ('code' in o && 'msg' in o) {
      const wrapped = new Error(
        `Binance error code=${o.code ?? '?'} msg=${o.msg ?? '?'}`,
      );
      (wrapped as Error & { raw?: unknown }).raw = err;
      return wrapped;
    }
    try {
      return new Error(JSON.stringify(err));
    } catch {
      return new Error(Object.prototype.toString.call(err));
    }
  }
  return new Error(String(err));
}

/**
 * Awaits the given promise and returns [error, value] tuple.
 * Avoids try/catch noise everywhere and helps with strict async error handling.
 */
export async function safeAwait<T>(
  promise: Promise<T>,
): Promise<[Error | null, T | null]> {
  try {
    const value = await promise;
    return [null, value];
  } catch (err) {
    return [toError(err), null];
  }
}

/**
 * Sleep helper.
 */
export const sleep = (ms: number): Promise<void> =>
  new Promise((res) => setTimeout(res, ms));

/**
 * Retries an async fn with exponential backoff. Designed for Binance rate limits
 * (HTTP 429 / code -1003) and transient network errors. HTTP 418 (IP ban) is NOT retried.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { retries?: number; baseDelayMs?: number; label?: string } = {},
): Promise<T> {
  const retries = opts.retries ?? 4;
  const baseDelay = opts.baseDelayMs ?? 500;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const e = toError(err);
      const msg = e.message;
      const isRateLimit = /rate limit|code=-1003|HTTP 429|too many requests/i.test(msg);
      const isNetwork =
        /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|TimeoutError|HTTP 50[234]|code=-1001/i.test(
          msg,
        );
      if (attempt === retries || (!isRateLimit && !isNetwork)) {
        throw e;
      }
      const delay = baseDelay * 2 ** attempt + Math.floor(Math.random() * 200);
      await sleep(delay);
    }
  }
  throw toError(lastErr);
}
