# stepfun-provider

[StepFun (阶跃星辰)](https://platform.stepfun.com/) provider for pi — Step 5 / Step 5 Preview / Step 3.7 Flash / Step 3.5 Flash models via the OpenAI-compatible Chat Completions API, on both the pay-as-you-go and the Step Plan subscription channels, with runtime model discovery.

## Why this exists

pi ships no built-in StepFun provider. StepFun's `POST https://api.stepfun.com/v1/chat/completions` is OpenAI-compatible (system/user/assistant/tool roles, `tools`, `reasoning_effort`, prompt caching), so a thin provider registration is all that is needed — plus a working model catalog. This extension registers a `stepfun` provider and **discovers the model list at runtime** from `GET https://api.stepfun.com/v1/models`, so new releases appear without an extension update.

### Two channels, one key

StepFun sells the same models two ways, at two endpoints that are not interchangeable — and which endpoint you call decides who pays. Both are registered:

| Provider id | Channel | Base URL | Billed from |
|-------------|---------|----------|-------------|
| `stepfun` | Pay-as-you-go | `https://api.stepfun.com/v1` | account balance (CNY/token) |
| `stepfun-plan` | [Step Plan](https://platform.stepfun.com/step-plan) subscription | `https://api.stepfun.com/step_plan/v1` | Step Plan credits |

A single API key works for both; the plan provider reuses the pay-as-you-go credential (and env vars) when it has no credential of its own.

## Features

- **Two channels registered** — `stepfun` (pay-as-you-go) and `stepfun-plan` (Step Plan). Picking the wrong one changes the billing, not the request shape.
- **Plan catalog merge** — the plan endpoint's `/models` only lists the models the current subscription exposes (two, with no active plan), so the documented plan catalog is the base list and discovered ids are appended instead of replacing it.
- **Runtime model discovery** — `/v1/models` is richer than its API-reference example suggests: for chat models it also returns `max_input_tokens`, `max_output_tokens`, `enable_vision_input`, `enable_reason`, `supported_protocols` and `reasoning_effort_support_list`. All of those are read straight from the API.
- **Chat-only filtering** — speech models (`语音合成`/`语音识别`/`实时语音`) and search helpers carry no `supported_protocols`, so only models advertising a `chat` protocol are registered.
- **Reasoning support** — a model's `reasoning_effort_support_list` (`low`/`medium`/`high`/`xhigh`/`max`) is translated onto pi's thinking levels; thinking output is read from StepFun's `reasoning_content` field and replayed in the same shape.
- **Cache-first startup** — `~/.pi/agent/stepfun-models.cache.json` and `stepfun-plan-models.cache.json`, background refresh on later starts, static fallback when the endpoint is unreachable.
- **Discovery toggle** — `STEPFUN_DISCOVERY=off` skips all network calls (both channels).
- **Model filter, endpoint override and per-model parameter pinning** via `~/.pi/agent/stepfun-config.json`, configured per channel.

## Models

### `stepfun` (pay-as-you-go)

Discovered at runtime; the table below is the shipped fallback catalog (verified against a live key, Dec 2026).

| Model | Context | Max Output | Image | Reasoning | `reasoning_effort` |
|-------|---------|------------|-------|-----------|--------------------|
| `step-5` | 1M | 64K | ✓ | ✓ | `low`…`max` |
| `step-5-preview` | 1M | 64K | ✓ | ✓ | `low`/`medium`/`high` |
| `step-3.7-flash` | 256K | 32K | ✓ | ✓ | `low`/`medium`/`high` |
| `step-3.5-flash` | 256K | 32K | ✗ | ✓ | `low`/`medium`/`high` |
| `step-3.5-flash-2603` | 256K | 32K | ✗ | ✓ | `low`/`medium`/`high` |
| `step-gui` | 256K | 32K | ✓ | ✓ | — (API lists none) |
| `step-router-v1` | 256K | 64K | ✗ | ✓ | — (API lists none) |
| `step-1o-turbo-vision` | 32K | 8K | ✓ | ✗ | — |

- **Video input** (`step-5`, `step-5-preview`, `step-3.7-flash`) is a StepFun feature pi cannot send — pi's model config only distinguishes `text` and `image`.
- **Max output** comes from the API for `step-5` / `step-5-preview` (64000). The other models do not report it, so the catalog pins them at 32K (8K for `step-1o-turbo-vision`); raise them with `overrides` if you need more (the API accepts values well above the documented 64K cap).
- **`step-router-v1`** is documented as callable only through the Step Plan channel, but this account's `/v1/models` advertises `chat` and `/v1` answers it, so it is kept on both channels. Models without a `reasoning_effort` list get no effort field at all, so the model applies its own default depth.
- **Speech models** (`stepaudio-*`, `step-tts-*`, `step-asr-*`, `step-1o-audio`, `step-audio-*`, `stepaudio-3-*`) are never registered: they publish no `chat` protocol.

Costs are shown in USD per million tokens, converted from StepFun's RMB pricing at ¥7.2/US$ (input / output / cache-hit): `step-5` and `step-5-preview` 0.97 / 2.78 / 0.10, `step-3.7-flash` 0.19 / 1.13 / 0.04, `step-3.5-flash(-2603)` 0.10 / 0.29 / 0.02, `step-1o-turbo-vision` 0.35 / 1.11 / 0.07. `step-gui` and `step-router-v1` are not on the public pricing page, so they report 0.

### `stepfun-plan` (Step Plan)

The [documented plan model set](https://platform.stepfun.com/docs/zh/step-plan/integrations/reasoning-api), all six verified callable on `/step_plan/v1` (Dec 2026). Specs match the table above; the catalog is the base list because the plan endpoint's `/models` under-reports it.

| Model | Context | Max Output | Image | Reasoning | `reasoning_effort` |
|-------|---------|------------|-------|-----------|--------------------|
| `step-5` | 1M | 64K | ✓ | ✓ | `low`…`max` |
| `step-5-preview` | 1M | 64K | ✓ | ✓ | `low`/`medium`/`high` |
| `step-3.7-flash` | 256K | 32K | ✓ | ✓ | `low`/`medium`/`high` |
| `step-3.5-flash-2603` | 256K | 32K | ✗ | ✓ | `low`/`medium`/`high` |
| `step-3.5-flash` | 256K | 32K | ✗ | ✓ | `low`/`medium`/`high` |
| `step-router-v1` | 256K | 64K | ✗ | ✓ | — (not reported) |

- **Reasoning** — the plan endpoint reports no `reasoning_effort` list for `step-router-v1`, so no effort field is sent for it and the model picks its own routing/depth; the other five carry their lists.
- **Billing** — usage is deducted from Step Plan credits (1M credits = ¥1 of model usage), not from the account balance. `step-router-v1` is billed as whichever model it routed to (`step-5-preview` or `step-3.7-flash`). The USD costs shown are list-price equivalents, kept so pi's cost estimates stay meaningful.
- **`step-router-v1` constraints** — routes automatically between `step-5-preview` and `step-3.7-flash`; on the plan channel `max_tokens` is capped at 64K, image/document content returns `unsupported_content_type`, and the `web_search` tool is rejected. The catalog pins it to text input at 64K output.
- **No active subscription** — without a plan, calls fail with StepFun's own `you have no active step plan subscription` (HTTP 400). The models still appear, so the error surfaces where it belongs instead of the provider silently vanishing.

## Setup

Get an API key at the [StepFun key management page](https://platform.stepfun.com/interface-key). The same key serves both channels; the Step Plan channel additionally needs an active plan subscription.

### Option A: `/login` command (recommended)

```
/login → "Use an API key" → stepfun        # pay-as-you-go
/login → "Use an API key" → stepfun-plan   # Step Plan subscription
```

Logging into `stepfun` alone is enough: `stepfun-plan` borrows that credential when it has none of its own (the reverse does not apply).

### Option B: Environment variable

```bash
# pay-as-you-go
export STEPFUN_API_KEY="..."   # namespaced to this provider
# or the name StepFun's own docs use:
export STEP_API_KEY="..."

# Step Plan (optional — the vars above are used when these are unset)
export STEPFUN_PLAN_API_KEY="..."
export STEP_PLAN_API_KEY="..."
```

## Usage

```bash
pi
/model stepfun/step-5             # pay-as-you-go, billed per token
/model stepfun/step-3.7-flash
/model stepfun-plan/step-5        # Step Plan, billed from subscription credits
/model stepfun-plan/step-router-v1
```

Reasoning depth follows pi's thinking level (`/think`, `--thinking`), mapped onto `reasoning_effort`:

| pi level | `step-5` | `step-5-preview` / `step-3.7-flash` / `step-3.5-flash(-2603)` | `step-gui`, `step-router-v1`, `step-1o-turbo-vision` |
|----------|----------|--------------------------------|------------------|
| off / minimal / low | `low` | `low` | *(field omitted)* |
| medium | `medium` | `medium` | *(omitted)* |
| high | `high` | `high` | *(omitted)* |
| xhigh | `xhigh` | `high` | *(omitted)* |
| max | `max` | `high` | *(omitted)* |

StepFun has no "disable thinking" switch, so `off` maps to the model's cheapest documented effort (`low`) rather than removing the parameter. The mapping is derived per model from `reasoning_effort_support_list`, so a future model that gains `xhigh` needs no code change.

## Discovery

Cache-first startup: a warm cache registers instantly and then refreshes in the background; a cold start fetches synchronously (8 s timeout) and falls back to cache, then to the static catalog. Each channel has its own cache file and refreshes from its own endpoint.

The plan channel refreshes from `GET https://api.stepfun.com/step_plan/v1/models`, which answers but only reports the models the subscription currently exposes. Discovery there therefore **merges**: the documented six-model catalog is always the base list, and any id the endpoint adds but the catalog does not know is appended. A filter that matches nothing leaves the unfiltered list in place rather than registering an empty provider.

```bash
export STEPFUN_DISCOVERY=off   # use cache/fallback only (both channels)
```

### Model filter, endpoint and parameter overrides

`~/.pi/agent/stepfun-config.json` — top-level keys configure `stepfun`, the same keys under `plan` configure `stepfun-plan`:

```json
{
  "baseUrl": "https://api.stepfun.com/v1",
  "include": ["^step-"],
  "exclude": ["preview"],
  "overrides": {
    "step-gui": { "maxTokens": 65536 },
    "step-3.5-flash": { "efforts": ["low", "high"] }
  },
  "plan": {
    "exclude": ["router"],
    "overrides": {
      "step-5": { "maxTokens": 32768 }
    }
  }
}
```

- `baseUrl` — override the channel's API endpoint. `STEPFUN_BASE_URL` / `STEPFUN_PLAN_BASE_URL` env vars take precedence (quick proxy swaps).
- `include` — regex sources; an id is kept when **any** matches. Empty/omitted = keep all.
- `exclude` — regex sources; an id is dropped when **any** matches. Empty/omitted = drop none.
- `overrides` — per-model `contextWindow` / `maxTokens` / `reasoning` / `input` / `efforts` pinning, applied on top of the API metadata and the static catalog. `efforts: []` suppresses `reasoning_effort` entirely. Overrides also re-apply to the cached list, so editing them does not wait for the next refresh.

## Compat

Request shaping follows the documented Chat Completions schema; each flag was checked against the live API:

```typescript
{
  supportsStore: false,                  // no `store` parameter
  supportsDeveloperRole: false,          // documented roles: system / user / assistant / tool
  supportsReasoningEffort: <per-model>,  // true only when the model lists reasoning_effort values
  supportsUsageInStreaming: false,       // no `stream_options`; usage arrives on every chunk anyway
  maxTokensField: "max_tokens",          // `max_completion_tokens` is not documented
  supportsStrictMode: false,
  requiresNonNullAssistantContent: true, // assistant turns with tool_calls use "" (StepFun's own shape)
}
// thinkingFormat is intentionally unset: no `thinking: {...}` field exists,
// so pi sends OpenAI-style `reasoning_effort`.
```

Verified against the live API:

| Check | Result |
|-------|--------|
| Streaming SSE | `usage` on every chunk (incl. `prompt_tokens_details.cached_tokens`); `reasoning` + `reasoning_content` deltas |
| Tool round-trip | assistant `tool_calls` + `role: "tool"` result accepted (`content: ""` and `content: null` both fine) |
| Thinking replay | `reasoning_content` on a replayed assistant turn accepted |
| Image input | `image_url` with a `data:` URL accepted (`step-3.7-flash` answered "red") |
| `developer` role | accepted and honoured, but the documented `system` role is used instead |
| Out-of-range `reasoning_effort` / `max_tokens` | accepted (silently clamped), so no 400s from our mapping |

| Step Plan channel | same request shape on `/step_plan/v1`; streaming with `max_tokens` + `reasoning_effort` accepted (`step-5` at `max`, `step-router-v1` at `high`) |

Other StepFun endpoints (`/v1/messages` and `/step_plan/v1/messages` for Anthropic `messages`, `/v1/responses` for OpenAI `responses`) are out of scope for this provider — switch to them with `baseUrl` + a matching `api` if you need them. DeepSeek-compatible `reasoning_content` is handled on both channels.

## Install

```bash
pi install https://github.com/Traveler0014/pi-providers.git
```

## License

MIT
