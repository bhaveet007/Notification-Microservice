export interface RetryPolicy { maxAttempts: number; baseMs: number; capMs: number }

/** Exponential backoff with full jitter, so failed messages don't all return at once. */
export function retryDelay(policy: RetryPolicy, attempt: number, retryAfterMs = 0, random = Math.random): number {
  const ceiling = Math.min(policy.capMs, policy.baseMs * 2 ** (attempt - 1));
  return Math.max(retryAfterMs, Math.round(random() * ceiling));
}
