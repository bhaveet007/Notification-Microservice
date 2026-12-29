# Notification service

Sends email and SMS through outside gateways. Once it accepts a message, it keeps trying until the message is sent or clearly can't be, even if the process is killed halfway.

TypeScript on Node 24, with SQLite. No runtime dependencies.

## What it handles

| Problem | Answer | Test |
|---|---|---|
| A client retries its request | `Idempotency-Key` returns the first result. Reusing a key for a different request gives 409 | `the API is idempotent` |
| The process dies while sending | Each message is leased. When the lease ends, another worker takes it | `crash.test.ts` |
| A slow worker wakes up late | The attempt number is a fencing token, so its result is ignored | `a crashed worker's message` |
| A gateway is down | Next gateway, circuit breaker, then backoff with jitter. `Retry-After` is respected | `fails over`, `the circuit opens` |
| A message can never be sent | It becomes `dead` with the reason, and can be retried by hand | `a permanent failure` |
| A template changes | Versions are never edited, and text is rendered when the request is accepted | `the API is idempotent` |
| Hostile template data | HTML is escaped, and line breaks are removed from subjects | `templates escape HTML` |

`crash.test.ts` runs the service as a separate process, kills it while 8 clients are sending, and checks that every accepted message reached the gateway.

## Delivery is at least once

If the process dies after the gateway accepts a message but before the result is saved, the message is sent again. No sender can avoid this on its own. Both sends carry the same `idempotency-key` header, so the gateway can drop the second.

## Run

```
npm start                 # http://127.0.0.1:8080, prints messages instead of sending them
npm ci && npm run typecheck && npm test
```

```
curl -X POST localhost:8080/templates/otp -d '{"body":"Your code is {{code}}"}'
curl -X POST localhost:8080/notifications -H 'Idempotency-Key: order-1' \
  -d '{"channel":"sms","to":"+15550100123","template":"otp","data":{"code":"4821"}}'
```

| Variable | Meaning |
|---|---|
| `EMAIL_GATEWAYS`, `SMS_GATEWAYS` | Gateway URLs in failover order, separated by commas |
| `DB_PATH`, `HOST`, `PORT` | Default to `notifications.db`, `127.0.0.1` and `8080` |

## API

| Request | Result |
|---|---|
| `POST /templates/:name` | Adds a new version |
| `POST /notifications` | Queues a message. `sendAt` delays it |
| `GET /notifications/:id` | Status, attempts and last error |
| `POST /notifications/:id/retry` | Requeues a dead message |
| `GET /health` | Counts by status |

## Code

`http.ts` accepts requests, `store.ts` owns all SQL and state changes, `worker.ts` sends, `providers.ts` holds the gateways, breaker and failover. A new gateway only needs the two-member `Provider` interface.

## Limits

- **One machine.** Several processes can share the database file, but not across hosts. For that, `store.ts` would move to PostgreSQL with `FOR UPDATE SKIP LOCKED`.
- **No authentication.** Keep it on a private network or behind a gateway.
- **Message text is stored unencrypted** and never deleted, so add a retention job before sending anything sensitive.
