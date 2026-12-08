import { readStoredCredential, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * StepFun (阶跃星辰) Provider Extension — Chat Completions endpoint with runtime
 * model discovery.
 *
 * ## Why this exists
 *
 * pi ships no built-in StepFun provider. StepFun exposes an OpenAI-compatible
 * Chat Completions API at `https://api.stepfun.com/v1/chat/completions` (plus
 * Anthropic-`messages` and OpenAI-`responses` compatible APIs on other paths).
 * This extension registers a `stepfun` provider on the OpenAI-compatible dialect
 * and discovers the model list at runtime from `GET /v1/models`, so new releases
 * appear without an extension update.
 *
 * Provider id: `stepfun`.
 *
 * ## What the endpoint reports (verified live 2026-12)
 *
 * Despite the API-reference example showing only `id` / `object` / `created` /
 * `owned_by`, the real `/v1/models` response is much richer for chat models:
 *
 *   { "id": "step-5", "model_type": "大语言模型", "max_input_tokens": 1024000,
 *     "max_output_tokens": 64000, "enable_vision_input": true,
 *     "enable_reason": true, "supported_protocols": ["chat","messages","responses"],
 *     "reasoning_effort_support_list": ["low","medium","high","xhigh","max"] }
 *
 * Discovery therefore reads context window, max output, input modalities, the
 * reasoning flag and the accepted `reasoning_effort` values straight from the
 * API. Speech models (`语音合成` / `语音识别` / `实时语音`) and search helpers carry
 * no `supported_protocols`, so "has a `chat` protocol" is the filter that keeps
 * only models pi can actually drive. The static catalog below only fills the
 * gaps the API leaves open: pricing (never reported) and, for older models, max
 * output tokens.
 *
 * ## Discovery control
 *
 *   export STEPFUN_DISCOVERY=off   # skip network, use cache/fallback
 *
 * ## Provider config
 *
 * Override the endpoint, the model filter, and model parameters via
 * `~/.pi/agent/stepfun-config.json`:
 *
 *   {
 *     "baseUrl": "https://...",           // override the API endpoint
 *     "include": ["^step-"],              // regex sources; any match keeps an id
 *     "exclude": ["preview"],             // regex sources; any match drops an id
 *     "overrides": {                      // per-model parameter pinning
 *       "step-gui": { "maxTokens": 65536 }
 *     }
 *   }
 *
 * `baseUrl` precedence: `STEPFUN_BASE_URL` env var > config file `baseUrl` >
 * built-in default. Use the env var for quick temporary swaps (e.g. a proxy that
 * fronts the Step Plan channel) and the config file for long-term moves.
 *
 * `include`/`exclude` default to empty (keep every discovered chat model).
 *
 * ## Compat
 *
 * Modelled on the request shape StepFun documents for Chat Completions, and
 * verified against the live API:
 * - `supportsDeveloperRole: false` — StepFun's documented roles are
 *   `system` / `user` / `assistant` / `tool`. (`developer` happens to be honoured,
 *   but the documented spelling is used.)
 * - No `thinkingFormat` — StepFun has no `thinking: {...}` field. Reasoning depth
 *   is the OpenAI-style top-level `reasoning_effort`, sent only for models whose
 *   `/v1/models` entry lists `reasoning_effort_support_list`.
 * - `maxTokensField: "max_tokens"` — `max_completion_tokens` is not documented.
 * - `supportsUsageInStreaming: false` — pi therefore omits `stream_options` (not
 *   a documented parameter; it is accepted but unnecessary because StepFun sends
 *   `usage` on **every** SSE chunk, including `prompt_tokens_details.cached_tokens`).
 * - `requiresNonNullAssistantContent: true` — StepFun's own responses and examples
 *   carry `"content": ""` next to `tool_calls`, so assistant turns are replayed in
 *   that shape.
 * - `supportsStore: false`, `supportsStrictMode: false`.
 *
 * Thinking output arrives in both `reasoning` and the DeepSeek-compatible
 * `reasoning_content`; pi keeps and replays `reasoning_content` (verified accepted
 * on the way back in).
 *
 * ## Setup
 *
 * 1. Get an API key at https://platform.stepfun.com/interface-key
 * 2. /login → "Use an API key" → stepfun
 *    (or: export STEPFUN_API_KEY="..."  /  export STEP_API_KEY="...")
 *
 * ## Usage
 *
 *   pi
 *   /model stepfun/step-5
 */

const DEFAULT_BASE_URL = "https://api.stepfun.com/v1";
const API_KEY_REF = "$STEPFUN_API_KEY";
const DISCOVERY_TIMEOUT_MS = 8000;
const CACHE_FILENAME = "stepfun-models.cache.json";
const CONFIG_FILENAME = "stepfun-config.json";

/** Default user filter: keep every discovered chat model. */
const DEFAULT_INCLUDE: string[] = [];
const DEFAULT_EXCLUDE: string[] = [];

// ── Discovery control ────────────────────────────────────────────────────────

function discoveryEnabled(): boolean {
  const v = (process.env.STEPFUN_DISCOVERY ?? "").trim().toLowerCase();
  return v !== "off" && v !== "0" && v !== "false";
}

// ── Provider config (user-configurable) ─────────────────────────────────────

type InputType = "text" | "image";

/** Per-model parameter pinning; highest precedence in model construction. */
interface ModelOverride {
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: InputType[];
  /** Override the accepted `reasoning_effort` values ([] = never send it). */
  efforts?: string[];
}

interface ProviderConfigFile {
  /** Override the API endpoint. Takes precedence over the default but is itself
   * overridden by the STEPFUN_BASE_URL env var (for quick proxy swaps). */
  baseUrl?: string;
  /** Regex source strings; an id is kept when any matches. Empty/omitted = keep all. */
  include?: string[];
  /** Regex source strings; an id is dropped when any matches. Empty/omitted = drop none. */
  exclude?: string[];
  /** Per-model parameter overrides keyed by model id. */
  overrides?: Record<string, ModelOverride>;
}

interface ResolvedConfig {
  baseUrl: string;
  include: RegExp[];
  exclude: RegExp[];
  overrides: Record<string, ModelOverride>;
}

/**
 * Resolve provider config with precedence:
 *   1. STEPFUN_BASE_URL env var (quick temporary override, e.g. proxy)
 *   2. ~/.pi/agent/stepfun-config.json `baseUrl` (long-term override)
 *   3. DEFAULT_BASE_URL
 *
 * `include`/`exclude`/`overrides` come from the config file only; an absent or
 * malformed file falls back to defaults so pi still starts.
 */
function loadConfig(): ResolvedConfig {
  let file: ProviderConfigFile = {};
  try {
    const raw = readFileSync(join(homedir(), ".pi", "agent", CONFIG_FILENAME), "utf8");
    file = JSON.parse(raw) as ProviderConfigFile;
  } catch {
    // Config-file problems are intentionally silent: any terminal output
    // (stdout *or* stderr) corrupts pi's TUI render. A malformed file simply
    // falls back to defaults so pi still starts.
  }
  const baseUrl = process.env.STEPFUN_BASE_URL || file.baseUrl || DEFAULT_BASE_URL;
  const inc = Array.isArray(file.include) ? file.include : DEFAULT_INCLUDE;
  const exc = Array.isArray(file.exclude) ? file.exclude : DEFAULT_EXCLUDE;
  const overrides =
    file.overrides && typeof file.overrides === "object" ? file.overrides : {};
  return {
    baseUrl,
    include: inc.map((s) => new RegExp(s)),
    exclude: exc.map((s) => new RegExp(s)),
    overrides,
  };
}

function applyFilter(ids: string[], filter: { include: RegExp[]; exclude: RegExp[] }): string[] {
  return ids.filter((id) => {
    const included = filter.include.length === 0 || filter.include.some((re) => re.test(id));
    const excluded = filter.exclude.length > 0 && filter.exclude.some((re) => re.test(id));
    return included && !excluded;
  });
}

// ── Types ───────────────────────────────────────────────────────────────────

/** pi thinking levels: off | minimal | low | medium | high | xhigh | max.
 * A level maps to a provider value, or `null` to mark it unsupported. */
type ThinkingLevelMap = Partial<Record<string, string | null>>;

interface ModelConfig {
  id: string;
  name: string;
  reasoning: boolean;
  input: InputType[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  thinkingLevelMap?: ThinkingLevelMap;
  compat?: Record<string, unknown>;
}

/** One entry of `GET /v1/models` (fields verified live 2026-12). */
interface LiveModel {
  id: string;
  /** "大语言模型" / "语音合成" / "语音识别" / "实时语音"; absent for search helpers. */
  model_type?: string;
  max_input_tokens?: number;
  max_output_tokens?: number;
  enable_vision_input?: boolean;
  enable_reason?: boolean;
  /** e.g. ["chat","messages","responses"]; absent for non-chat models. */
  supported_protocols?: string[];
  /** Accepted `reasoning_effort` values, ascending. Absent = do not send one. */
  reasoning_effort_support_list?: string[];
}

/**
 * Static catalog: the facts the endpoint does not report (pricing always, max
 * output for older models) plus a display name. Also the fallback catalog used
 * when discovery is off and no cache exists.
 *
 * Costs are USD per million tokens, converted from StepFun's RMB pricing at
 * ¥7.2/US$ as (input / output / cache-hit).
 */
interface CatalogEntry {
  id: string;
  name: string;
  reasoning: boolean;
  input: InputType[];
  contextWindow: number;
  maxTokens: number;
  /** `reasoning_effort` values the model accepts (only for models whose live
   * `/v1/models` entry does not list them). */
  efforts?: string[];
  cost?: { input: number; output: number; cacheRead: number };
}

const FALLBACK_MODELS: CatalogEntry[] = [
  // ¥7 / ¥20 / ¥0.70 per M. Flagship agentic model: 1M context, 64K output,
  // text+image+video in (pi can only send text+image), effort low…max.
  {
    id: "step-5",
    name: "Step 5",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1024000,
    maxTokens: 64000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    cost: { input: 0.97, output: 2.78, cacheRead: 0.1 },
  },
  // Previous flagship, same ceiling, reasoning capped at `high`.
  {
    id: "step-5-preview",
    name: "Step 5 Preview",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1024000,
    maxTokens: 64000,
    efforts: ["low", "medium", "high"],
    cost: { input: 0.97, output: 2.78, cacheRead: 0.1 },
  },
  // ¥1.35 / ¥8.1 / ¥0.27 per M. Fast multimodal reasoning: 256K context.
  {
    id: "step-3.7-flash",
    name: "Step 3.7 Flash",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 262144,
    maxTokens: 32768,
    efforts: ["low", "medium", "high"],
    cost: { input: 0.19, output: 1.13, cacheRead: 0.04 },
  },
  // ¥0.7 / ¥2.1 / ¥0.14 per M. Text-only reasoning flagship: 256K context.
  {
    id: "step-3.5-flash",
    name: "Step 3.5 Flash",
    reasoning: true,
    input: ["text"],
    contextWindow: 262144,
    maxTokens: 32768,
    efforts: ["low", "medium", "high"],
    cost: { input: 0.1, output: 0.29, cacheRead: 0.02 },
  },
  // Agent-optimised variant of step-3.5-flash, same specs and pricing.
  {
    id: "step-3.5-flash-2603",
    name: "Step 3.5 Flash 2603",
    reasoning: true,
    input: ["text"],
    contextWindow: 262144,
    maxTokens: 32768,
    efforts: ["low", "medium", "high"],
    cost: { input: 0.1, output: 0.29, cacheRead: 0.02 },
  },
  // ¥2.5 / ¥8 / ¥0.5 per M. Legacy vision model: 32K context, no reasoning.
  {
    id: "step-1o-turbo-vision",
    name: "Step-1o Turbo Vision",
    reasoning: false,
    input: ["text", "image"],
    contextWindow: 32000,
    maxTokens: 8192,
    cost: { input: 0.35, output: 1.11, cacheRead: 0.07 },
  },
  // GUI/computer-use model; not on the public pricing page (cost unknown).
  {
    id: "step-gui",
    name: "Step GUI",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 262144,
    maxTokens: 32768,
  },
  // Step Plan router. Documented as Step-Plan-channel-only, but the account's
  // `/v1/models` advertises `chat` and `/v1` answers it, so it is kept.
  {
    id: "step-router-v1",
    name: "Step Router V1",
    reasoning: true,
    input: ["text"],
    contextWindow: 262144,
    maxTokens: 32768,
  },
];

/** Fast lookup for catalog-covered ids. */
const PROFILES = new Map(FALLBACK_MODELS.map((m) => [m.id, m]));

// ── Heuristics for ids the catalog does not cover yet ───────────────────────

const PARAM_HEURISTICS: [RegExp, { ctx: number; max: number }][] = [
  // NOTE: order matters — `step-5` also prefixes `step-5-preview`.
  [/^step-5/, { ctx: 1024000, max: 64000 }],
  [/^step-router/, { ctx: 262144, max: 32768 }],
  [/^step-(3|4)/, { ctx: 262144, max: 32768 }],
  [/vision/, { ctx: 32000, max: 8192 }],
  [/^step/, { ctx: 262144, max: 32768 }],
];

function guessParams(id: string): { ctx: number; max: number } {
  for (const [re, p] of PARAM_HEURISTICS) {
    if (re.test(id)) return p;
  }
  return { ctx: 131072, max: 8192 };
}

/** Reasoning-capable families: the step-3/step-5 reasoning lines. Vision-only
 * legacy models are pinned by the catalog; speech models never get here (no
 * `chat` protocol). */
const NON_REASONING = [/vision/];

function guessReasoning(id: string): boolean {
  return !NON_REASONING.some((re) => re.test(id));
}

const IMAGE_INPUT = [/^step-5/, /^step-3\.7/, /vision/, /gui/];

function guessInput(id: string): InputType[] {
  return IMAGE_INPUT.some((re) => re.test(id)) ? ["text", "image"] : ["text"];
}

function displayName(id: string): string {
  // step-4.5-flash → Step 4.5 Flash, step-1o-turbo-vision → Step 1o Turbo Vision
  return id
    .split("-")
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join(" ");
}

// ── Reasoning-effort mapping ───────────────────────────────────────────────

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];

/**
 * Translate a model's `reasoning_effort_support_list` into pi's thinking-level
 * map. Levels at or below the model's floor collapse onto that floor (StepFun has
 * no "thinking off" switch), levels above its ceiling collapse onto the ceiling.
 * Returns undefined when the model accepts no `reasoning_effort` at all, which
 * also switches off `supportsReasoningEffort` so pi never sends the field.
 */
function effortMap(efforts?: string[]): ThinkingLevelMap | undefined {
  if (!efforts || efforts.length === 0) return undefined;
  const supported = efforts
    .filter((e) => EFFORT_ORDER.includes(e))
    .sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  if (supported.length === 0) return undefined;

  const clamp = (target: string): string => {
    const targetRank = EFFORT_ORDER.indexOf(target);
    let best = supported[0];
    for (const effort of supported) {
      if (EFFORT_ORDER.indexOf(effort) <= targetRank) best = effort;
    }
    return best;
  };

  const floor = supported[0];
  return {
    off: floor,
    minimal: floor,
    low: clamp("low"),
    medium: clamp("medium"),
    high: clamp("high"),
    xhigh: clamp("xhigh"),
    max: clamp("max"),
  };
}

// ── Compat ──────────────────────────────────────────────────────────────────

/**
 * Base compat for all StepFun models (see the header comment for the reasoning
 * behind each flag). `thinkingFormat` is deliberately absent: that is what makes
 * pi send the OpenAI-style top-level `reasoning_effort` StepFun documents.
 */
function baseCompat(supportsReasoningEffort: boolean): Record<string, unknown> {
  return {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort,
    supportsUsageInStreaming: false,
    supportsFinishReason: true,
    maxTokensField: "max_tokens",
    supportsStrictMode: false,
    requiresNonNullAssistantContent: true,
  };
}

// ── API key resolution ──────────────────────────────────────────────────────

/**
 * API key lookup for discovery (the factory runs before pi injects auth into
 * requests, so the `/models` fetch needs its own key). Precedence mirrors pi's
 * request-time order:
 *   1. /login stored credential for `stepfun`
 *   2. STEPFUN_API_KEY env var (this extension's name)
 *   3. STEP_API_KEY env var (the name StepFun's own docs use)
 */
function resolveApiKey(): string {
  const stored = readStoredCredential("stepfun");
  if (stored?.type === "api_key" && stored.key) return stored.key;
  return process.env.STEPFUN_API_KEY ?? process.env.STEP_API_KEY ?? "";
}

// ── Live discovery ──────────────────────────────────────────────────────────

/** A model pi can drive over Chat Completions: the API lists a `chat` protocol. */
function isChatModel(m: LiveModel): boolean {
  return Array.isArray(m.supported_protocols) && m.supported_protocols.includes("chat");
}

async function fetchLiveModels(config: ResolvedConfig): Promise<LiveModel[]> {
  const key = resolveApiKey();
  const resp = await fetch(`${config.baseUrl}/models`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`/v1/models HTTP ${resp.status}`);
  const data = (await resp.json()) as { data?: LiveModel[] };
  const all = (data.data ?? []).filter((m) => m && typeof m.id === "string" && m.id);
  const chat = all.filter(isChatModel);
  const ids = applyFilter(chat.map((m) => m.id), config);
  if (ids.length === 0) {
    throw new Error(
      `no chat models after filter (got ${all.length} models, ${chat.length} chat-capable)`,
    );
  }
  const wanted = new Set(ids);
  const seen = new Set<string>();
  const out: LiveModel[] = [];
  for (const m of chat) {
    if (wanted.has(m.id) && !seen.has(m.id)) {
      seen.add(m.id);
      out.push(m);
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

// ── Model construction ──────────────────────────────────────────────────────

/**
 * Build a model config: live `/v1/models` metadata first, static catalog second,
 * heuristics third, and the user's `overrides` on top. The catalog is consulted
 * for fields the endpoint omits (pricing, older models' max output) and for a
 * nicer display name.
 */
function buildModel(live: LiveModel, overrides: Record<string, ModelOverride> = {}): ModelConfig {
  const id = live.id;
  const profile = PROFILES.get(id);
  const override = overrides[id] ?? {};
  const params = guessParams(id);

  const reasoning = override.reasoning ?? live.enable_reason ?? profile?.reasoning ?? guessReasoning(id);
  // Live modality flag wins whenever it is present (false is meaningful: no
  // images), otherwise fall back to the static catalog, then to heuristics.
  const input: InputType[] =
    override.input
    ?? (typeof live.enable_vision_input === "boolean"
      ? live.enable_vision_input ? ["text", "image"] : ["text"]
      : profile?.input ?? guessInput(id));
  // A level map only exists for models that accept `reasoning_effort`; without
  // one, pi skips the field entirely and the model uses its own default depth.
  const thinkingLevelMap = effortMap(
    override.efforts
      ? override.efforts
      : live.reasoning_effort_support_list ?? profile?.efforts,
  );

  return {
    id,
    name: profile?.name ?? displayName(id),
    reasoning,
    input,
    cost: {
      input: profile?.cost?.input ?? 0,
      output: profile?.cost?.output ?? 0,
      cacheRead: profile?.cost?.cacheRead ?? 0,
      cacheWrite: 0,
    },
    contextWindow: override.contextWindow ?? live.max_input_tokens ?? profile?.contextWindow ?? params.ctx,
    maxTokens: override.maxTokens ?? live.max_output_tokens ?? profile?.maxTokens ?? params.max,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    compat: baseCompat(!!thinkingLevelMap),
  };
}

function buildModels(live: LiveModel[], overrides: Record<string, ModelOverride>): ModelConfig[] {
  return live.map((m) => buildModel(m, overrides));
}

/** Static fallback catalog with the user's filter and overrides applied. */
function fallbackModels(config: ResolvedConfig): ModelConfig[] {
  const built = buildModels(
    FALLBACK_MODELS.map((m) => ({ id: m.id })),
    config.overrides,
  );
  const filtered = filterModels(built, config);
  return filtered.length > 0 ? filtered : built;
}

/**
 * Apply the user's include/exclude filter to an already-built list (needed on
 * the cache path: the filter must not wait for the next background refresh).
 */
function filterModels(
  models: ModelConfig[],
  filter: { include: RegExp[]; exclude: RegExp[] },
): ModelConfig[] {
  const kept = new Set(applyFilter(models.map((m) => m.id), filter));
  return models.filter((m) => kept.has(m.id));
}

/**
 * Re-apply `overrides` on top of an already-built list (the cache holds full
 * model configs, so editing `overrides` must not wait for the next background
 * refresh to take effect).
 */
function applyOverrides(
  models: ModelConfig[],
  overrides: Record<string, ModelOverride>,
): ModelConfig[] {
  return models.map((m) => {
    const override = overrides[m.id];
    if (!override) return m;
    const reasoning = override.reasoning ?? m.reasoning;
    const next: ModelConfig = {
      ...m,
      reasoning,
      input: override.input ?? m.input,
      contextWindow: override.contextWindow ?? m.contextWindow,
      maxTokens: override.maxTokens ?? m.maxTokens,
    };
    if (override.efforts) {
      const map = effortMap(override.efforts);
      if (map) next.thinkingLevelMap = map;
      else delete next.thinkingLevelMap;
      next.compat = baseCompat(!!map);
    } else if (!reasoning) {
      delete next.thinkingLevelMap;
      next.compat = baseCompat(false);
    }
    return next;
  });
}

// ── Cache ───────────────────────────────────────────────────────────────────

interface CacheEntry {
  fetchedAt: string;
  models: ModelConfig[];
}

function userCacheDir(): string {
  return join(homedir(), ".pi", "agent");
}

function readCache(): ModelConfig[] | undefined {
  try {
    const p = join(userCacheDir(), CACHE_FILENAME);
    if (!existsSync(p)) return undefined;
    const raw = readFileSync(p, "utf8");
    const entry = JSON.parse(raw) as Partial<CacheEntry>;
    if (Array.isArray(entry.models) && entry.models.length > 0) {
      return entry.models as ModelConfig[];
    }
  } catch {
    // ignore malformed cache
  }
  return undefined;
}

function writeCache(models: ModelConfig[]): void {
  try {
    const dir = userCacheDir();
    mkdirSync(dir, { recursive: true });
    const entry: CacheEntry = { fetchedAt: new Date().toISOString(), models };
    writeFileSync(join(dir, CACHE_FILENAME), JSON.stringify(entry, null, 2) + "\n", "utf8");
  } catch {
    // best-effort
  }
}

// ── Extension entry ─────────────────────────────────────────────────────────

/**
 * Wrap a resolved key as a literal pi config value. pi's config-value parser
 * treats `$VAR`/`${VAR}` as env references and `$$` as an escaped literal `$`,
 * so a key starting with `$` must be escaped. (StepFun keys do not, but guard
 * anyway.)
 */
function asLiteralConfigValue(key: string): string {
  return key.startsWith("$") ? `$${key}` : key;
}

function register(pi: ExtensionAPI, baseUrl: string, apiKey: string, models: ModelConfig[]): void {
  pi.registerProvider("stepfun", {
    name: "StepFun (阶跃星辰)",
    baseUrl,
    apiKey,
    api: "openai-completions",
    authHeader: true,
    models,
  });
}

export default async function (pi: ExtensionAPI) {
  // Keep the `$STEPFUN_API_KEY` env reference when the user exported that var.
  // Otherwise pass the key resolved from /login or STEP_API_KEY as a literal; a
  // stored auth.json credential still takes precedence at request time.
  const apiKey = process.env.STEPFUN_API_KEY
    ? API_KEY_REF
    : asLiteralConfigValue(resolveApiKey()) || API_KEY_REF;

  const config = loadConfig();
  const enabled = discoveryEnabled();
  const cached = readCache();

  let models: ModelConfig[];
  let source: string;

  if (cached) {
    // Re-apply the user's filter and overrides to the cached list. If the filter
    // matches nothing, keep the unfiltered cache rather than registering an
    // empty provider.
    const filtered = filterModels(cached, config);
    models = applyOverrides(filtered.length > 0 ? filtered : cached, config.overrides);
    source = `cache (${models.length} models)`;
    register(pi, config.baseUrl, apiKey, models);

    if (enabled) {
      // Warm cache: refresh in the background and update the cache file so the
      // *next* startup picks up new models. The current session keeps using the
      // cached list (re-registering mid-session is unsafe — the captured `pi`
      // goes stale after session replacement/reload).
      refreshInBackground(config).catch(() => {
        /* silent by design */
      });
      source += " + background refresh";
    } else {
      source += " (discovery off)";
    }
  } else if (enabled) {
    try {
      const live = await fetchLiveModels(config);
      models = buildModels(live, config.overrides);
      source = `live (${models.length} models)`;
      writeCache(models);
    } catch (e) {
      models = fallbackModels(config);
      source = `fallback (${models.length} models) — ${e instanceof Error ? e.message : String(e)}`;
    }
    register(pi, config.baseUrl, apiKey, models);
  } else {
    models = fallbackModels(config);
    source = `fallback (${models.length} models) (discovery off)`;
    register(pi, config.baseUrl, apiKey, models);
  }

  pi.on("session_start", (_event, ctx) => {
    ctx.ui.notify(`[stepfun] model source: ${source}`, "info");
  });

  // Fix: ensure the message sequence starts with a "user" role. After
  // compaction a transcript can start with an assistant turn, which
  // OpenAI-compatible endpoints commonly reject.
  pi.on("before_provider_request", (event, ctx) => {
    if (ctx.model?.provider !== "stepfun") return;

    const payload = event.payload as { messages?: Array<{ role: string }> };
    const messages = payload?.messages;
    if (!messages || messages.length === 0) return;

    if (messages[0].role === "assistant") {
      return {
        ...payload,
        messages: [{ role: "user", content: "(continuing from previous context)" }, ...messages],
      };
    }

    return undefined;
  });
}

async function refreshInBackground(config: ResolvedConfig): Promise<void> {
  try {
    const live = await fetchLiveModels(config);
    writeCache(buildModels(live, config.overrides));
    // Silent: this runs as a fire-and-forget background task with no ctx, so any
    // terminal output (stdout/stderr) would corrupt pi's TUI. The next
    // session_start notify reflects the refreshed cache.
  } catch {
    // Silent on failure: keep the existing cache.
  }
}
