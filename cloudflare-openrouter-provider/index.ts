import { readStoredCredential, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Cloudflare AI Gateway → OpenRouter Provider Extension — with runtime model
 * discovery.
 *
 * ## Overview
 *
 * Routes OpenRouter models through Cloudflare AI Gateway's OpenAI passthrough,
 * enabling unified billing or stored BYOK for all OpenRouter models. At
 * startup the factory fetches the live model catalog and keeps only the
 * current-and-future flagship generations of the supported vendors (see
 * DEFAULT_INCLUDE).
 *
 * The catalog comes from OpenRouter's `GET /api/v1/models`, tried in order:
 *   1. directly at `https://openrouter.ai/api/v1/models` (public, no auth) —
 *      the freshest copy of the catalog,
 *   2. through the gateway (`${baseUrl}/models`) when the gateway URL is
 *      configured (i.e. the account + gateway ids resolved — they may live in
 *      the environment or in the stored credential's `env` object, matching
 *      pi's built-in `cloudflare-ai-gateway` convention). The gateway's
 *      proxied list can lag behind the public catalog (observed 2026-12: 446
 *      vs 477 ids, missing the newest models), hence the public catalog first.
 * Either way it is the same OpenRouter catalog, so new model releases appear
 * without touching this file.
 *
 * OpenRouter's catalog is richer than DashScope's — it exposes
 * `context_length`, `top_provider.max_completion_tokens`, per-token `pricing`
 * (`prompt`, `completion`, `input_cache_read`, `input_cache_write`),
 * `architecture.input_modalities` and `supported_parameters` — so context
 * window, max output, pricing, input modalities and the reasoning flag are
 * read directly from the live response. The heuristics below only fill the
 * gaps a live entry leaves, or supply the offline fallback snapshot.
 *
 * ## Discovery control
 *
 * Discovery is on by default. Set `CLOUDFLARE_DISCOVERY=off` to disable it
 * and rely on the cached or fallback model list (useful when startup latency
 * matters or the network is known-flaky):
 *
 *   export CLOUDFLARE_DISCOVERY=off
 *
 * ## Provider config
 *
 * Override the endpoint and/or model filter via a user-level config file at
 * `~/.pi/agent/cloudflare-openrouter-config.json`:
 *
 *   {
 *     "baseUrl": "https://gateway.ai.cloudflare.com/v1/{acct}/{gw}/openrouter/v1",
 *     "include": ["^anthropic/", "^openai/"],
 *     "exclude": [":free$", ":nitro$"]
 *   }
 *
 * `baseUrl` precedence: `CLOUDFLARE_BASE_URL` env var > config file `baseUrl`
 * > built-in default (composed from `CLOUDFLARE_ACCOUNT_ID` +
 * `CLOUDFLARE_GATEWAY_ID`, each read from the process env first and then from
 * the stored credential's `env` object, matching pi's built-in
 * `cloudflare-ai-gateway` provider). Use the env var for quick temporary swaps
 * and the config file for long-term moves.
 *
 * `include`/`exclude` are regex source lists applied to every path — live
 * discovery, the cache and the fallback snapshot — so changing them takes
 * effect on the next startup. Empty/omitted `include` keeps all; empty/omitted
 * `exclude` drops none. Invalid patterns are skipped, and a malformed config
 * file falls back to defaults so pi still starts.
 *
 * `maxOutputCap` (default 65536) clamps `model.maxTokens` on every path. pi
 * sends `model.maxTokens` as `max_tokens` on each request, and OpenRouter
 * rejects with 402 when the credit balance cannot cover `max_tokens × output
 * price` — so the raw live ceilings (gemini-4-neon 943,718, glm-5.4 943,718,
 * kimi-k3.1-pro 693,000, …) make every request fail on a modest balance.
 * Raise the cap (or pin a single model via `overrides[id].maxTokens`) when the
 * balance is large.
 *
 * ## Caching
 *
 * Discovered models are cached to
 * `~/.pi/agent/cloudflare-openrouter-models.cache.json`.
 *
 * Startup sequence:
 *   1. Read cache. If present, apply the user filter and register immediately
 *      so pi is ready without waiting on the network.
 *   2. If discovery is on:
 *      - Cache hit  → refresh in the background (gateway → public catalog);
 *        on success, update the cache (the current session keeps the cached
 *        list; the next startup picks up the fresh list). On failure, keep
 *        the cache.
 *      - Cache miss → fetch synchronously (bounded by DISCOVERY_TIMEOUT_MS per
 *        source); on success register + cache, on failure register the
 *        filtered FALLBACK_MODELS.
 *   3. If discovery is off: use the filtered cache if present, else the
 *      filtered FALLBACK_MODELS.
 *
 * This guarantees pi never fails to start because of a flaky endpoint, and a
 * warm cache keeps startup fast while still staying fresh.
 *
 * ## Compat
 *
 * OpenRouter (via CF AI Gateway passthrough):
 * - Supports the `developer` role (OpenAI-style).
 * - Uses `max_completion_tokens` (not `max_tokens`).
 * - Reasoning is controlled by the top-level `reasoning` object, so reasoning
 *   models set `thinkingFormat: "openrouter"`.
 *
 * ## Setup
 *
 * 1. Create an AI Gateway at dash.cloudflare.com → AI → AI Gateway
 * 2. Add an OpenRouter upstream (Stored BYOK or Unified Billing)
 * 3. Set environment variables (or store them in the credential's `env`
 *    object next to the API key):
 *    export CLOUDFLARE_ACCOUNT_ID="..."
 *    export CLOUDFLARE_GATEWAY_ID="..."
 * 4. Use /login inside pi:
 *    /login → "Use an API key" → Cloudflare AI Gateway (OpenRouter)
 *
 * Without account/gateway ids the model list is still discovered (from the
 * public catalog), but chat requests cannot reach the gateway until the ids
 * are configured.
 *
 * ## Usage
 *
 *   pi
 *   /model cloudflare-openrouter/anthropic/claude-opus-5.5
 */

const API_KEY_REF = "$CLOUDFLARE_API_KEY";
const DISCOVERY_TIMEOUT_MS = 10000;
const CACHE_FILENAME = "cloudflare-openrouter-models.cache.json";
const CONFIG_FILENAME = "cloudflare-openrouter-config.json";
/** Public OpenRouter catalog: unauthenticated, same payload the gateway proxies. */
const OPENROUTER_CATALOG_URL = "https://openrouter.ai/api/v1/models";
/**
 * Default ceiling for the max output tokens handed to pi.
 *
 * pi sends `model.maxTokens` (clamped to the remaining context) as
 * `max_tokens`/`max_completion_tokens` on every request, and OpenRouter
 * rejects a request with 402 when the credit balance cannot cover
 * `max_tokens × output price` — even though the actual completion is tiny.
 * Live catalog entries report huge ceilings (gemini-4-neon: 943,718;
 * moonshot k3.1-pro: 693,000; glm-5.4: 943,718), so with a modest balance
 * every request fails. 65,536 keeps the affordability check cheap (~$1 at
 * $15/M) while still leaving plenty of room for long answers. Raise it via
 * the config file's `maxOutputCap`, or per model via `overrides`.
 */
const DEFAULT_MAX_OUTPUT_CAP = 65536;

/** Shape of the stored `cloudflare-openrouter` credential we read here. */
interface StoredCredential {
  type?: string;
  key?: string;
  env?: Record<string, string>;
}

function storedCredential(): StoredCredential | undefined {
  return readStoredCredential("cloudflare-openrouter") as StoredCredential | undefined;
}

/** Env lookup matching pi: process env first, then the credential's `env`.
 * The built-in `cloudflare-ai-gateway` convention lets /login store
 * CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_GATEWAY_ID next to the key. */
function envValue(name: string): string | undefined {
  return process.env[name] || storedCredential()?.env?.[name] || undefined;
}

// Default base URL composed from the CF account + gateway ids. `PLACEHOLDER`
// marks an unconfigured gateway: discovery then skips the gateway source and
// reads the public catalog instead of waiting for a doomed request.
function defaultBaseUrl(): string {
  const acct = envValue("CLOUDFLARE_ACCOUNT_ID") || "PLACEHOLDER";
  const gw = envValue("CLOUDFLARE_GATEWAY_ID") || "PLACEHOLDER";
  return `https://gateway.ai.cloudflare.com/v1/${acct}/${gw}/openrouter/v1`;
}

// Default filter: keep only the current-and-future flagship generations from
// the supported vendors (verified against the live catalog 2026-12). Each
// pattern matches a family *and* its successors (e.g. `claude-[a-z]+-[5-9]`
// catches a future claude-opus-6 too), so new flagship releases are picked up
// without a code change, while legacy generations (claude-3/4, gpt-4/5,
// gemini-1/2/3, kimi-k2.5/2.6, qwen3.0-3.6, glm-4/5.0-5.2, ...) are excluded.
// 52 models pass this filter. Narrow or widen further via config.
const DEFAULT_INCLUDE = [
  "^anthropic/claude-[a-z]+-[5-9]",   // opus / sonnet / fable / mythos / haiku, gen 5+
  "^openai/gpt-[6-9]",                // gen 6+ (astra / sol / luna / terra / ...)
  "^openai/o[3-9]",                   // o-series reasoning models
  "^google/gemini-[4-9]",             // gemini 4+ (named variants)
  "^moonshotai/kimi-k(2\\.7|[3-9])",  // k2.7-code, k3+
  "^minimax/minimax-m[3-9]",          // m3+
  "^qwen/qwen(3\\.[7-9]|[4-9])",       // qwen3.7+ through 3.9 and qwen4+
  "^z-ai/glm-5\\.[3-9]",              // glm-5.3+
];
// Drop OpenRouter routing variants that duplicate a base model id, plus
// non-chat image-output models and legal/batch mirrors.
const DEFAULT_EXCLUDE = [":(free|nitro|batch|tee|exacto|online)$", "-legal$", "-image(-preview)?$"];

// ── Discovery control ────────────────────────────────────────────────────────

function discoveryEnabled(): boolean {
  const v = (process.env.CLOUDFLARE_DISCOVERY ?? "").trim().toLowerCase();
  // Default on. Explicit "off" / "0" / "false" disables.
  return v !== "off" && v !== "0" && v !== "false";
}

// ── Provider config (user-configurable) ─────────────────────────────────────

interface ProviderConfigFile {
  /** Override the API endpoint. Takes precedence over the composed default but
   * is itself overridden by the CLOUDFLARE_BASE_URL env var. */
  baseUrl?: string;
  /** Regex source strings; an id is kept when any matches. Empty/omitted = keep all. */
  include?: string[];
  /** Regex source strings; an id is dropped when any matches. Empty/omitted = drop none. */
  exclude?: string[];
  /** Ceiling for model.maxTokens (default 65536). See DEFAULT_MAX_OUTPUT_CAP. */
  maxOutputCap?: number;
}

interface ResolvedConfig {
  baseUrl: string;
  include: RegExp[];
  exclude: RegExp[];
  maxOutputCap: number;
}

/** Compile user-supplied regex sources, dropping non-strings and invalid
 * patterns so a typo in the config file cannot break extension loading. */
function compileRegexes(sources: unknown, fallback: string[]): RegExp[] {
  const list = Array.isArray(sources)
    ? sources.filter((s): s is string => typeof s === "string")
    : fallback;
  const out: RegExp[] = [];
  for (const source of list) {
    try {
      out.push(new RegExp(source));
    } catch {
      // skip the broken pattern rather than failing startup
    }
  }
  return out;
}

/**
 * Resolve provider config with precedence:
 *   1. CLOUDFLARE_BASE_URL env var (quick temporary override, e.g. proxy)
 *   2. ~/.pi/agent/cloudflare-openrouter-config.json `baseUrl`
 *   3. default composed from CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_GATEWAY_ID
 *
 * `include`/`exclude` come from the config file only; absent/invalid file
 * falls back to defaults so pi still starts.
 */
function loadConfig(): ResolvedConfig {
  let file: ProviderConfigFile = {};
  try {
    const raw = readFileSync(join(homedir(), ".pi", "agent", CONFIG_FILENAME), "utf8");
    file = JSON.parse(raw) as ProviderConfigFile;
  } catch {
    // Config-file errors are intentionally silent: any terminal output
    // (stdout *or* stderr) corrupts pi's TUI render. A malformed/missing
    // file simply falls back to defaults so pi still starts.
  }
  const baseUrl = process.env.CLOUDFLARE_BASE_URL || file.baseUrl || defaultBaseUrl();
  const cap = positiveNumber(file.maxOutputCap);
  return {
    baseUrl,
    include: compileRegexes(file.include, DEFAULT_INCLUDE),
    exclude: compileRegexes(file.exclude, DEFAULT_EXCLUDE),
    maxOutputCap: cap !== undefined ? Math.floor(cap) : DEFAULT_MAX_OUTPUT_CAP,
  };
}

/** Apply include/exclude regexes to a list of model ids. */
function applyFilter(ids: string[], filter: { include: RegExp[]; exclude: RegExp[] }): string[] {
  return ids.filter((id) => {
    const included = filter.include.length === 0 || filter.include.some((re) => re.test(id));
    const excluded = filter.exclude.length > 0 && filter.exclude.some((re) => re.test(id));
    return included && !excluded;
  });
}

/** Apply the user's filter to already-built models (the cache and fallback
 * paths must honour a config change without waiting for the next refresh). */
function filterModels(
  models: ModelConfig[],
  filter: { include: RegExp[]; exclude: RegExp[] },
): ModelConfig[] {
  const kept = new Set(applyFilter(models.map((m) => m.id), filter));
  return models.filter((m) => kept.has(m.id));
}

/** Static fallback snapshot with the user's filter applied; falls back to the
 * unfiltered snapshot when the filter matches nothing (never register an
 * empty provider). */
function fallbackModels(config: ResolvedConfig): ModelConfig[] {
  const filtered = filterModels(FALLBACK_MODELS, config);
  const models = filtered.length > 0 ? filtered : FALLBACK_MODELS;
  return applyMaxTokensCap(models, config.maxOutputCap);
}

/** Clamp model.maxTokens to the configured ceiling (see DEFAULT_MAX_OUTPUT_CAP).
 * Applied on every path (live, cache, fallback) so a stale cache written with
 * the raw live ceilings cannot keep breaking requests. */
function applyMaxTokensCap(models: ModelConfig[], cap: number): ModelConfig[] {
  return models.map((m) => (m.maxTokens > cap ? { ...m, maxTokens: cap } : m));
}

// ── Static per-model profiles (overrides for quirks) ────────────────────────

type InputType = "text" | "image";

interface ModelProfile {
  /** Override input types; otherwise derived from the live response or heuristics. */
  input?: InputType[];
  /** Override reasoning flag; otherwise derived from supported_parameters / heuristics. */
  reasoning?: boolean;
  /** Override max output tokens; otherwise derived from top_provider / heuristics. */
  maxTokens?: number;
}

// Per-model overrides for quirks the live catalog gets wrong. Currently empty:
// the live catalog reports context window, max output, modalities, pricing and
// the reasoning flag for every included model (verified 2026-12).
const PROFILES: Record<string, ModelProfile> = {};

// Input-type heuristic — first match wins. Used only when the live response
// omits architecture.input_modalities. Every current-generation model accepts
// image input; only Z.ai ids default to text.
const INPUT_HEURISTICS: [RegExp, InputType[]][] = [
  [/^anthropic\//, ["text", "image"]],
  [/^openai\//, ["text", "image"]],
  [/^google\//, ["text", "image"]],
  [/^moonshotai\//, ["text", "image"]],
  [/^minimax\//, ["text", "image"]],
  [/^qwen\//, ["text", "image"]],
  [/^z-ai\//, ["text"]],
];

function guessInput(id: string): InputType[] {
  for (const [re, types] of INPUT_HEURISTICS) {
    if (re.test(id)) return types;
  }
  return ["text"];
}

// Reasoning heuristic — first match wins. Used only when the live response
// omits supported_parameters (or lacks "reasoning"). Every model in the default
// filter reasons.
const REASONING_HEURISTICS: [RegExp, boolean][] = [
  [/^anthropic\/claude-[a-z]+-[5-9]/, true],
  [/^openai\/(gpt-[6-9]|o[3-9])/, true],
  [/^google\/gemini-[4-9]/, true],
  [/^moonshotai\/kimi-k(2\.7|[3-9])/, true],
  [/^minimax\/minimax-m[3-9]/, true],
  [/^qwen\/qwen(3\.[7-9]|[4-9])/, true],
  [/^z-ai\/glm-5\.[3-9]/, true],
];

function guessReasoning(id: string): boolean {
  for (const [re, v] of REASONING_HEURISTICS) {
    if (re.test(id)) return v;
  }
  return false;
}

// Max-output heuristic — the live `top_provider.max_completion_tokens` wins
// when present; this per-vendor cap fills the gap for entries that omit it.
const MAX_OUTPUT_HEURISTICS: [RegExp, number][] = [
  [/^anthropic\//, 128000],
  [/^openai\//, 128000],
  [/^google\/gemini-[4-9]/, 943718],
  [/^google\//, 65536],
  [/^moonshotai\/kimi-k(3|[4-9])/, 693000],
  [/^moonshotai\//, 262144],
  [/^minimax\//, 524288],
  [/^qwen\//, 131072],
  [/^z-ai\/glm-5\.[3-9]/, 943718],
  [/^z-ai\//, 65536],
];

function guessMaxOutput(id: string): number {
  for (const [re, n] of MAX_OUTPUT_HEURISTICS) {
    if (re.test(id)) return n;
  }
  return 32768;
}

// Context-window heuristic — fallback only; the live catalog exposes context_length.
const CONTEXT_HEURISTICS: [RegExp, number][] = [
  [/^anthropic\//, 1000000],
  [/^openai\//, 1050000],
  [/^google\//, 1048576],
  [/^moonshotai\//, 1048576],
  [/^minimax\//, 1048576],
  [/^qwen\//, 1000000],
  [/^z-ai\//, 1048576],
];

function guessContext(id: string): number {
  for (const [re, n] of CONTEXT_HEURISTICS) {
    if (re.test(id)) return n;
  }
  return 128000;
}

// Pricing heuristic — fallback only; the live catalog exposes per-token pricing.
// Values are USD per million tokens (input / output / cache read / cache write),
// generation-matched from the live catalog (verified 2026-12). 0 = free/unknown.
// NOTE: order matters — newer generation entries come before family-wide ones.
const PRICING_HEURISTICS: [RegExp, { in: number; out: number; cacheRead: number; cacheWrite: number }][] = [
  [/^anthropic\/claude-opus-5\.5/, { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 }],
  [/^anthropic\/claude-opus/, { in: 5, out: 25, cacheRead: 0.5, cacheWrite: 6.25 }],
  [/^anthropic\/claude-sonnet-5\.5/, { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
  [/^anthropic\/claude-sonnet/, { in: 3, out: 15, cacheRead: 0.3, cacheWrite: 3.75 }],
  [/^anthropic\/claude-(fable|mythos)-5\.[2-9]/, { in: 8, out: 40, cacheRead: 0.2, cacheWrite: 10 }],
  [/^anthropic\/claude-(fable|mythos)/, { in: 10, out: 50, cacheRead: 0.25, cacheWrite: 12.5 }],
  [/^anthropic\/claude-haiku/, { in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }],
  [/^openai\/gpt-6\.[2-9]-astra/, { in: 8, out: 40, cacheRead: 0.4, cacheWrite: 10 }],
  [/^openai\/gpt-6\.1-sol/, { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
  [/^openai\/gpt-6\.1-terra/, { in: 1, out: 5, cacheRead: 0.05, cacheWrite: 1.25 }],
  [/^openai\/gpt-6-astra/, { in: 10, out: 50, cacheRead: 1, cacheWrite: 12.5 }],
  [/^openai\/gpt-6-(sol)/, { in: 2, out: 10, cacheRead: 0.2, cacheWrite: 2.5 }],
  [/^openai\/gpt-6-luna/, { in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }],
  [/^google\/gemini-4-neon/, { in: 3, out: 15, cacheRead: 0.15, cacheWrite: 0 }],
  [/^google\/gemini-4-hydrogen/, { in: 1.5, out: 7.5, cacheRead: 0.075, cacheWrite: 0 }],
  [/^google\/gemini-4-(argon|carbon)/, { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 0 }],
  [/^moonshotai\/kimi-k3\.1/, { in: 0.207, out: 8.1, cacheRead: 0.155, cacheWrite: 0 }],
  [/^moonshotai\/kimi-k3/, { in: 0.192, out: 15.9, cacheRead: 0.182, cacheWrite: 0 }],
  [/^moonshotai\/kimi-k2\.7-code/, { in: 0.63, out: 3.5, cacheRead: 0.15, cacheWrite: 0 }],
  [/^minimax\/minimax-m4/, { in: 0.8, out: 3.1, cacheRead: 0.05, cacheWrite: 0 }],
  [/^minimax\/minimax-m3\.1-flash/, { in: 0.15, out: 0.6, cacheRead: 0.015, cacheWrite: 0 }],
  [/^minimax\/minimax-m3/, { in: 0.3, out: 1.2, cacheRead: 0.06, cacheWrite: 0 }],
  [/^qwen\/qwen4-35b/, { in: 0.02, out: 0.15, cacheRead: 0, cacheWrite: 0 }],
  [/^qwen\/qwen4-max/, { in: 1.425, out: 4.275, cacheRead: 0.071, cacheWrite: 1.781 }],
  [/^qwen\/qwen3\.8-max-prime/, { in: 4, out: 12, cacheRead: 0.5, cacheWrite: 0 }],
  [/^qwen\/qwen3\.8-(max|2\.4t)/, { in: 2, out: 6, cacheRead: 0.25, cacheWrite: 0 }],
  [/^qwen\/qwen3\.8-flash/, { in: 0.15, out: 0.47, cacheRead: 0.016, cacheWrite: 0.2 }],
  [/^qwen\/qwen3\.7-plus/, { in: 0.32, out: 1.28, cacheRead: 0.064, cacheWrite: 0.4 }],
  [/^qwen\/qwen3\.7-max/, { in: 1.475, out: 4.425, cacheRead: 0.295, cacheWrite: 1.844 }],
  [/^qwen\/qwen3\.7-flash/, { in: 0.03, out: 0.13, cacheRead: 0.006, cacheWrite: 0.038 }],
  [/^z-ai\/glm-5\.4/, { in: 1.4, out: 4.4, cacheRead: 0.26, cacheWrite: 0 }],
  [/^z-ai\/glm-5\.3-flashx/, { in: 0.37, out: 1.25, cacheRead: 0.075, cacheWrite: 0 }],
  [/^z-ai\/glm-5\.3-flash/, { in: 0.042, out: 0.184, cacheRead: 0.041, cacheWrite: 0 }],
  [/^z-ai\/glm-5\.3-prime/, { in: 1.68, out: 5.28, cacheRead: 0.336, cacheWrite: 0 }],
  [/^z-ai\/glm-5\.3/, { in: 0.07, out: 1.4, cacheRead: 0.069, cacheWrite: 0 }],
];

function guessPricing(id: string): { in: number; out: number; cacheRead: number; cacheWrite: number } {
  for (const [re, p] of PRICING_HEURISTICS) {
    if (re.test(id)) return p;
  }
  return { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 };
}

/** Display name: prefer the live catalog name, stripping OpenRouter's
 * "Vendor: " prefix so it matches the curated fallback names
 * ("Anthropic: Claude Opus 5.5" → "Claude Opus 5.5"). */
function displayName(id: string, name?: string): string {
  if (name && name.trim()) {
    const cleaned = name.trim().replace(/^[^:\s]+:\s+/, "");
    if (cleaned) return cleaned;
  }
  // Turn "anthropic/claude-opus-5.5" into "Claude Opus 5.5" (drop vendor prefix).
  const tail = id.includes("/") ? id.split("/").slice(1).join("/") : id;
  return tail
    .split("-")
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join(" ");
}

// ── Compat (see header comment) ──────────────────────────────────────────────

const BASE_COMPAT = {
  supportsDeveloperRole: true,
  maxTokensField: "max_completion_tokens" as const,
};

const REASONING_COMPAT = {
  ...BASE_COMPAT,
  thinkingFormat: "openrouter" as const,
};

// ── API key resolution (factory runs before pi injects auth) ─────────────────

function resolveApiKey(): string {
  // Canonical pi precedence: the stored /login credential wins over the env var.
  const stored = storedCredential();
  if (stored?.key) return stored.key;
  return process.env.CLOUDFLARE_API_KEY || stored?.env?.CLOUDFLARE_API_KEY || "";
}

// ── Live discovery ───────────────────────────────────────────────────────────

/** Subset of OpenRouter's /api/v1/models entry that we parse. */
interface LiveModelEntry {
  id?: string;
  name?: string;
  context_length?: number;
  pricing?: {
    prompt?: string;
    completion?: string;
    /** Real OpenRouter key names. */
    input_cache_read?: string;
    input_cache_write?: string;
    /** Legacy aliases, kept for older payloads/mirrors. */
    cache_read?: string;
    cache_write?: string;
  };
  architecture?: {
    input_modalities?: string[];
  };
  top_provider?: {
    context_length?: number;
    max_completion_tokens?: number;
  };
  supported_parameters?: string[];
}

/** Where the live catalog came from (for the session notification). */
type DiscoverySource = "gateway" | "catalog";

interface DiscoveredModels {
  entries: LiveModelEntry[];
  source: DiscoverySource;
}

/**
 * Parse a per-token USD price string into USD per million tokens. Returns
 * undefined when the field is absent or unparseable, so callers can tell a
 * genuinely free model (`"0"` → 0) from a missing price. Rounded to 6 decimal
 * places to keep per-million values free of float noise.
 */
function perTokenToPerMillion(s: string | undefined): number | undefined {
  if (s === undefined || s === null || s === "") return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) return undefined;
  return Number((n * 1_000_000).toFixed(6));
}

function positiveNumber(n: number | undefined | null): number | undefined {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Fetch OpenRouter's model catalog, preferring the public catalog (freshest —
 * the gateway's proxied copy can lag) and falling back to the gateway when a
 * gateway URL is configured. Both serve the same payload; the gateway path is
 * for networks that cannot reach openrouter.ai directly.
 */
async function fetchLiveEntries(config: ResolvedConfig): Promise<DiscoveredModels> {
  const attempts: Array<{
    source: DiscoverySource;
    url: string;
    headers?: Record<string, string>;
    timeoutMs: number;
  }> = [
    { source: "catalog", url: OPENROUTER_CATALOG_URL, timeoutMs: DISCOVERY_TIMEOUT_MS },
  ];
  if (!config.baseUrl.includes("PLACEHOLDER")) {
    attempts.push({
      source: "gateway",
      url: `${config.baseUrl}/models`,
      headers: { Authorization: `Bearer ${resolveApiKey()}` },
      timeoutMs: DISCOVERY_TIMEOUT_MS,
    });
  }

  const errors: string[] = [];
  for (const attempt of attempts) {
    try {
      const resp = await fetch(attempt.url, {
        headers: attempt.headers,
        signal: AbortSignal.timeout(attempt.timeoutMs),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = (await resp.json()) as { data?: LiveModelEntry[] };
      const all = (data.data ?? []).filter((m) => typeof m.id === "string" && m.id);
      const ids = new Set(applyFilter(all.map((m) => m.id as string), config));
      if (ids.size === 0) {
        throw new Error(
          `no models after filter (include=${JSON.stringify(config.include.map((r) => r.source))})`,
        );
      }
      // Keep the full entries (deduped, filtered, sorted) so buildModel can read
      // the rich fields from the live response.
      const seen = new Set<string>();
      const out: LiveModelEntry[] = [];
      for (const m of all) {
        const id = m.id as string;
        if (!ids.has(id) || seen.has(id)) continue;
        seen.add(id);
        out.push(m);
      }
      out.sort((a, b) => (a.id as string).localeCompare(b.id as string));
      return { entries: out, source: attempt.source };
    } catch (e) {
      errors.push(`${attempt.source}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new Error(errors.join("; "));
}

// ── Model construction ───────────────────────────────────────────────────────

interface ModelConfig {
  id: string;
  name: string;
  reasoning: boolean;
  input: InputType[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  // Loose on purpose: non-reasoning models carry BASE_COMPAT (no thinkingFormat)
  // while reasoning ones carry REASONING_COMPAT. Matches the pattern used by
  // the other providers in this repo.
  compat?: Record<string, unknown>;
}

function buildModelFromLive(entry: LiveModelEntry): ModelConfig {
  const id = entry.id as string;
  const profile = PROFILES[id] ?? {};

  // Input modalities: prefer live architecture.input_modalities, then profile, then heuristic.
  let input: InputType[];
  if (profile.input) {
    input = profile.input;
  } else if (entry.architecture?.input_modalities && entry.architecture.input_modalities.length > 0) {
    const mods = entry.architecture.input_modalities.map((m) => m.toLowerCase());
    input = mods.includes("image") ? ["text", "image"] : ["text"];
  } else {
    input = guessInput(id);
  }

  // Reasoning: prefer profile, then supported_parameters, then heuristic.
  let reasoning: boolean;
  if (profile.reasoning !== undefined) {
    reasoning = profile.reasoning;
  } else if (entry.supported_parameters && entry.supported_parameters.length > 0) {
    reasoning = entry.supported_parameters.some((p) => p.toLowerCase() === "reasoning");
  } else {
    reasoning = guessReasoning(id);
  }

  // Context window: prefer live context_length, then top_provider's, then heuristic.
  const contextWindow =
    positiveNumber(entry.context_length) ??
    positiveNumber(entry.top_provider?.context_length) ??
    guessContext(id);

  // Max output: live top_provider.max_completion_tokens wins (the catalog does
  // expose it), then profile, then heuristic; clamped to contextWindow.
  const maxRaw =
    positiveNumber(entry.top_provider?.max_completion_tokens) ??
    profile.maxTokens ??
    guessMaxOutput(id);
  const maxTokens = Math.min(maxRaw, contextWindow);

  // Pricing: prefer live per-token pricing (converted to per-million), then
  // heuristic. A live "0" is trusted (genuinely free model); the heuristic
  // only fills fields the live entry omits. Cache pricing lives under
  // input_cache_read / input_cache_write in OpenRouter's payload.
  const hp = guessPricing(id);
  const cost = {
    input: perTokenToPerMillion(entry.pricing?.prompt) ?? hp.in,
    output: perTokenToPerMillion(entry.pricing?.completion) ?? hp.out,
    cacheRead:
      perTokenToPerMillion(entry.pricing?.input_cache_read ?? entry.pricing?.cache_read) ??
      hp.cacheRead,
    cacheWrite:
      perTokenToPerMillion(entry.pricing?.input_cache_write ?? entry.pricing?.cache_write) ??
      hp.cacheWrite,
  };

  return {
    id,
    name: displayName(id, entry.name),
    reasoning,
    input,
    cost,
    contextWindow,
    maxTokens,
    compat: reasoning ? REASONING_COMPAT : BASE_COMPAT,
  };
}

function buildModelsFromLive(entries: LiveModelEntry[]): ModelConfig[] {
  return entries.map(buildModelFromLive);
}

// ── Static fallback snapshot ─────────────────────────────────────────────────
// Used only when discovery is off AND no cache is available. One entry per
// current flagship family (latest generation as of 2026-12), with context
// window, max output, modalities and pricing taken from the live catalog.
// Live discovery supersedes this snapshot as soon as it succeeds once.

const FALLBACK_MODELS: ModelConfig[] = [
  // ── Anthropic (1M ctx, 128K out, text+image, reasoning) ──
  {
    id: "anthropic/claude-opus-5.5",
    name: "Claude Opus 5.5",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    contextWindow: 1000000,
    maxTokens: 128000,
    compat: REASONING_COMPAT,
  },
  {
    id: "anthropic/claude-sonnet-5.5",
    name: "Claude Sonnet 5.5",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    contextWindow: 1000000,
    maxTokens: 128000,
    compat: REASONING_COMPAT,
  },
  {
    id: "anthropic/claude-fable-5.2",
    name: "Claude Fable 5.2",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
    contextWindow: 1000000,
    maxTokens: 128000,
    compat: REASONING_COMPAT,
  },
  {
    id: "anthropic/claude-haiku-5.5",
    name: "Claude Haiku 5.5",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    contextWindow: 1000000,
    maxTokens: 128000,
    compat: REASONING_COMPAT,
  },
  // ── OpenAI (1.05M ctx, 128K out, text+image, reasoning) ──
  {
    id: "openai/gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
    contextWindow: 1050000,
    maxTokens: 128000,
    compat: REASONING_COMPAT,
  },
  {
    id: "openai/gpt-6.2-sol-pro",
    name: "GPT-6.2 Sol Pro",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    contextWindow: 1050000,
    maxTokens: 128000,
    compat: REASONING_COMPAT,
  },
  {
    id: "openai/gpt-6-luna-pro",
    name: "GPT-6 Luna Pro",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    contextWindow: 1050000,
    maxTokens: 128000,
    compat: REASONING_COMPAT,
  },
  // ── Google (1.05M ctx, 943K out, text+image) ──
  {
    id: "google/gemini-4-neon",
    name: "Gemini 4 Neon",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 943718,
    compat: REASONING_COMPAT,
  },
  {
    id: "google/gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 943718,
    compat: REASONING_COMPAT,
  },
  // ── Moonshot (text+image, reasoning) ──
  {
    id: "moonshotai/kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.207, output: 8.1, cacheRead: 0.155, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 693000,
    compat: REASONING_COMPAT,
  },
  {
    id: "moonshotai/kimi-k2.7-code",
    name: "Kimi K2.7 Code",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.63, output: 3.5, cacheRead: 0.15, cacheWrite: 0 },
    contextWindow: 262144,
    maxTokens: 235929,
    compat: REASONING_COMPAT,
  },
  // ── MiniMax (1.05M ctx, 524K out, text+image) ──
  {
    id: "minimax/minimax-m4",
    name: "MiniMax M4",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 524288,
    compat: REASONING_COMPAT,
  },
  {
    id: "minimax/minimax-m3.1-flash",
    name: "MiniMax M3.1 Flash",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 524288,
    compat: REASONING_COMPAT,
  },
  // ── Qwen (1M ctx, 131K out, text+image) ──
  {
    id: "qwen/qwen4-max",
    name: "Qwen4 Max",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1.425, output: 4.275, cacheRead: 0.071, cacheWrite: 1.781 },
    contextWindow: 1000000,
    maxTokens: 131072,
    compat: REASONING_COMPAT,
  },
  {
    id: "qwen/qwen3.8-flash",
    name: "Qwen3.8 Flash",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.2 },
    contextWindow: 1000000,
    maxTokens: 131072,
    compat: REASONING_COMPAT,
  },
  // ── Z.ai (1.05M ctx, 943K out) ──
  {
    id: "z-ai/glm-5.4",
    name: "GLM 5.4",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 943718,
    compat: REASONING_COMPAT,
  },
  {
    id: "z-ai/glm-5.3-flash",
    name: "GLM 5.3 Flash",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.042, output: 0.184, cacheRead: 0.041, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 943718,
    compat: REASONING_COMPAT,
  },
];

// ── Cache ────────────────────────────────────────────────────────────────────

interface CacheEntry {
  fetchedAt: string;
  models: ModelConfig[];
}

/** User-level cache dir: ~/.pi/agent/ */
function userCacheDir(): string {
  return join(homedir(), ".pi", "agent");
}

/** Project-level cache dir: <cwd>/.pi/ */
function projectCacheDir(): string {
  return join(process.cwd(), ".pi");
}

/**
 * Read cached models. Project-level takes precedence over user-level.
 * Returns undefined when neither exists or the payload is malformed.
 */
function readCache(): ModelConfig[] | undefined {
  const candidates = [
    join(projectCacheDir(), CACHE_FILENAME),
    join(userCacheDir(), CACHE_FILENAME),
  ];
  for (const p of candidates) {
    try {
      if (!existsSync(p)) continue;
      const raw = readFileSync(p, "utf8");
      const entry = JSON.parse(raw) as Partial<CacheEntry>;
      if (Array.isArray(entry.models) && entry.models.length > 0) {
        return entry.models as ModelConfig[];
      }
    } catch {
      // ignore malformed cache, try next / fall back
    }
  }
  return undefined;
}

/**
 * Persist discovered models to the user-level cache. Project-level cache is
 * read-only (user-managed pin), so we never overwrite it.
 */
function writeCache(models: ModelConfig[]): void {
  try {
    const dir = userCacheDir();
    mkdirSync(dir, { recursive: true });
    const entry: CacheEntry = { fetchedAt: new Date().toISOString(), models };
    writeFileSync(join(dir, CACHE_FILENAME), JSON.stringify(entry, null, 2) + "\n", "utf8");
  } catch {
    // cache write is best-effort; never fail startup because of it
  }
}

// ── Extension entry ──────────────────────────────────────────────────────────

function register(pi: ExtensionAPI, baseUrl: string, models: ModelConfig[]): void {
  pi.registerProvider("cloudflare-openrouter", {
    name: "Cloudflare AI Gateway (OpenRouter)",
    baseUrl,
    apiKey: API_KEY_REF,
    api: "openai-completions",
    authHeader: true,
    models,
  });
}

export default async function (pi: ExtensionAPI) {
  const config = loadConfig();
  const enabled = discoveryEnabled();
  const cached = readCache();

  let models: ModelConfig[];
  let source: string;

  if (cached) {
    // Register the cache immediately so pi is ready without waiting on network.
    // Re-apply the user's filter so a config change takes effect right away;
    // keep the unfiltered cache if the filter matches nothing.
    const filtered = filterModels(cached, config);
    models = applyMaxTokensCap(filtered.length > 0 ? filtered : cached, config.maxOutputCap);
    source = `cache (${models.length} models)`;
    register(pi, config.baseUrl, models);

    if (enabled) {
      // Warm cache: refresh in the background and update the cache file so the
      // *next* startup picks up new models. The current session keeps using
      // the cached list (re-registering mid-session is unsafe — the captured
      // `pi` goes stale after session replacement/reload). On failure, the
      // cache is left untouched.
      refreshInBackground(config).catch(() => {
        /* silent */
      });
      source += " + background refresh";
    } else {
      source += " (discovery off)";
    }
  } else if (enabled) {
    // No cache: fetch synchronously so pi has a model list this session.
    try {
      const discovered = await fetchLiveEntries(config);
      models = applyMaxTokensCap(
        buildModelsFromLive(discovered.entries),
        config.maxOutputCap,
      );
      source = `live (${models.length} models via ${discovered.source})`;
      writeCache(models);
    } catch (e) {
      models = fallbackModels(config);
      source = `fallback (${models.length} models) — ${e instanceof Error ? e.message : String(e)}`;
    }
    register(pi, config.baseUrl, models);
  } else {
    // Discovery off, no cache: use the static snapshot (filtered).
    models = fallbackModels(config);
    source = `fallback (${models.length} models) (discovery off)`;
    register(pi, config.baseUrl, models);
  }

  pi.on("session_start", (_event, ctx) => {
    ctx.ui.notify(`[cloudflare-openrouter] model source: ${source}`, "info");
  });
}

/**
 * Background refresh: fetch the live model list and persist it to the cache
 * so the next startup picks up new models. The current session is not
 * re-registered (the captured `pi` would be stale after session replacement
 * or reload; re-registering mid-session is unsafe). Failures leave the
 * existing cache untouched.
 */
async function refreshInBackground(config: ResolvedConfig): Promise<void> {
  try {
    const discovered = await fetchLiveEntries(config);
    writeCache(applyMaxTokensCap(buildModelsFromLive(discovered.entries), config.maxOutputCap));
    // Silent: this runs as a fire-and-forget background task with no ctx,
    // so any terminal output (stdout/stderr) would corrupt pi's TUI. The
    // next session_start notify reflects the refreshed cache.
  } catch {
    // Silent on failure: keep the existing cache (see note above).
  }
}
