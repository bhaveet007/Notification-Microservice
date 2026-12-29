export const CHANNELS = ["email", "sms"] as const;
export type Channel = (typeof CHANNELS)[number];
export type Status = "queued" | "sending" | "sent" | "dead";

export interface Message { id: string; channel: Channel; to: string; subject: string; body: string }

export interface Notification extends Message {
  status: Status;
  attempt: number;
  nextAt: number;
  lastError: string | null;
  provider: string | null;
}

/** Sends one message. Providers should use `message.id` to drop duplicates. */
export interface Provider {
  readonly name: string;
  send(message: Message, signal: AbortSignal): Promise<void>;
}

/** The request can never succeed, so retrying is pointless. */
export class PermanentError extends Error {}

/** The provider may recover. `retryAfterMs` is its own hint, if it gave one. */
export class TransientError extends Error {
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs = 0) { super(message); this.retryAfterMs = retryAfterMs; }
}

/** The caller made a mistake. Maps to an HTTP status. */
export class RequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
