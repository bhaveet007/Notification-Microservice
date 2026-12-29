import { PermanentError, TransientError, type Message, type Provider } from "./domain.ts";

/** Posts messages to an email or SMS gateway. */
export class HttpProvider implements Provider {
  readonly name: string;
  readonly #url: string;
  constructor(name: string, url: string) { this.name = name; this.#url = url; }

  async send(message: Message, signal: AbortSignal): Promise<void> {
    let response: Response;
    try {
      response = await fetch(this.#url, {
        method: "POST", signal, redirect: "error",
        headers: { "content-type": "application/json", "idempotency-key": message.id },
        body: JSON.stringify(message),
      });
    } catch (error) { throw new TransientError(`${this.name} unreachable: ${(error as Error).message}`); }
    await response.body?.cancel();
    if (response.ok) return;
    const text = `${this.name} replied ${response.status}`;
    if (response.status >= 500 || response.status === 429 || response.status === 408) {
      const seconds = Number(response.headers.get("retry-after"));
      throw new TransientError(text, seconds > 0 ? seconds * 1000 : 0);
    }
    throw new PermanentError(text);
  }
}

/** For local development: logs the message instead of sending it. */
export class ConsoleProvider implements Provider {
  readonly name = "console";
  async send(message: Message): Promise<void> { console.log(JSON.stringify({ event: "message", ...message })); }
}

/** Stops calling a provider after repeated failures, then lets one trial request through. */
export class CircuitBreaker implements Provider {
  readonly name: string;
  readonly #inner: Provider;
  readonly #threshold: number;
  readonly #coolMs: number;
  readonly #now: () => number;
  #failures = 0;
  #openUntil = 0;
  #trial = false;

  constructor(inner: Provider, threshold = 5, coolMs = 30_000, now: () => number = Date.now) {
    this.name = inner.name; this.#inner = inner; this.#threshold = threshold; this.#coolMs = coolMs; this.#now = now;
  }

  async send(message: Message, signal: AbortSignal): Promise<void> {
    const tripped = this.#failures >= this.#threshold;
    if (tripped && (this.#trial || this.#now() < this.#openUntil)) throw new TransientError(`${this.name} circuit is open`);
    this.#trial = tripped;
    try {
      await this.#inner.send(message, signal);
      this.#failures = 0;
    } catch (error) {
      // A rejected message says nothing bad about the provider's health.
      if (error instanceof PermanentError) this.#failures = 0;
      else if (++this.#failures >= this.#threshold) this.#openUntil = this.#now() + this.#coolMs;
      throw error;
    } finally { if (tripped) this.#trial = false; }
  }
}

/** Tries providers in order and returns the name of the one that accepted the message. */
export async function sendWithFailover(providers: Provider[], message: Message, signal: AbortSignal): Promise<string> {
  let retryAfterMs = Infinity;
  const reasons: string[] = [];
  for (const provider of providers) {
    try { await provider.send(message, signal); return provider.name; }
    catch (error) {
      if (error instanceof PermanentError) throw error;
      reasons.push((error as Error).message);
      retryAfterMs = Math.min(retryAfterMs, error instanceof TransientError ? error.retryAfterMs : 0);
    }
  }
  throw new TransientError(reasons.join("; ") || "no provider configured", Number.isFinite(retryAfterMs) ? retryAfterMs : 0);
}
