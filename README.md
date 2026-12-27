# agy-gateway

Local multi-account gateway and ACP multiplexer for the official agy CLI. It serves OpenAI-compatible `/v1` endpoints on loopback, routes requests across isolated agy accounts by quota state, pins multi-turn conversations to the same account, and provides a local telemetry console with light and dark themes.

![AGY Gateway Dashboard](docs/screenshots/dashboard.png)

## Architecture

```text
OpenAI clients (curl, SDKs)        ACP clients (agy-gateway-acp)
            |                                   |
            +---------------+-------------------+
                            v
               agy-gateway loopback daemon
               (127.0.0.1:2466, SQLite state)
                  |                       |
                  v                       v
        isolated agy CLI homes       local web console
        (~/.agy-gateway/accounts)    (http://127.0.0.1:2466)
```

## Features

- Quota-aware multi-account routing defaulting to `auto` (adaptive affinity, expiring-window drain, and concurrency-balanced headroom), with manual `fill_first`, `reset_drain`, and `highest_remaining` policies.
- OpenAI-compatible `POST /v1/chat/completions` and `GET /v1/models`, with streaming SSE and non-streaming responses.
- Multi-turn sticky conversation cache bridge. Continuation turns reuse the pinned account and agy conversation id when the message prefix matches byte for byte.
- Isolated-account warm `agy server` reuse with idle shutdown. Host-mode accounts are never started or stopped by the warm manager.
- Sleep-aware SSE idle watchdog. Host sleep and clock jumps rebase the silence timer instead of aborting the stream.
- `agy-gateway-acp` multiplexer. Selects an account through the daemon and launches `agy --no-server acp` with that account's isolated HOME.
- Analytics and cost-savings API (`GET /api/analytics?range=24h|7d|30d`) with SQLite-backed log storage with TypeScript analytics aggregation, reference public API USD-per-1M-token estimates (explicitly labelled as estimates, not actual billing), P50/P95 latency percentiles, model share breakdowns, and per-account performance rows.
- Self-contained local web console with zero external CDN or font dependencies:
  - Dual Light/Dark/System theme (`light-dark()` CSS tokens with cross-tab `storage` sync and FOUC prevention, configured in the `설정` tab).
  - 2-column account dashboard with live 24-hour SVG traffic sparkbars, per-account telemetry footers, and a native `<dialog>` Account Inspector drawer.
  - Reports tab with `24h` / `7d` / `30d` range selection, request and token SVG charts with hover readouts, model share bar, and account breakdown tables.
  - Request log explorer with live text search, segmented interface filters, container-responsive sticky table, and a native `<dialog>` Request Detail drawer.
  - API integration hub with active model chips, auth status badge, and a one-click live connection tester (`GET /health`, `GET /v1/models`, and ACP route probe) measuring response latency in milliseconds.
- Automatic failover across eligible accounts on transient errors (including DNS, dial, and TLS wake drops), up to 2 hops. Transient `agy login --status` transport failures preserve existing account status instead of flagging accounts as `needs_login`.
- Secret redaction for OAuth codes, bearer tokens, labelled secrets, URL query credentials, and proxy userinfo in logs, errors, and API responses.

![AGY Gateway Reports](docs/screenshots/reports.png)

## Requirements

- Node.js >= 24.0.0
- Official `agy` CLI at a well-known location (`/opt/homebrew/bin/agy`, `/usr/local/bin/agy`, `~/.antigravity/antigravity/bin/agy`, `~/.local/bin/agy`) or on `PATH`, or an explicit `AGY_BIN`

## Installation and Quick Start

```bash
git clone https://github.com/sobamemil/agy-gateway.git
cd agy-gateway
npm install
npm run build
npm start
```

The daemon listens on `http://127.0.0.1:2466`. Open that address for the web console and add an account. The console can import the existing host agy login as a `host` account or run a browserless login flow that creates an isolated account home under `~/.agy-gateway/accounts`.

Additional scripts:

```bash
npm run typecheck   # tsc --noEmit
npm test            # tsc, then node --test dist/test/*.test.js
```

ACP multiplexer invocation after `npm run build`:

```bash
node dist/acp/cli.js --bucket gemini
# or through the package bin
agy-gateway-acp --bucket 3p
```

## Configuration

Server environment variables (`src/server/main.ts`, `src/cli/agy-runner.ts`, `src/cli/agy-env.ts`):

