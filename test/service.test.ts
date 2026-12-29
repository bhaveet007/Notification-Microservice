import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { PermanentError, TransientError, type Message, type Provider } from "../src/domain.ts";
import { createApi } from "../src/http.ts";
import { CircuitBreaker, HttpProvider, sendWithFailover } from "../src/providers.ts";
import { retryDelay } from "../src/retry.ts";
import { Store } from "../src/store.ts";
import { render } from "../src/template.ts";
import { Worker } from "../src/worker.ts";

class Fake implements Provider {
  readonly name: string;
  readonly sent: string[] = [];
  calls = 0;
  #reply: (call: number) => Error | undefined;
  constructor(name: string, reply: (call: number) => Error | undefined = () => undefined) { this.name = name; this.#reply = reply; }
  async send(m: Message): Promise<void> { const e = this.#reply(++this.calls); if (e) throw e; this.sent.push(m.id); }
}

const memory = (t: TestContext) => { const s = new Store(":memory:"); t.after(() => s.close()); return s; };
const add = (s: Store, key = "k", sendAt = 0) => s.enqueue({ idemKey: key, idemHash: "h", channel: "email", to: "a@example.com", subject: "s", body: "b", sendAt }).notification;
const live = () => AbortSignal.timeout(1_000);
const message: Message = { id: "1", channel: "email", to: "a@example.com", subject: "", body: "" };

test("retries a temporary failure, then sends once", async t => {
  const store = memory(t); let now = 0;
  const p = new Fake("p", call => call < 3 ? new TransientError("busy") : undefined);
  const worker = new Worker(store, { email: [p], sms: [] }, {}, () => now);
  const { id } = add(store);
  for (let i = 0; i < 5; i++) { await worker.tick(); now += 1_000_000; }
  assert.deepEqual(p.sent, [id]);
  assert.equal(p.calls, 3);
  assert.equal(store.get(id)!.status, "sent");
});

test("a permanent failure is not retried, and can be revived by hand", async t => {
  const store = memory(t);
  const p = new Fake("p", call => call === 1 ? new PermanentError("bad address") : undefined);
  const worker = new Worker(store, { email: [p], sms: [] }, {}, () => 0);
  const { id } = add(store);
  await worker.tick(); await worker.tick();
  assert.equal(p.calls, 1);
  assert.equal(store.get(id)!.status, "dead");
  assert.equal(store.get(id)!.lastError, "bad address");
  assert.ok(store.revive(id, 0));
  await worker.tick();
  assert.equal(store.get(id)!.status, "sent");
});

test("gives up after the last attempt", async t => {
  const store = memory(t); let now = 0;
  const p = new Fake("p", () => new TransientError("down"));
  const worker = new Worker(store, { email: [p], sms: [] }, { retry: { maxAttempts: 3, baseMs: 1, capMs: 1 } }, () => now);
  const { id } = add(store);
  for (let i = 0; i < 6; i++) { await worker.tick(); now += 10; }
  assert.equal(p.calls, 3);
  assert.equal(store.get(id)!.status, "dead");
});

test("a crashed worker's message is picked up after its lease, and the old worker can't overwrite the result", t => {
  const store = memory(t); add(store);
  const [first] = store.claim(0, 100, 1);
  assert.equal(store.claim(99, 100, 1).length, 0);
  const [second] = store.claim(100, 100, 1);
  assert.equal(second!.id, first!.id);
  assert.equal(store.finish(first!, "dead"), false);
  assert.equal(store.finish(second!, "sent"), true);
  assert.equal(store.get(first!.id)!.status, "sent");
});

test("a queued message survives a restart", t => {
  const dir = mkdtempSync(join(tmpdir(), "notify-")); t.after(() => rmSync(dir, { recursive: true }));
  const before = new Store(join(dir, "n.db")); const { id } = add(before); before.close();
  const after = new Store(join(dir, "n.db"));
  assert.equal(after.claim(0, 100, 5)[0]!.id, id);
  after.close();
});

test("two workers sharing a database never send the same message twice", async t => {
  const dir = mkdtempSync(join(tmpdir(), "notify-")); t.after(() => rmSync(dir, { recursive: true }));
  const a = new Store(join(dir, "n.db")), b = new Store(join(dir, "n.db"));
  for (let i = 0; i < 200; i++) add(a, `k${i}`);
  const p = new Fake("p"); const all = { email: [p], sms: [] };
  const drain = async (s: Store) => { const w = new Worker(s, all, { concurrency: 7 }); while (await w.tick()); };
  await Promise.all([drain(a), drain(b)]);
  assert.equal(p.sent.length, 200);
  assert.equal(new Set(p.sent).size, 200);
  a.close(); b.close();
});

test("waits until sendAt", t => {
  const store = memory(t); add(store, "k", 500);
  assert.equal(store.claim(499, 10, 1).length, 0);
  assert.equal(store.claim(500, 10, 1).length, 1);
});

test("fails over to the next provider, but not when the message itself is rejected", async () => {
  const down = new Fake("a", () => new TransientError("down")), up = new Fake("b");
  assert.equal(await sendWithFailover([down, up], message, live()), "b");
  const rejects = new Fake("c", () => new PermanentError("no"));
  await assert.rejects(sendWithFailover([rejects, up], message, live()), PermanentError);
  assert.equal(up.calls, 1);
});

test("the circuit opens after repeated failures and closes after a good trial", async () => {
  let now = 0; const p = new Fake("p", call => call <= 2 ? new TransientError("down") : undefined);
  const breaker = new CircuitBreaker(p, 2, 100, () => now);
  for (let i = 0; i < 5; i++) await assert.rejects(breaker.send(message, live()));
  assert.equal(p.calls, 2);
  now = 100;
  await breaker.send(message, live()); await breaker.send(message, live());
  assert.equal(p.calls, 4);
});

test("backoff grows, is capped, and respects the provider's hint", () => {
  const policy = { maxAttempts: 9, baseMs: 100, capMs: 1_000 };
  assert.deepEqual([1, 2, 3, 8].map(a => retryDelay(policy, a, 0, () => 1)), [100, 200, 400, 1_000]);
  assert.equal(retryDelay(policy, 1, 5_000, () => 1), 5_000);
});

test("templates escape HTML, block header injection and refuse missing fields", () => {
  const t = { subject: "Hi {{name}}", body: "<p>{{ name }}</p>" };
  assert.equal(render(t, "email", { name: "<b>" }).body, "<p>&lt;b&gt;</p>");
  assert.equal(render(t, "email", { name: "a\r\nBcc: x@y.z" }).subject, "Hi a Bcc: x@y.z");
  assert.throws(() => render(t, "sms", {}), /"name" is missing/);
  assert.throws(() => render({ subject: "", body: "{{constructor}}" }, "sms", {}), /missing/);
});

test("the HTTP provider sorts replies into permanent and temporary", async t => {
  let status = 200;
  const gateway = createServer((_, res) => { res.writeHead(status, { "retry-after": "7" }).end(); }).listen(0, "127.0.0.1");
  await new Promise(r => gateway.once("listening", r)); t.after(() => gateway.close());
  const p = new HttpProvider("gw", `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`);
  await p.send(message, live());
  status = 400; await assert.rejects(p.send(message, live()), PermanentError);
  status = 429; await assert.rejects(p.send(message, live()), (e: unknown) => e instanceof TransientError && e.retryAfterMs === 7_000);
});

test("the API is idempotent and validates input", async t => {
  const store = memory(t); const server = createApi(store).listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r)); t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown, key?: string) => {
    const r = await fetch(base + path, { method: "POST", body: JSON.stringify(body), headers: key ? { "idempotency-key": key } : {} });
    return { status: r.status, json: await r.json() as Record<string, unknown> };
  };
  assert.equal((await post("/templates/otp", { body: "Code {{code}}" })).json.version, 1);
  const order = { channel: "sms", to: "+15550100123", template: "otp", data: { code: 42 } };
  const first = await post("/notifications", order, "a");
  assert.equal(first.status, 202); assert.equal(first.json.body, "Code 42");
  assert.equal((await post("/templates/otp", { body: "New {{other}}" })).json.version, 2);
  const again = await post("/notifications", order, "a");
  assert.equal(again.status, 200); assert.equal(again.json.id, first.json.id);
  assert.equal((await post("/notifications", { ...order, data: { code: 43 } }, "a")).status, 409);
  assert.equal((await post("/notifications", order)).status, 400);
  assert.equal((await post("/notifications", { ...order, to: "123" }, "b")).status, 400);
  assert.equal((await post("/templates/big", { body: "x".repeat(70_000) })).status, 413);
  assert.equal((await fetch(`${base}/notifications/${first.json.id}`)).status, 200);
  assert.equal((await fetch(`${base}/nope`)).status, 404);
});
