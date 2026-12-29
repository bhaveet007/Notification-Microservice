import { PermanentError, TransientError, type Channel, type Notification, type Provider } from "./domain.ts";
import { sendWithFailover } from "./providers.ts";
import { retryDelay, type RetryPolicy } from "./retry.ts";
import type { Store } from "./store.ts";

export interface WorkerOptions { retry: RetryPolicy; concurrency: number; leaseMs: number; timeoutMs: number; pollMs: number }

export const DEFAULTS: WorkerOptions = {
  retry: { maxAttempts: 6, baseMs: 1_000, capMs: 300_000 },
  concurrency: 20, leaseMs: 30_000, timeoutMs: 10_000, pollMs: 250,
};

export class Worker {
  readonly #store: Store;
  readonly #providers: Record<Channel, Provider[]>;
  readonly #options: WorkerOptions;
  readonly #now: () => number;
  #stopping = false;
  #loop: Promise<void> | undefined;

  constructor(store: Store, providers: Record<Channel, Provider[]>, options: Partial<WorkerOptions> = {}, now: () => number = Date.now) {
    this.#store = store; this.#providers = providers; this.#options = { ...DEFAULTS, ...options }; this.#now = now;
    // The timeout covers all providers together, so a healthy worker always finishes inside its lease.
    if (this.#options.timeoutMs >= this.#options.leaseMs) throw new Error("timeoutMs must be shorter than leaseMs");
  }

  start(): void { this.#loop ??= this.#run(); }

  /** Waits for messages already being sent, so a deploy doesn't cause duplicates. */
  async stop(): Promise<void> { this.#stopping = true; await this.#loop; }

  /** Claims and processes one batch. Returns how many messages it handled. */
  async tick(): Promise<number> {
    const { leaseMs, concurrency } = this.#options;
    const batch = this.#store.claim(this.#now(), leaseMs, concurrency);
    await Promise.all(batch.map(n => this.#process(n)));
    return batch.length;
  }

  async #run(): Promise<void> {
    while (!this.#stopping) {
      let handled = 0;
      try { handled = await this.tick(); } catch (error) { console.error(JSON.stringify({ event: "tick_failed", error: String(error) })); }
      if (!handled) await new Promise(resolve => setTimeout(resolve, this.#options.pollMs));
    }
  }

  async #process(n: Notification): Promise<void> {
    const { retry, timeoutMs } = this.#options;
    // Only reachable if earlier workers died mid-send. Stops a message that crashes workers from looping forever.
    if (n.attempt > retry.maxAttempts) { this.#store.finish(n, "dead", { error: "gave up after repeated worker crashes" }); return; }
    try {
      const provider = await sendWithFailover(this.#providers[n.channel], n, AbortSignal.timeout(timeoutMs));
      this.#store.finish(n, "sent", { provider });
    } catch (e) {
      const error = (e as Error).message;
      if (e instanceof PermanentError || n.attempt >= retry.maxAttempts) this.#store.finish(n, "dead", { error });
      else this.#store.finish(n, "queued", { error, nextAt: this.#now() + retryDelay(retry, n.attempt, e instanceof TransientError ? e.retryAfterMs : 0) });
    }
  }
}