| Variable | Default | Description |
| --- | --- | --- |
| `AGY_GATEWAY_PORT` | `2466` | Listen port, integer 0 to 65535. `0` selects an ephemeral port |
| `AGY_GATEWAY_HOST` | `127.0.0.1` | Bind host. Non-loopback hosts are rejected unless `AGY_GATEWAY_ALLOW_NON_LOOPBACK=1` |
| `AGY_GATEWAY_ALLOW_NON_LOOPBACK` | unset | Set to `1` to permit a non-loopback bind. Requires `AGY_GATEWAY_AUTH_TOKEN` |
| `AGY_GATEWAY_AUTH_TOKEN` | unset | Optional bearer token for `/api/*` and `/v1/*`. Required for non-loopback binds |
| `AGY_GATEWAY_HOME` | `~/.agy-gateway` | Gateway state directory and root for isolated account homes |
| `AGY_GATEWAY_DB_PATH` | `~/.agy-gateway/state.db` | SQLite state database path |
| `AGY_GATEWAY_REQUEST_TIMEOUT_MS` | `300000` | Timeout for one `agy` print request |
| `AGY_BIN` | auto-detected | Explicit path to the `agy` binary |

ACP CLI environment variables (`src/acp/cli.ts`, `src/acp/daemon-client.ts`):

| Variable | Default | Description |
| --- | --- | --- |
| `AGY_GATEWAY_URL` | `http://127.0.0.1:<AGY_GATEWAY_PORT or 2466>` | Daemon base URL for account selection and lifecycle events. Plain HTTP with a bearer token is allowed only for loopback hosts |
| `AGY_GATEWAY_PORT` | `2466` | Derives the default gateway URL when `AGY_GATEWAY_URL` is unset |
| `AGY_GATEWAY_AUTH_TOKEN` | unset | Bearer token sent to the daemon. Whitespace and control characters are rejected |
| `AGY_GATEWAY_HOME` | `~/.agy-gateway` | Used with `AGY_GATEWAY_DB_PATH` to locate `state.db` for proxy lookup |
| `AGY_GATEWAY_DB_PATH` | `$AGY_GATEWAY_HOME/state.db` | SQLite path used to load a configured account proxy URL before launch |
| `AGY_BIN` | auto-detected | Explicit path to the `agy` binary |

Runtime settings persisted in SQLite and editable from the console or `PATCH /api/settings`:

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `strategy` | `auto` | `auto`, `fill_first`, `reset_drain`, `highest_remaining` | Account selection policy. `auto` preserves sticky affinity, drains 5-hour windows within 60 minutes or weekly windows within 12 hours, then balances headroom, free concurrency slots, and an upcoming-reset bonus up to 15 points |
| `reservePct` | `10` | 0 to 100 | Quota reserve floor in percent |
| `maxConcurrentPerAccount` | `2` | 1 to 20 | Concurrent request cap per account |
| `defaultCooldownMin` | `15` | 1 to 1440 | Base cooldown after rate-limit errors, doubling up to 60 minutes |
| `usagePollIntervalSec` | `300` | 5 to 3600 | Quota polling interval |
| `preferEarlierReset` | `true` | boolean | `fill_first` tie-break favoring the earlier quota reset |
| `stickyCacheEnabled` | `true` | boolean | Enable multi-turn conversation pinning |
| `stickyCacheTtlMin` | `30` | 5 to 240 | Sticky entry TTL in minutes |
| `warmServerEnabled` | `true` | boolean | Reuse a warm `agy server` for isolated accounts |
| `streamIdleTimeoutSec` | `180` | 30 to 1800 | Idle watchdog timeout while streaming |

Fixed limits: max failover hops `2`, sticky cache capacity `500` entries, warm server idle timeout `900000` ms (15 minutes), print watchdog tick `1000` ms.

Model catalog (`GET /v1/models`):

| Model ID | agy bucket |
| --- | --- |
| `gemini-4-neon` | `gemini` |
| `gemini-4-carbon` | `gemini` |
| `gemini-4-hydrogen` | `gemini` |
| `gemini-helium` | `gemini` |
| `claude-opus-5-5` | `3p` |
| `claude-sonnet-5-5` | `3p` |

