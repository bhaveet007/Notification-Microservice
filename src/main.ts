import type { Provider } from "./domain.ts";
import { createApi } from "./http.ts";
import { CircuitBreaker, ConsoleProvider, HttpProvider } from "./providers.ts";
import { Store } from "./store.ts";
import { Worker } from "./worker.ts";

/** Reads a comma-separated list of gateway URLs, in failover order. */
function providers(variable: string): Provider[] {
  const urls = (process.env[variable] ?? "").split(",").map(s => s.trim()).filter(Boolean);
  return urls.length ? urls.map(url => new CircuitBreaker(new HttpProvider(new URL(url).host, url))) : [new ConsoleProvider()];
}

const store = new Store(process.env.DB_PATH ?? "notifications.db");
const worker = new Worker(store, { email: providers("EMAIL_GATEWAYS"), sms: providers("SMS_GATEWAYS") });
const server = createApi(store);

// There is no authentication, so it listens on this machine only unless told otherwise.
server.listen(Number(process.env.PORT ?? 8080), process.env.HOST ?? "127.0.0.1", () => console.log(JSON.stringify({ event: "listening", address: server.address() })));
worker.start();

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, async () => {
  if (stopping) return;
  stopping = true;
  server.close();
  await worker.stop();
  store.close();
  process.exit(0);
});
