import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { CHANNELS, RequestError, type Channel } from "./domain.ts";
import type { Store } from "./store.ts";
import { render } from "./template.ts";

const MAX_BODY = 64 * 1024;
type Json = Record<string, unknown>;

async function readJson(request: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new RequestError(413, "Body is larger than 64 KB");
    chunks.push(chunk as Buffer);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new RequestError(400, "Body is not valid JSON"); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RequestError(400, "Body must be a JSON object");
  return value as Json;
}

function text(body: Json, key: string, max: number, fallback?: string): string {
  const value = body[key] ?? fallback;
  if (typeof value !== "string" || (value === "" && fallback === undefined) || value.length > max) throw new RequestError(400, `"${key}" must be text of up to ${max} characters`);
  return value;
}

const VALID_RECIPIENT: Record<Channel, RegExp> = { email: /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/, sms: /^\+[1-9]\d{6,14}$/ };

function createNotification(store: Store, key: string | undefined, body: Json, now: number) {
  if (!key || key.length > 200) throw new RequestError(400, "Send an Idempotency-Key header of up to 200 characters");
  const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  // Checked before rendering, so a retry gets the first answer even if the template has changed since.
  const earlier = store.replay(key, hash);
  if (earlier) return { notification: earlier, created: false };

  const channel = CHANNELS.find(c => c === body.channel);
  if (!channel) throw new RequestError(400, `"channel" must be one of: ${CHANNELS.join(", ")}`);
  const to = text(body, "to", 320);
  if (!VALID_RECIPIENT[channel].test(to)) throw new RequestError(400, `"to" is not a valid ${channel} recipient`);
  const template = store.template(text(body, "template", 100));
  if (!template) throw new RequestError(404, "Template not found");
  const data = body.data ?? {};
  if (typeof data !== "object" || Array.isArray(data)) throw new RequestError(400, `"data" must be an object`);
  const sendAt = body.sendAt === undefined ? now : Date.parse(text(body, "sendAt", 40));
  if (Number.isNaN(sendAt)) throw new RequestError(400, `"sendAt" must be an ISO 8601 time`);
  return store.enqueue({ idemKey: key, idemHash: hash, channel, to, ...render(template, channel, data as Json), sendAt });
}

async function route(store: Store, request: IncomingMessage): Promise<[number, unknown]> {
  const path = new URL(request.url ?? "/", "http://localhost").pathname.split("/").slice(1);
  const [root, id, action] = path;
  const is = (method: string, length: number, name: string) => request.method === method && path.length === length && root === name;

  if (is("GET", 1, "health")) return [200, { status: "ok", ...store.counts() }];
  if (is("POST", 2, "templates") && id) {
    if (!/^[a-z0-9-]{1,100}$/.test(id)) throw new RequestError(400, "Template names use a-z, 0-9 and hyphens");
    const body = await readJson(request);
    return [201, { name: id, version: store.addTemplate(id, { subject: text(body, "subject", 500, ""), body: text(body, "body", 50_000) }) }];
  }
  if (is("POST", 1, "notifications")) {
    const body = await readJson(request);
    const { notification, created } = createNotification(store, request.headers["idempotency-key"] as string | undefined, body, Date.now());
    return [created ? 202 : 200, notification];
  }
  if (is("GET", 2, "notifications") && id) {
    const found = store.get(id);
    if (found) return [200, found];
  }
  if (is("POST", 3, "notifications") && id && action === "retry") {
    if (store.revive(id, Date.now())) return [202, store.get(id)];
    if (store.get(id)) throw new RequestError(409, "Only a dead notification can be retried");
  }
  throw new RequestError(404, "Not found");
}

export function createApi(store: Store): Server {
  return createServer(async (request, response) => {
    let status: number, body: unknown;
    try { [status, body] = await route(store, request); }
    catch (error) {
      if (error instanceof RequestError) { status = error.status; body = { error: error.message }; }
      else { console.error(error); status = 500; body = { error: "Internal error" }; }
    }
    // An oversized upload is still arriving, so drop the connection after replying.
    if (status === 413) response.setHeader("connection", "close");
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
}