A catalog model ID may carry an effort suffix (`none`, `low`, `medium`, `high`, `xhigh`, `max`), for example `gemini-4-neon-high`. The explicit `reasoning_effort` body field (or `reasoningEffort` / `effort`) takes precedence over the suffix.

## API and Client Usage

### Endpoints

- `GET /health` returns service status, name, version, and uptime.
- `GET /v1/models` lists the model catalog with `agy_bucket`.
- `POST /v1/chat/completions` accepts `model`, `messages`, optional `stream`, and optional `reasoning_effort`. Set `stream` to `true` for `text/event-stream` chunks ending with `data: [DONE]`.
- `GET /api/overview` includes `authEnabled`, `modelsCount`, account counts, active requests, and today's totals.
- `GET /api/analytics?range=24h|7d|30d` returns summary metrics, time-series buckets, model share breakdowns, per-account performance rows, and reference API pricing estimates.
- `GET /api/logs` (limit up to 500), `GET`, `PATCH`, and `PUT /api/settings`.
- Account management: `GET /api/accounts`, `POST /api/accounts/import-host`, `POST /api/accounts/login/start`, `POST /api/accounts/login/:sessionId/code`, `POST /api/accounts/login/:sessionId/cancel`, `GET`, `PATCH`, `PUT`, and `DELETE /api/accounts/:id`, `PUT` and `POST /api/accounts/reorder`, `POST /api/accounts/:id/refresh`, and `POST /api/accounts/refresh-all`.
- Router internals: `GET` and `POST /api/router/select`, `POST /api/events/acp`.
- Optional conversation pinning headers on `/v1/chat/completions`: `X-Session-Id` or `prompt_cache_key`.

### Health check

```bash
curl http://127.0.0.1:2466/health
```

### Analytics report

```bash
curl "http://127.0.0.1:2466/api/analytics?range=24h"
```

### Chat completion

```bash
curl http://127.0.0.1:2466/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"gemini-helium","messages":[{"role":"system","content":"Answer in one short sentence."},{"role":"user","content":"What does the gateway bind to by default?"}]}'
```

### ACP multiplexer

```bash
agy-gateway-acp --bucket auto|gemini|3p [extra agy acp args...]
agy-gateway-acp --help
agy-gateway-acp --version
```

`--bucket` defaults to `auto`. The wrapper requests an atomic account reservation from the daemon, optionally loads a configured proxy URL from SQLite, and launches `agy --no-server acp` with the selected account's isolated HOME and XDG directories. Extra arguments after the wrapper flags are forwarded to `agy acp`. On daemon errors, redirects, timeouts, or unconfirmed reservations the wrapper fails closed.

### Web console

`http://127.0.0.1:2466` serves the local console across five tabs: dashboard, reports, request logs, API integration, and settings.

## Security Model

- Loopback-only default bind on `127.0.0.1:2466`. Unless `AGY_GATEWAY_ALLOW_NON_LOOPBACK=1`, requests with a non-loopback `Host` header or `Origin` header are rejected.
- Non-loopback binds require both `AGY_GATEWAY_ALLOW_NON_LOOPBACK=1` and a non-empty `AGY_GATEWAY_AUTH_TOKEN`. When either is active, `/api/*` and `/v1/*` require `Authorization: Bearer <token>`, checked in constant time.
- State-mutating `/api` and `/v1` requests with a body require a JSON `Content-Type`.
- Isolated account homes. Child `agy` processes receive `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, and `XDG_DATA_HOME` under the account home. Inherited proxy variables, `AGY_GATEWAY_*` variables, `AGY_AUTH_TOKEN`, and `Authorization` keys are stripped before per-account proxy settings are applied.
- Secret redaction. OAuth codes, bearer tokens, labelled secrets, URL query credentials, and proxy userinfo are redacted before truncation in logs, errors, and API views.
- No external proxy by default. An account-level proxy URL is optional and stored only in local SQLite. Redacted proxy URLs are refused at launch.
- Gateway state lives under `~/.agy-gateway` with directory mode `0700`. The SQLite database holds account metadata, settings, and request logs.

## Disclaimer

agy-gateway is an unofficial local tool that wraps the official `agy` CLI. It is not affiliated with, endorsed by, or sponsored by Google. The Google Antigravity terms and FAQ restrict use of external inference proxies. Users are solely responsible for reviewing and complying with all applicable terms of service before deploying or using this software.

## License

MIT. See [LICENSE](LICENSE).
