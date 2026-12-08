# stepfun-provider

[StepFun (阶跃星辰)](https://platform.stepfun.com/) provider for pi — Step 5 / Step 5 Preview / Step 3.7 Flash / Step 3.5 Flash models via the OpenAI-compatible Chat Completions API, with runtime model discovery.

## Why this exists

pi ships no built-in StepFun provider. StepFun's `POST https://api.stepfun.com/v1/chat/completions` is OpenAI-compatible (system/user/assistant/tool roles, `tools`, `reasoning_effort`, prompt caching), so a thin provider registration is all that is needed — plus a working model catalog. This extension registers a `stepfun` provider and **discovers the model list at runtime** from `GET https://api.stepfun.com/v1/models`, so new releases appear without an extension update.

Provider id: `stepfun`.

## Features

- **Runtime model discovery** — `/v1/models` is richer than its API-reference example suggests: for chat models it also returns `max_input_tokens`, `max_output_tokens`, `enable_vision_input`, `enable_reason`, `supported_protocols` and `reasoning_effort_support_list`. All of those are read straight from the API.
- **Chat-only filtering** — speech models (`语音合成`/`语音识别`/`实时语音`) and search helpers carry no `supported_protocols`, so only models advertising a `chat` protocol are registered.
- **Reasoning support** — a model's `reasoning_effort_support_list` (`low`/`medium`/`high`/`xhigh`/`max`) is translated onto pi's thinking levels; thinking output is read from StepFun's `reasoning_content` field and replayed in the same shape.
- **Cache-first startup** — `~/.pi/agent/stepfun-models.cache.json`, background refresh on later starts, static fallback when the endpoint is unreachable.
- **Discovery toggle** — `STEPFUN_DISCOVERY=off` skips all network calls.
- **Model filter, endpoint override and per-model parameter pinning** via `~/.pi/agent/stepfun-config.json`.

## Models

Discovered at runtime; the table below is the shipped fallback catalog (verified against a live key, Dec 2026).

| Model | Context | Max Output | Image | Reasoning | `reasoning_effort` |
|-------|---------|------------|-------|-----------|--------------------|
| `step-5` | 1M | 64K | ✓ | ✓ | `low`…`max` |
| `step-5-preview` | 1M | 64K | ✓ | ✓ | `low`/`medium`/`high` |
| `step-3.7-flash` | 256K | 32K | ✓ | ✓ | `low`/`medium`/`high` |
| `step-3.5-flash` | 256K | 32K | ✗ | ✓ | `low`/`medium`/`high` |
| `step-3.5-flash-2603` | 256K | 32K | ✗ | ✓ | `low`/`medium`/`high` |
| `step-gui` | 256K | 32K | ✓ | ✓ | — (API lists none) |
| `step-router-v1` | 256K | 32K | ✗ | ✓ | — (API lists none) |
| `step-1o-turbo-vision` | 32K | 8K | ✓ | ✗ | — |

- **Video input** (`step-5`, `step-5-preview`, `step-3.7-flash`) is a StepFun feature pi cannot send — pi's model config only distinguishes `text` and `image`.
- **Max output** comes from the API for `step-5` / `step-5-preview` (64000). The other models do not report it, so the catalog pins them at 32K (8K for `step-1o-turbo-vision`); raise them with `overrides` if you need more (the API accepts values well above the documented 64K cap).
- **`step-router-v1`** is documented as callable only through the Step Plan channel, but this account's `/v1/models` advertises `chat` and `/v1` answers it, so it is kept. Models without a `reasoning_effort` list get no effort field at all, so the model applies its own default depth.
- **Speech models** (`stepaudio-*`, `step-tts-*`, `step-asr-*`, `step-1o-audio`, `step-audio-*`, `stepaudio-3-*`) are never registered: they publish no `chat` protocol.

Costs are shown in USD per million tokens, converted from StepFun's RMB pricing at ¥7.2/US$ (input / output / cache-hit): `step-5` and `step-5-preview` 0.97 / 2.78 / 0.10, `step-3.7-flash` 0.19 / 1.13 / 0.04, `step-3.5-flash(-2603)` 0.10 / 0.29 / 0.02, `step-1o-turbo-vision` 0.35 / 1.11 / 0.07. `step-gui` and `step-router-v1` are not on the public pricing page, so they report 0.

## Setup

Get an API key at the [StepFun key management page](https://platform.stepfun.com/interface-key).

### Option A: `/login` command (recommended)

```
/login → "Use an API key" → stepfun → paste key
```

### Option B: Environment variable

```bash
export STEPFUN_API_KEY="..."   # namespaced to this provider
# or the name StepFun's own docs use:
export STEP_API_KEY="..."
```

## Usage

```bash
pi
/model stepfun/step-5
/model stepfun/step-3.7-flash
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

Cache-first startup: a warm cache registers instantly and then refreshes in the background; a cold start fetches synchronously (8 s timeout) and falls back to cache, then to the static catalog.

```bash
export STEPFUN_DISCOVERY=off   # use cache/fallback only
```

### Model filter, endpoint and parameter overrides

`~/.pi/agent/stepfun-config.json`:

```json
{
  "baseUrl": "https://api.stepfun.com/v1",
  "include": ["^step-"],
  "exclude": ["preview"],
  "overrides": {
    "step-gui": { "maxTokens": 65536 },
    "step-3.5-flash": { "efforts": ["low", "high"] }
  }
}
```

- `baseUrl` — override the API endpoint. `STEPFUN_BASE_URL` env var takes precedence (quick proxy swaps).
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

Other StepFun endpoints (`/v1/messages` for Anthropic `messages`, `/v1/responses` for OpenAI `responses`, `/step_plan/v1` for the Step Plan channel) are out of scope for this provider — switch to them with `baseUrl` + a matching `api` if you need them.

## Install

```bash
pi install https://github.com/Traveler0014/pi-providers.git
```

## License

MIT
