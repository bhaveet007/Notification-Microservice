import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store } from "../src/store.ts";
import { Worker } from "../src/worker.ts";
import { HttpProvider } from "../src/providers.ts";

test("every accepted message is delivered after the process is killed mid-send", { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "notify-")), db = join(dir, "n.db");
  const delivered = new Map<string, number>(); let child: ChildProcess | undefined;
  const gateway = createServer((request, response) => {
    const id = String(request.headers["idempotency-key"]);
    delivered.set(id, (delivered.get(id) ?? 0) + 1);
    setTimeout(() => response.writeHead(200).end(), 20);
  }).listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(async () => { child?.kill("SIGKILL"); gateway.close(); rmSync(dir, { recursive: true, maxRetries: 10, retryDelay: 100 }); });
  const url = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/`;

  child = spawn(process.execPath, ["src/main.ts"], { env: { ...process.env, PORT: "0", DB_PATH: db, SMS_GATEWAYS: url }, stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await once(child.stdout!, "data");
  const base = `http://127.0.0.1:${JSON.parse(String(line)).address.port}`;
  await fetch(`${base}/templates/t`, { method: "POST", body: JSON.stringify({ body: "Hi" }) });

  const accepted: string[] = [];
  let killed = false;
  const client = async (n: number) => {
    for (let i = 0; !killed; i++) try {
      const r = await fetch(`${base}/notifications`, { method: "POST", headers: { "idempotency-key": `${n}-${i}` }, body: JSON.stringify({ channel: "sms", to: "+15550100123", template: "t" }) });
      if (r.status === 202) accepted.push((await r.json() as { id: string }).id);
    } catch { return; }
  };
  const clients = Array.from({ length: 8 }, (_, n) => client(n));
  while (delivered.size < 100) await new Promise(r => setTimeout(r, 5));
  child.kill("SIGKILL"); await once(child, "exit"); killed = true;
  await Promise.all(clients);

  const store = new Store(db);
  const waiting = store.counts();
  assert.ok(waiting.sending > 0, "the kill should land while messages are being sent");
  // A clock past the lease stands in for waiting 30 seconds.
  const worker = new Worker(store, { email: [], sms: [new HttpProvider("gateway", url)] }, { concurrency: 50 }, () => Date.now() + 60_000);
  while (await worker.tick());
  const counts = store.counts(); store.close();

  assert.deepEqual(accepted.filter(id => !delivered.has(id)), []);
  assert.equal(counts.queued + counts.sending + counts.dead, 0);
  t.diagnostic(`${accepted.length} accepted, ${waiting.queued + waiting.sending} unfinished at the kill, 0 lost, ${[...delivered.values()].filter(n => n > 1).length} sent twice with the same id`);
});
