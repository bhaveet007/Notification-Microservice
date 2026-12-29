import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { RequestError, type Channel, type Notification, type Status } from "./domain.ts";
import type { Template } from "./template.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS templates (
  name TEXT NOT NULL, version INTEGER NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (name, version)
) STRICT;
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY, idem_key TEXT NOT NULL UNIQUE, idem_hash TEXT NOT NULL,
  channel TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'dead')),
  attempt INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, last_error TEXT, provider TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS due ON notifications (next_at) WHERE status IN ('queued', 'sending');
`;

const COLUMNS = `id, channel, recipient AS "to", subject, body, status, attempt, next_at AS nextAt, last_error AS lastError, provider`;

export interface NewNotification { idemKey: string; idemHash: string; channel: Channel; to: string; subject: string; body: string; sendAt: number }

/**
 * While a row is `sending`, `next_at` is the lease expiry. A worker that dies simply lets
 * its lease run out and the row becomes due again. `attempt` is the fencing token: a slow
 * worker that lost its lease can't overwrite the result of the one that replaced it.
 */
export class Store {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    this.#db.exec(SCHEMA);
  }

  close(): void { this.#db.close(); }

  /** Versions are never edited, so a change can't alter what an earlier message said. */
  addTemplate(name: string, t: Template): number {
    const row = this.#db.prepare(`INSERT INTO templates SELECT ?, COALESCE(MAX(version), 0) + 1, ?, ? FROM templates WHERE name = ? RETURNING version`).get(name, t.subject, t.body, name);
    return Number(row!.version);
  }

  template(name: string): Template | undefined {
    return this.#db.prepare(`SELECT subject, body FROM templates WHERE name = ? ORDER BY version DESC LIMIT 1`).get(name) as unknown as Template | undefined;
  }

  /** Returns the earlier notification when the same request is repeated. */
  replay(idemKey: string, idemHash: string): Notification | undefined {
    const row = this.#db.prepare(`SELECT id, idem_hash FROM notifications WHERE idem_key = ?`).get(idemKey);
    if (!row) return undefined;
    if (row.idem_hash !== idemHash) throw new RequestError(409, "This Idempotency-Key was already used for a different request");
    return this.get(String(row.id));
  }

  enqueue(n: NewNotification): { notification: Notification; created: boolean } {
    const id = randomUUID();
    const { changes } = this.#db.prepare(`INSERT INTO notifications (id, idem_key, idem_hash, channel, recipient, subject, body, next_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (idem_key) DO NOTHING`).run(id, n.idemKey, n.idemHash, n.channel, n.to, n.subject, n.body, n.sendAt);
    return changes ? { notification: this.get(id)!, created: true } : { notification: this.replay(n.idemKey, n.idemHash)!, created: false };
  }

  get(id: string): Notification | undefined {
    return this.#db.prepare(`SELECT ${COLUMNS} FROM notifications WHERE id = ?`).get(id) as unknown as Notification | undefined;
  }

  /** One statement, so two workers can never claim the same row. */
  claim(now: number, leaseMs: number, limit: number): Notification[] {
    return this.#db.prepare(`UPDATE notifications SET status = 'sending', attempt = attempt + 1, next_at = ?
      WHERE id IN (SELECT id FROM notifications WHERE status IN ('queued', 'sending') AND next_at <= ? ORDER BY next_at LIMIT ?)
      RETURNING ${COLUMNS}`).all(now + leaseMs, now, limit) as unknown as Notification[];
  }

  /** Returns false when the lease was lost and another worker owns the row. */
  finish(claimed: Notification, status: Exclude<Status, "sending">, change: { nextAt?: number; error?: string; provider?: string } = {}): boolean {
    return this.#db.prepare(`UPDATE notifications SET status = ?, next_at = ?, last_error = ?, provider = ?
      WHERE id = ? AND attempt = ? AND status = 'sending'`)
      .run(status, change.nextAt ?? claimed.nextAt, change.error ?? null, change.provider ?? null, claimed.id, claimed.attempt).changes === 1;
  }

  /** Puts a dead notification back in the queue with a fresh set of attempts. */
  revive(id: string, now: number): boolean {
    return this.#db.prepare(`UPDATE notifications SET status = 'queued', attempt = 0, next_at = ? WHERE id = ? AND status = 'dead'`).run(now, id).changes === 1;
  }

  counts(): Record<Status, number> {
    const out: Record<Status, number> = { queued: 0, sending: 0, sent: 0, dead: 0 };
    for (const r of this.#db.prepare(`SELECT status, COUNT(*) AS n FROM notifications GROUP BY status`).all()) out[r.status as Status] = Number(r.n);
    return out;
  }
}
