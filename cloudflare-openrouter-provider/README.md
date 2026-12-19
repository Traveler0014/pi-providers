# cloudflare-openrouter-provider

[Cloudflare AI Gateway](https://developers.cloudflare.com/ai-gateway/) provider for pi — access [OpenRouter](https://openrouter.ai) models via Cloudflare AI Gateway's OpenAI passthrough, with runtime model discovery.

## Features

- **Runtime model discovery** — fetches the live model catalog at startup, so
  new flagship releases from Anthropic / OpenAI / Google / Moonshot / MiniMax /
  Qwen / Z.ai appear automatically without a code change. The catalog is
  fetched from the gateway (`{baseUrl}/models`) when a gateway URL is
  configured, and otherwise (or on failure) from OpenRouter's public
  `https://openrouter.ai/api/v1/models` — no account/gateway ids or auth
  needed for the model list. OpenRouter's response is richer than DashScope's:
  `context_length`, `top_provider.max_completion_tokens`, per-token `pricing`
  (`prompt`, `completion`, `input_cache_read`, `input_cache_write`),
  `architecture.input_modalities` and `supported_parameters` are read directly,
  so discovered models carry accurate context windows, max output, pricing and
  modality.
- **Discovery cache** — discovered models are cached to
  `~/.pi/agent/cloudflare-openrouter-models.cache.json` (project-level override
  at `.pi/cloudflare-openrouter-models.cache.json`). A warm cache lets pi start
  instantly and refresh in the background, instead of blocking startup on the
  network.
- **Graceful fallback** — if both catalog sources are unreachable, the provider
  falls back to the cached list, then to a static snapshot, so pi never fails
  to start because of a flaky endpoint.
- **Discovery toggle** — set `CLOUDFLARE_DISCOVERY=off` to skip network calls
  entirely and rely on cache/fallback (useful when startup latency matters).

## Models

The model list is discovered at runtime. The default filter keeps only the
current-and-future flagship generations from the supported vendors (52 models
as of 2026-12; verified against the live catalog):

| Vendor | Families (default include) |
|--------|----------------------------|
| Anthropic | `claude-[a-z]+-[5-9]` (opus / sonnet / fable / mythos / haiku, gen 5+) |
| OpenAI | `gpt-[6-9]`, `o[3-9]` |
| Google | `gemini-[4-9]` |
| Moonshot | `kimi-k(2\.7\|[3-9])` (k2.7-code, k3+) |
| MiniMax | `minimax-m[3-9]` |
| Qwen | `qwen(3\.[7-9]\|[4-9])` (qwen3.7+ / qwen4+) |
| Z.ai | `glm-5\.[3-9]` |

OpenRouter routing variants (`:free`, `:nitro`, `:batch`, `:tee`, `:exacto`,
`:online`), `-image` output models and `-legal` mirrors are excluded by
default. Legacy generations are excluded too; widen or narrow with the config
file. The static fallback (used only when discovery is off and no cache exists)
includes one entry per current flagship family.

## Discovery

### How it works

At startup the provider:

1. Reads the cache (project-level `.pi/` overrides user-level `~/.pi/agent/`).
   If present, applies the include/exclude filter and registers those models
   immediately (no network wait).
2. If discovery is on (default):
   - **Cache hit** → refreshes in the background; on success updates the cache
     (the current session keeps the cached list; the next startup picks up the
     fresh list). On failure, keeps the cache.
   - **Cache miss** → fetches synchronously; on success registers + caches, on
     failure registers the filtered static snapshot.
3. If discovery is off: uses the filtered cache if present, else the filtered
   static snapshot.

Discovery tries two sources in order, each bounded by 10s:

1. **Public catalog** — `GET https://openrouter.ai/api/v1/models`, no auth.
   The freshest copy of the catalog (the gateway's proxied list can lag behind
   it — observed 2026-12: 446 vs 477 ids).
2. **Gateway** — `GET {baseUrl}/models` with the gateway bearer token. Used
   only when the gateway URL is configured (i.e. account + gateway ids
   resolved) and the public catalog is unreachable (e.g. a network that only
   reaches Cloudflare).

The include/exclude filter is applied on every path — live discovery, the
cache and the static snapshot — so a config change takes effect on the next
startup without waiting for a refresh. If the filter matches nothing, the
unfiltered list is kept (never an empty provider).

### Toggling discovery

```bash
# Disable discovery (use cache/fallback only)
export CLOUDFLARE_DISCOVERY=off
```

Accepted values: `off`, `0`, `false` disable it; anything else (including
unset) leaves it on.

### Provider config

Override the endpoint and/or model filter via a user-level config file at
`~/.pi/agent/cloudflare-openrouter-config.json`:

```json
{
  "baseUrl": "https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/openrouter/v1",
  "include": ["^anthropic/claude-", "^openai/gpt-"],
  "exclude": [":free$", ":nitro$", ":batch$", ":tee$", "-image$"]
}
```

- **`baseUrl`** — override the API endpoint. Useful when you want to hard-code
  the gateway URL instead of composing it from env vars.
- **`include`** — regex sources; an id is kept when **any** matches. Empty or
  omitted = keep all.
- **`exclude`** — regex sources; an id is dropped when **any** matches. Empty
  or omitted = drop none. Invalid regex patterns are skipped instead of
  breaking startup.
- **`maxOutputCap`** — ceiling for `model.maxTokens`, default `65536`. pi sends
  `model.maxTokens` as `max_tokens` on every request and OpenRouter rejects a
  request (402) when the credit balance cannot cover `max_tokens × output
  price`; the live catalog's raw ceilings (e.g. gemini-4-neon 943,718) would
  therefore fail on a modest balance. Raise it (or pin one model with
  `overrides[id].maxTokens` in a custom build) when your balance is large.

`baseUrl` precedence: `CLOUDFLARE_BASE_URL` env var > config file `baseUrl` >
default composed from `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_GATEWAY_ID`. Each id
is read from the process env first, then from the stored credential's `env`
object in `auth.json` (matching pi's built-in `cloudflare-ai-gateway` provider).
Use the env var for quick temporary swaps and the config file for long-term
moves.

A malformed config file falls back to defaults, so pi still starts.

### Cache files

| Path | Scope | Read/Write |
|------|-------|------------|
| `~/.pi/agent/cloudflare-openrouter-models.cache.json` | user (global) | read + write |
| `<project>/.pi/cloudflare-openrouter-models.cache.json` | project (override) | read only |

To pin a specific model set for a project, drop a cache file at the project
path; it takes precedence and is never overwritten by background refresh.

## Prerequisites

1. **Cloudflare account** with AI Gateway enabled
2. **AI Gateway** created at [dash.cloudflare.com](https://dash.cloudflare.com) → AI → AI Gateway
3. **OpenRouter upstream** configured in the gateway:
   - **Stored BYOK** (recommended): Store your OpenRouter API key in the AI Gateway dashboard
   - **Unified Billing**: Cloudflare account is billed directly (no upstream key needed)

## Setup

### Environment Variables (required for gateway requests)

```bash
export CLOUDFLARE_ACCOUNT_ID="your-account-id"    # dashboard overview page
export CLOUDFLARE_GATEWAY_ID="your-gateway-slug"  # AI → AI Gateway
```

Both may also be stored in the credential's `env` object in `auth.json`
(pi's built-in provider convention). Without them the model list is still
discovered from the public catalog, but chat requests cannot reach the gateway.

### API Key Configuration

Use `/login` to store your Cloudflare API token:

```
/login → "Use an API key" → Cloudflare AI Gateway (OpenRouter) → paste token
```

Key is stored in `~/.pi/agent/auth.json`.

## Usage

```bash
# Select a model
/model cloudflare-openrouter/anthropic/claude-opus-5.5

# Or specify via CLI
pi --provider cloudflare-openrouter --model "anthropic/claude-opus-4.6"
```

## Auth Details

- **Gateway auth:** `Authorization: Bearer <cloudflare-api-token>` (standard Bearer auth)
- **Base URL:** `https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/openrouter/v1`
- **API format:** OpenAI Chat Completions compatible (OpenRouter passthrough)
- **Thinking:** OpenRouter-style `reasoning: { effort }` for reasoning models

## Compat Settings

```typescript
{
  supportsDeveloperRole: true,              // OpenAI-style developer role
  maxTokensField: "max_completion_tokens",  // OpenRouter accepts max_completion_tokens
  thinkingFormat: "openrouter",             // reasoning: { effort: "high" }
}
```

## Install

```bash
# Via pi (recommended)
pi install https://github.com/Traveler0014/pi-providers.git

# Manual
cp index.ts ~/.pi/agent/extensions/cloudflare-openrouter-provider.ts
```

## License

MIT
