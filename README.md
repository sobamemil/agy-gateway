<div align="center">

<img src="web/favicon.svg" width="56" alt="agy-gateway">

# agy-gateway

**Local multi-account gateway and ACP multiplexer for the official `agy` CLI.**

Auto Quota Routing • Multi-Turn Sticky Cache • OpenAI `/v1` & ACP • Dual-Theme EN/KO Console

![Node >=24.0.0](https://img.shields.io/badge/Node-%3E%3D24.0.0-339933?style=flat-square&logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Zero Runtime Deps](https://img.shields.io/badge/runtime%20deps-0-111827?style=flat-square)
![Version 0.7.2](https://img.shields.io/badge/version-0.7.2-2563EB?style=flat-square)
![MIT License](https://img.shields.io/badge/license-MIT-6B7280?style=flat-square)

</div>

## Console Showcase

<table>
  <tr>
    <td colspan="3" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dashboard-dark.png">
        <img src="docs/screenshots/dashboard-light.png" alt="agy-gateway Dashboard">
      </picture>
      <br><sub><strong>Dashboard</strong> · Quota pool, 24h traffic sparkbars, and account cards</sub>
    </td>
  </tr>
  <tr>
    <td width="33%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/reports-dark.png">
        <img src="docs/screenshots/reports-light.png" alt="agy-gateway Reports">
      </picture>
      <br><sub><strong>Reports</strong> · Trends, model share, and account rows</sub>
    </td>
    <td width="33%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/logs-dark.png">
        <img src="docs/screenshots/logs-light.png" alt="agy-gateway Request Logs">
      </picture>
      <br><sub><strong>Request Logs</strong> · Search, filters, and redacted detail drawer</sub>
    </td>
    <td width="33%" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/clients-dark.png">
        <img src="docs/screenshots/clients-light.png" alt="agy-gateway API and Clients">
      </picture>
      <br><sub><strong>API and Clients</strong> · Live probe checks and SDK snippets</sub>
    </td>
  </tr>
</table>

**Quick path:** Install on Node 24+ → link your host `agy` login or add isolated accounts → point any OpenAI `/v1` client or `agy-gateway-acp` at `http://127.0.0.1:2466`.

## Features

<table>
  <tr>
    <td width="50%">
      <strong>Quota-Aware Auto Routing</strong><br>
      Defaults to <code>auto</code> with sticky affinity, expiring-window drain, and concurrency headroom balancing.
    </td>
    <td width="50%">
      <strong>OpenAI <code>/v1</code> and Streaming SSE</strong><br>
      Serves <code>GET /v1/models</code> and <code>POST /v1/chat/completions</code> with sleep-aware idle watchdog recovery.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>Multi-Turn Sticky Cache Bridge</strong><br>
      Pins continuation turns to the same account and conversation ID when message prefixes match exactly.
    </td>
    <td width="50%">
      <strong>Isolated Homes, Multi-Plan & Warm Reuse</strong><br>
      Separates XDG state per account, supports choosing between Personal and Business plans on the same Google ID, and keeps idle isolated <code>agy server</code> processes warm for 15 minutes.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong><code>agy-gateway-acp</code> Multiplexer</strong><br>
      Provides atomic account reservation, base-model normalization, and transparent mid-session account failover across official <code>agy --no-server acp</code> instances.
    </td>
    <td width="50%">
      <strong>Bilingual Dual-Theme Console</strong><br>
      Zero-dependency English and Korean UI with <code>light-dark()</code> System/Light/Dark themes and cross-tab sync.
    </td>
  </tr>
</table>

## Quick Start

**Requirements**

- Node.js `>=24.0.0` (uses built-in `node:sqlite`, zero runtime npm dependencies)
- Official `agy` CLI installed at `/opt/homebrew/bin/agy`, `/usr/local/bin/agy`, `$HOME/.antigravity/antigravity/bin/agy`, `$HOME/.local/bin/agy`, on `PATH`, or specified via `AGY_BIN`

```bash
git clone https://github.com/sobamemil/agy-gateway.git
cd agy-gateway
npm install
npm run build
npm start
```

Verify the loopback daemon and open the web console at `http://127.0.0.1:2466`:

```bash
curl http://127.0.0.1:2466/health
```

Development scripts:

```bash
npm run typecheck   # tsc --noEmit
npm test            # tsc, then node --test dist/test/*.test.js
```

## Terminal CLI (`run`, `list`, `doctor`)

Start the loopback daemon with `agy-gateway`, `agy-gateway serve`, or `agy-gateway start`. From a source checkout, substitute `node dist/server/main.js` for `agy-gateway`. In another terminal, try the following commands.

```bash
agy-gateway list
agy-gateway run
agy-gateway run --bucket gemini --model gemini-4-neon -- --version
agy-gateway run --account work
agy-gateway doctor
agy-gateway doctor --fix
```

- `run` (alias `exec`) reserves an account using the daemon's quota policy and runs the official CLI in your terminal. Choose `--bucket auto` (default), `gemini`, or `3p`. The router uses `--model` as a hint. Arguments after `--` go directly to `agy`. Pin an eligible account by exact ID or case-insensitive alias with `--account`.
- `list` (aliases `ls` and `accounts`) shows account status and remaining five-hour and weekly quotas. Both commands use `AGY_GATEWAY_URL` (default `http://127.0.0.1:2466`) and `AGY_GATEWAY_AUTH_TOKEN`. Override them with `--gateway-url` and `--auth-token`. Prefer the environment for credentials to avoid shell history.
- `doctor` checks isolated homes under `$AGY_GATEWAY_HOME/accounts` offline. It exits with 1 if issues remain. `--fix` restores private directories, mode `0700`, and shared links, and removes a `Library` symlink, a `Library/Keychains` symlink, `.cache` or `.cache/homebrew` symlinks, or any symlink under `Library/` that is dangling/unresolvable or points outside the isolated home. Review non-directory `Library`, `.cache`, or `.cache/homebrew` paths, real `Library/Keychains` entries, `Library/` trees exceeding the bounded depth (`8`) or entry count (`10,000`) fail-closed limits, or local content reported as conflicts manually.

**Shared development settings.** Isolated launches repair links to existing host paths for `.gemini/config/{rules,skills}`, `.gemini/antigravity-cli/{skills,hooks,knowledge}`, `.gitconfig`, `.gitignore_global`, `.config/git`, and `.ssh`. These links grant access to host SSH credentials and hooks. Writes through them affect the host. Use trusted projects and tooling. Login state, settings, conversations and installation IDs stay separate.

Isolated children set `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` so `agy` stores OAuth tokens strictly inside each isolated home without touching OS keyrings (avoiding macOS default keychain reset prompts when `$HOME/Library/Keychains` is absent), and point `HOMEBREW_CACHE` at `$XDG_CACHE_HOME/homebrew`. On Linux, isolated children also drop `DBUS_SESSION_BUS_ADDRESS` and `GNOME_KEYRING_CONTROL`. Isolated launches forbid a `Library` symlink, non-directory `Library`, `.cache`, or `.cache/homebrew` paths, `.cache` or `.cache/homebrew` symlinks, `Library/Keychains`, unresolvable/dangling symlinks under `Library/`, and symlinks under `Library/` pointing outside the isolated home, while allowing a real local `Library/` directory created by macOS tools (such as `Library/Caches/`) within bounded scan limits (`8` depth, `10,000` entries). Existing isolated homes with a legacy `antigravity-oauth-token-unified` fallback token are migrated automatically on launch or `doctor --fix`. Host accounts bypass home repair and keep their OS keyring settings.

**Multi-plan & Business accounts.** If one Google account has multiple plans (such as Personal and Business Team plans with separate quotas), add the account once per plan under distinct aliases. After pasting the OAuth code, the console displays the CLI's plan picker (`Select a plan:`) so you can bind each alias to a different plan. Duplicate registrations of the same Google email and plan are rejected (`409 duplicate_account`) and cleaned up automatically. Gemini-only plans (such as Business Team without 3P quota buckets or weekly-only Starter tiers) keep full Gemini quota tracking and routing while marking unsupported 3P windows as disabled.

## Client Setup

| Client | Target | Notes |
| --- | --- | --- |
| OpenAI REST / `curl` | `http://127.0.0.1:2466/v1/chat/completions` | Supports `stream: true` SSE and `reasoning_effort` |
| OpenAI Python SDK | `base_url="http://127.0.0.1:2466/v1"` | Placeholder key works on loopback when auth token is unset |
| OpenCode | `@ai-sdk/openai-compatible` provider | Copy ready config from the **API & Clients** tab |
| ACP clients | `agy-gateway-acp --bucket auto\|gemini\|3p` | Forwards trailing args to `agy --no-server acp` |

### `curl`

```bash
curl http://127.0.0.1:2466/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-helium",
    "messages": [{"role": "user", "content": "What does the gateway bind to by default?"}]
  }'
```

Pass `X-Session-Id` or `prompt_cache_key` as HTTP request headers to explicitly pin a conversation thread across turns.

### OpenAI Python SDK

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:2466/v1",
    api_key="agy-local",
)
res = client.chat.completions.create(
    model="gemini-4-neon",
    messages=[{"role": "user", "content": "Hello"}],
)
print(res.choices[0].message.content)
```

### OpenCode (`opencode.json`)

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "agy": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "AGY Gateway",
      "options": {
        "baseURL": "http://127.0.0.1:2466/v1",
        "apiKey": "agy-local"
      },
      "models": {
        "gemini-4-neon": { "name": "Gemini 4 Neon" }
      }
    }
  }
}
```

### ACP Multiplexer (`agy-gateway-acp`)

```bash
agy-gateway-acp --bucket auto
agy-gateway-acp --bucket gemini
agy-gateway-acp --bucket 3p --verbose
agy-gateway-acp --no-failover
agy-gateway-acp --legacy-models
agy-gateway-acp --help
agy-gateway-acp --version
```

`--bucket` defaults to `auto`. The wrapper reserves an account from the daemon, checks local SQLite for an optional proxy URL, strips inherited gateway and secret variables, and launches `agy --no-server acp` with that account's isolated `HOME` and XDG directories. It fails closed on daemon errors, redirects, timeouts, or unconfirmed reservations.

Idle ACP tabs use no inference slots. Only active `session/prompt` turns share the per-account limit with `/v1` requests. New ACP sessions prefer accounts with free slots. When all eligible accounts are busy, the gateway picks the least loaded one and uses open tab counts to break ties. Each tab stays on its selected account for prompt cache reuse until failover.

With a v0.6.0 daemon, account failover is enabled by default and requires no client plugin. The wrapper keeps the ACP connection and session ID, starts a fresh official CLI session, and restores the model, thinking level, and mode. It can switch accounts up to twice per prompt for rate limits, authentication failures, or transient errors. Account validation and terms violations stop failover.

- Before a tool call, permission request, or visible output, the wrapper retries the prompt with its original request ID.
- After any of those events, the wrapper returns the interrupted turn with a notice. The next prompt uses the replacement account. The wrapper never replays the interrupted work.
- A replacement receives up to 12,000 characters of redacted recent conversation and tool names with its first prompt. Tool results and thought text are excluded. If no replacement is available or setup fails, the wrapper returns an error and closes the connection.

Use `--no-failover` to stay on the selected account and retain model normalization. `--legacy-models` also disables failover and passes stdio through unchanged.

By default, `agy-gateway-acp` omits deprecated `result.models` on `session/new` and `session/load` responses when `result.configOptions` already provides a non-empty `select` option with `category: "model"`. Modern ACP harnesses then show clean base models with a separate thinking selector instead of duplicate suffixed model entries.

## Architecture

```text
OpenAI clients (curl, SDKs, OpenCode)       ACP clients (agy-gateway-acp)
                  |                                       |
                  +-------------------+-------------------+
                                      v
                        agy-gateway loopback daemon
                      (127.0.0.1:2466, SQLite state)
                            |                 |
                            v                 v
                isolated agy CLI homes    local web console
               (`$HOME/.agy-gateway/accounts`) (EN/KO, light/dark)
```

## Configuration & Reference

### Core Server Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `AGY_GATEWAY_PORT` | `2466` | Listen port (`0` to `65535`). `0` picks an ephemeral port |
| `AGY_GATEWAY_HOST` | `127.0.0.1` | Bind address. Non-loopback requires explicit override and token |
| `AGY_GATEWAY_ALLOW_NON_LOOPBACK` | unset | Set to `1` to allow non-loopback binds (requires `AGY_GATEWAY_AUTH_TOKEN`) |
| `AGY_GATEWAY_AUTH_TOKEN` | unset | Optional bearer token for `/api/*` and `/v1/*` (mandatory for non-loopback) |
| `AGY_GATEWAY_HOME` | `$HOME/.agy-gateway` | State root directory and isolated account home parent |
| `AGY_GATEWAY_DB_PATH` | `$HOME/.agy-gateway/state.db` | SQLite state database path |
| `AGY_GATEWAY_REQUEST_TIMEOUT_MS` | `300000` | Print-mode timeout for one `agy` request in milliseconds |
| `AGY_BIN` | auto-detected | Explicit path to the official `agy` binary |

### Routing Policy Overview

The default `auto` policy keeps sticky multi-turn conversations pinned to the same account, prioritizes draining 5-hour windows resetting within 60 minutes or weekly windows within 12 hours, and scores remaining candidates by headroom, free concurrency slots, and upcoming resets (up to a 15-point bonus). Manual policies (`fill_first`, `reset_drain`, `highest_remaining`) can be toggled from the **Settings** tab or `PATCH /api/settings`.

The web console resolves its initial locale from `?lang=en|ko` (session-only override), `localStorage` key `agy-gateway-lang`, then `navigator.language` (Korean for `ko*`, English otherwise). Switching language in **Settings** updates the UI live and preserves unsaved routing drafts.

<details>
<summary>ACP CLI environment variables (<code>src/acp/cli.ts</code>, <code>src/acp/daemon-client.ts</code>)</summary>

| Variable | Default | Description |
| --- | --- | --- |
| `AGY_GATEWAY_URL` | `http://127.0.0.1:<AGY_GATEWAY_PORT or 2466>` | Daemon URL for reservation and lifecycle events. Plain HTTP with bearer auth is restricted to loopback hosts |
| `AGY_GATEWAY_PORT` | `2466` | Derives the default daemon URL when `AGY_GATEWAY_URL` is unset |
| `AGY_GATEWAY_AUTH_TOKEN` | unset | Bearer token sent to the daemon. Whitespace and control characters are rejected |
| `AGY_GATEWAY_HOME` | `$HOME/.agy-gateway` | Used with `AGY_GATEWAY_DB_PATH` to locate `state.db` for proxy lookup |
| `AGY_GATEWAY_DB_PATH` | `$AGY_GATEWAY_HOME/state.db` | SQLite database path read for per-account proxy URLs before launch |
| `AGY_BIN` | auto-detected | Explicit path to the `agy` binary |

</details>

<details>
<summary>Runtime SQLite settings and fixed limits (<code>PATCH /api/settings</code>)</summary>

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `strategy` | `auto` | `auto`, `fill_first`, `reset_drain`, `highest_remaining` | Active account selection policy |
| `reservePct` | `10` | `0` to `100` | Quota reserve floor in percent |
| `maxConcurrentPerAccount` | `2` | `1` to `20` | Strict cap for `/v1` requests including active ACP turns in the count. Soft limit for ACP admission |
| `defaultCooldownMin` | `15` | `1` to `1440` | Base cooldown after rate limits, doubling up to 60 minutes |
| `usagePollIntervalSec` | `300` | `5` to `3600` | Automatic quota polling cadence |
| `preferEarlierReset` | `true` | boolean | `fill_first` tie-break favoring earlier quota resets |
| `stickyCacheEnabled` | `true` | boolean | Enable multi-turn conversation pinning |
| `stickyCacheTtlMin` | `30` | `5` to `240` | Sticky cache entry TTL in minutes |
| `warmServerEnabled` | `true` | boolean | Reuse warm `agy server` processes for isolated accounts only |
| `streamIdleTimeoutSec` | `180` | `30` to `1800` | Streaming idle watchdog timeout (rebases on host sleep jumps) |

Fixed limits: max failover hops `2`, sticky cache capacity `500` entries, warm server idle timeout `900000` ms (15 minutes), print watchdog tick `1000` ms.

</details>

<details>
<summary>Model catalog and reasoning effort suffixes (<code>GET /v1/models</code>)</summary>

| Model ID | Display label | `agy_bucket` |
| --- | --- | --- |
| `gemini-4-neon` | Gemini 4 Neon | `gemini` |
| `gemini-4-carbon` | Gemini 4 Carbon | `gemini` |
| `gemini-4-hydrogen` | Gemini 4 Hydrogen | `gemini` |
| `gemini-helium` | Gemini Helium | `gemini` |
| `claude-opus-5-5` | Claude Opus 5.5 | `3p` |
| `claude-sonnet-5-5` | Claude Sonnet 5.5 | `3p` |

Any catalog model ID may append a reasoning effort suffix (`none`, `low`, `medium`, `high`, `xhigh`, `max`), such as `gemini-4-neon-high`. An explicit `reasoning_effort` field (or `reasoningEffort` / `effort`) in the request body takes precedence over the suffix.

</details>

<details>
<summary>Complete HTTP API endpoints (<code>/health</code>, <code>/v1/*</code>, <code>/api/*</code>)</summary>

| Method and Path | Description |
| --- | --- |
| `GET /health` | Service status, name, version (`0.7.2`), and uptime |
| `GET /v1/models` | OpenAI-compatible model catalog with `agy_bucket` |
| `POST /v1/chat/completions` | Chat completion endpoint (streaming SSE or JSON, optional `reasoning_effort`) |
| `GET /api/overview` | Auth state, model count, account summary, active requests, and daily totals |
| `GET /api/analytics?range=24h\|7d\|30d` | Summary metrics, time-series buckets, model share, account stats, and reference API pricing estimates |
| `GET /api/logs` | Recent request logs (limit up to `500`) |
| `GET`, `PATCH`, `PUT /api/settings` | Read or update runtime routing and optimization settings |
| `GET /api/accounts` | List configured accounts with quota snapshots |
| `POST /api/accounts/import-host` | Import the existing host `agy` login as a `host` account |
| `POST /api/accounts/login/start` | Start a browserless isolated account login session |
| `POST /api/accounts/login/:sessionId/code` | Submit the verification code for an active login session (returns `status: "plan_selection_required"` with `planPrompt` when the Google account has multiple plans) |
| `POST /api/accounts/login/:sessionId/plan` | Submit `{ planIndex }` to select a plan when `code` returned `plan_selection_required` |
| `POST /api/accounts/login/:sessionId/cancel` | Cancel an active login session |
| `GET`, `PATCH`, `PUT`, `DELETE /api/accounts/:id` | Read, edit alias/proxy, pause/resume, or delete an account |
| `PUT`, `POST /api/accounts/reorder` | Update account priority order |
| `POST /api/accounts/:id/refresh` | Refresh quota for a single account |
| `POST /api/accounts/refresh-all` | Refresh quota for all accounts |
| `GET`, `POST /api/router/select` | Inspect or reserve an account. POST accepts `excludeAccountIds` (up to 20 nonempty IDs of at most 128 characters, duplicates ignored) and `model` to resolve `auto` to `gemini` or `3p` |
| `POST /api/events/acp` | Register an open session with `session_start`. Send `turn_start` and `turn_end` with `sessionId` and `accountId` for each prompt. `session_release` and `session_end` close the session and any active turn. `account_error` takes `sessionId`, `accountId`, `bucket`, `errorKind` and optional `model`, `error`, `failoverAttempts`, `releaseSession`. It applies account policy, logs a redacted error and closes the session unless `releaseSession` is false |

</details>

## Security Model

- **Loopback default:** Binds to `127.0.0.1:2466`. Without `AGY_GATEWAY_ALLOW_NON_LOOPBACK=1`, requests carrying non-loopback `Host` or `Origin` headers are rejected.
- **Bearer auth enforcement:** Non-loopback binds require both `AGY_GATEWAY_ALLOW_NON_LOOPBACK=1` and a non-empty `AGY_GATEWAY_AUTH_TOKEN`. When enabled, `/api/*` and `/v1/*` verify `Authorization: Bearer <token>` in constant time.
- **Strict request validation:** State-mutating `/api` and `/v1` requests with a body require a JSON `Content-Type`.
- **Isolated child environments:** Child `agy` processes receive `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, and `HOMEBREW_CACHE` scoped to the account directory, plus `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` for isolated accounts so OS keychains are never touched. Inherited proxy variables, `AGY_GATEWAY_*` keys, `AGY_AUTH_TOKEN`, and `Authorization` are stripped before per-account proxy settings are applied.
- **Secret redaction:** OAuth codes, bearer tokens, labelled secrets, URL query credentials, and proxy userinfo are redacted before truncation in logs, error details, and API responses.
- **Local storage permissions:** Gateway state resides under `$HOME/.agy-gateway` with directory mode `0700`. Optional per-account proxy URLs stay in local SQLite, and redacted proxy strings are refused at launch.

## Disclaimer

`agy-gateway` is an unofficial local utility that wraps the official `agy` CLI. It is not affiliated with, endorsed by, or sponsored by Google. Users are solely responsible for reviewing and complying with all applicable terms of service before installing or running this software.

## License

MIT. See [LICENSE](LICENSE).
