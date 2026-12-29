export const PROVIDER_BASE_URL = "https://api.arcmux.net/v1";
export const ENV_API_KEY_TEMPLATE = "{env:ARCMUX_API_KEY}";
export const API_KEY_ENV_NAME = "ARCMUX_API_KEY";

export const PROVIDER_IDS = Object.freeze({
  responses: "arcmux",
  chat: "arcmux-chat",
  anthropic: "arcmux-anthropic",
});

export const MANAGED_PROVIDER_IDS = Object.freeze([
  PROVIDER_IDS.responses,
  PROVIDER_IDS.chat,
  PROVIDER_IDS.anthropic,
]);

export const DEFAULT_CONTEXT = 128000;
export const DEFAULT_OUTPUT = 128000;

export const CHAT_PRESETS = Object.freeze({
  "deepseek-v4.1-flash": {
    efforts: ["low", "high", "max"],
    defaultEffort: "high",
    output: 384000,
    images: true,
  },
  "glm-5.3-flash": {
    efforts: ["low", "high", "max"],
    defaultEffort: "high",
    output: 131072,
    images: true,
  },
  "kimi-k3.1-pro": {
    efforts: ["low", "high", "max"],
    defaultEffort: "high",
    output: 131072,
    images: true,
  },
  "mimo-v2.6-flash": {
    efforts: ["low", "medium", "high", "max"],
    defaultEffort: "high",
    output: 131072,
    images: true,
  },
  "muse-spark-1.3-contributor": {
    efforts: ["minimal", "low", "medium", "high", "xhigh"],
    defaultEffort: "high",
    output: 131072,
    images: false,
  },
});

export const GENERIC_CHAT_PRESET = Object.freeze({
  efforts: ["low", "medium", "high", "xhigh", "max"],
  defaultEffort: "high",
  output: DEFAULT_OUTPUT,
  images: true,
});

export const CLAUDE_GPT_PRESET = Object.freeze({
  efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
  defaultEffort: "high",
  output: DEFAULT_OUTPUT,
  images: true,
});

export const PLAIN_RESPONSES_PRESET = Object.freeze({
  efforts: [],
  defaultEffort: null,
  output: DEFAULT_OUTPUT,
  images: false,
});

const CHAT_PREFIXES = ["deepseek", "glm", "kimi", "mimo", "muse"];
const API_ALIASES = { chat: "chat_completions" };

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeApiName(value) {
  const api = String(value).trim().toLowerCase();
  return API_ALIASES[api] ?? api;
}

export function num(value) {
  let n;
  if (typeof value === "number") n = value;
  else if (typeof value === "string" && value.trim() !== "") n = Number(value);
  else return undefined;
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.round(n * 1e6) / 1e6;
}

function positiveInt(value) {
  const n = num(value);
  if (n === undefined || n <= 0) return undefined;
  return Math.round(n);
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const raw = typeof item === "string" ? item : isRecord(item) && typeof item.id === "string" ? item.id : "";
    const effort = raw.trim().toLowerCase();
    if (effort && !out.includes(effort)) out.push(effort);
  }
  return out;
}

function extractEfforts(model) {
  if (!isRecord(model)) return [];
  const keys = [
    "efforts",
    "reasoning_efforts",
    "reasoningEfforts",
    "supported_efforts",
    "supported_reasoning_efforts",
    "reasoning_effort_options",
  ];
  for (const key of keys) {
    const list = stringList(model[key]);
    if (list.length > 0) return list;
  }
  if (isRecord(model.reasoning)) {
    const list = stringList(model.reasoning.efforts ?? model.reasoning.supported_efforts);
    if (list.length > 0) return list;
  }
  if (isRecord(model.capabilities) && isRecord(model.capabilities.reasoning)) {
    const list = stringList(model.capabilities.reasoning.efforts);
    if (list.length > 0) return list;
  }
  return [];
}

function supportsApi(model, api) {
  if (Array.isArray(model.apis) && model.apis.length > 0) {
    return model.apis.some((entry) => typeof entry === "string" && normalizeApiName(entry) === api);
  }
  const id = typeof model.id === "string" ? model.id.trim().toLowerCase() : "";
  if (api === "messages") return id.startsWith("claude-");
  if (api === "chat_completions") return CHAT_PREFIXES.some((prefix) => id.startsWith(prefix));
  if (api === "responses") {
    if (!id || id.startsWith("claude-") || CHAT_PREFIXES.some((prefix) => id.startsWith(prefix))) {
      return false;
    }
    return true;
  }
  return false;
}

export function classifyModel(model) {
  if (!isRecord(model)) return null;
  const id = typeof model.id === "string" ? model.id.trim().toLowerCase() : "";
  if (!id) return null;

  const hasMessages = supportsApi(model, "messages");
  const hasChat = supportsApi(model, "chat_completions");
  const hasResponses = supportsApi(model, "responses");

  if (id.startsWith("claude-")) {
    if (hasMessages) return PROVIDER_IDS.anthropic;
    if (hasChat) return PROVIDER_IDS.chat;
    if (hasResponses) return PROVIDER_IDS.responses;
    return null;
  }
  if (CHAT_PREFIXES.some((prefix) => id.startsWith(prefix))) {
    if (hasChat) return PROVIDER_IDS.chat;
    if (hasResponses) return PROVIDER_IDS.responses;
    return null;
  }
  if (hasResponses) return PROVIDER_IDS.responses;
  if (hasChat) return PROVIDER_IDS.chat;
  return null;
}

export function buildCost(source = {}) {
  if (!isRecord(source)) return undefined;
  const cost = {};
  const input = num(source.input);
  const output = num(source.output);
  if (input !== undefined) cost.input = input;
  if (output !== undefined) cost.output = output;

  const cache = {};
  const read = num(source.cache_read);
  const write = num(source.cache_write);
  const write1h = num(source.cache_write_1h);
  if (read !== undefined) cache.read = read;
  if (write !== undefined) cache.write = write;
  if (write1h !== undefined) cache.write_1h = write1h;
  if (Object.keys(cache).length > 0) cost.cache = cache;

  return Object.keys(cost).length > 0 ? cost : undefined;
}

function buildTierCost(raw, longContext) {
  const pick = (key) => {
    const tierValue = num(longContext[key]);
    return tierValue !== undefined ? tierValue : num(raw[key]);
  };
  return buildCost({
    input: pick("input"),
    output: pick("output"),
    cache_read: pick("cache_read"),
    cache_write: pick("cache_write"),
    cache_write_1h: pick("cache_write_1h"),
  });
}

export function buildModelCost(raw) {
  const base = buildCost(raw);
  if (!base) return undefined;
  if (isRecord(raw.long_context)) {
    const threshold = positiveInt(raw.long_context.threshold);
    if (threshold !== undefined) {
      const tierCost = buildTierCost(raw, raw.long_context);
      if (tierCost) return [base, { tier: { type: "context", size: threshold }, ...tierCost }];
    }
  }
  return base;
}

function resolveImages(raw, fallback) {
  if (typeof raw.images === "boolean") return raw.images;
  if (typeof raw.vision === "boolean") return raw.vision;
  if (Array.isArray(raw.input_modalities)) return raw.input_modalities.some((item) => String(item).toLowerCase() === "image");
  if (isRecord(raw.capabilities) && Array.isArray(raw.capabilities.input)) {
    return raw.capabilities.input.some((item) => String(item).toLowerCase() === "image");
  }
  return fallback;
}

function presetFor(raw, provider) {
  const id = typeof raw.id === "string" ? raw.id.trim().toLowerCase() : "";
  if (provider === PROVIDER_IDS.anthropic) {
    return { ...CLAUDE_GPT_PRESET, thinking: true };
  }
  if (provider === PROVIDER_IDS.chat) {
    const preset = CHAT_PRESETS[id] ?? GENERIC_CHAT_PRESET;
    return { ...preset, thinking: true };
  }
  if (id.startsWith("gpt-")) {
    return { ...CLAUDE_GPT_PRESET, thinking: true };
  }
  return { ...PLAIN_RESPONSES_PRESET, thinking: false };
}

function chooseDefaultEffort(efforts, preferred) {
  if (preferred && efforts.includes(preferred)) return preferred;
  const high = "high";
  if (efforts.includes(high)) return high;
  return efforts[0];
}

function buildModelForProvider(raw, providerId) {
  const kind = providerId === PROVIDER_IDS.responses ? "responses" : providerId === PROVIDER_IDS.chat ? "chat" : "anthropic";
  const preset = presetFor(raw, providerId);
  const apiEfforts = extractEfforts(raw);
  const hasApiEfforts = apiEfforts.length > 0;
  const efforts = hasApiEfforts ? apiEfforts : preset.efforts;
  const thinking = hasApiEfforts || preset.thinking;
  const effort = thinking ? chooseDefaultEffort(efforts, preset.defaultEffort) : null;

  const apiOutput = positiveInt(raw.max_output_tokens);
  const output = apiOutput ?? preset.output ?? DEFAULT_OUTPUT;
  const apiInput = positiveInt(raw.max_input_tokens);
  const context = apiInput ?? positiveInt(raw.context_window) ?? DEFAULT_CONTEXT;
  const images = resolveImages(raw, preset.images);
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : raw.id;

  const limit = { context };
  if (apiInput !== undefined) limit.input = apiInput;
  limit.output = output;

  const capabilities = {
    input: images ? ["text", "image"] : ["text"],
    output: ["text"],
    ...(thinking ? { reasoning: { supported: true } } : {}),
  };

  const cost = buildModelCost(raw);
  const model = {
    name,
    ...(cost !== undefined ? { cost } : {}),
    limit,
    capabilities,
  };

  if (thinking) {
    const variants = efforts
      .filter((id) => id !== effort)
      .map((id) => ({
        id,
        settings: kind === "anthropic" ? { effort: id } : { reasoningEffort: id },
      }));

    if (kind === "anthropic") {
      model.settings = { thinking: { type: "adaptive" }, effort };
    } else {
      if (kind === "chat") model.compatibility = { reasoningField: "reasoning_content" };
      model.settings = { reasoningEffort: effort };
    }
    if (variants.length > 0) model.variants = variants;
  }

  return model;
}

function normalizeAllowed(allowedIds) {
  const map = new Map();
  if (allowedIds instanceof Map) {
    for (const [id, meta] of allowedIds) if (typeof id === "string" && id.trim()) map.set(id.trim(), meta);
    return map;
  }
  if (typeof allowedIds === "string") {
    if (allowedIds.trim()) map.set(allowedIds.trim(), null);
    return map;
  }
  for (const item of allowedIds ?? []) {
    if (typeof item === "string") {
      if (item.trim()) map.set(item.trim(), null);
    } else if (isRecord(item) && typeof item.id === "string" && item.id.trim()) {
      map.set(item.id.trim(), item);
    }
  }
  return map;
}

function mergeRawWithSummary(raw, summary) {
  if (!isRecord(summary)) return raw;
  const merged = { ...raw };
  for (const [key, value] of Object.entries(summary)) {
    if (merged[key] === undefined || merged[key] === null) merged[key] = value;
  }
  return merged;
}

function buildProviderObject(providerId, models, options, existingName) {
  const authMode = options.authMode === "literal" ? "literal" : "env";
  const apiKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";
  if (authMode === "literal" && !apiKey) {
    throw new Error("Literal auth mode requires an API key");
  }
  const apiKeyValue = authMode === "literal" ? apiKey : ENV_API_KEY_TEMPLATE;

  const specs = {
    [PROVIDER_IDS.responses]: {
      name: "ARCMUX",
      package: "@opencode/ai/providers/openai/responses",
    },
    [PROVIDER_IDS.chat]: {
      name: "ARCMUX (Chat Completions)",
      package: "@opencode/ai/providers/openai-compatible",
    },
    [PROVIDER_IDS.anthropic]: {
      name: "ARCMUX (Anthropic)",
      package: "@opencode/ai/providers/anthropic",
    },
  };
  const spec = specs[providerId];
  const provider = {
    name: existingName || spec.name,
    package: spec.package,
  };
  if (authMode === "env") provider.env = [API_KEY_ENV_NAME];
  provider.settings = { baseURL: PROVIDER_BASE_URL, apiKey: apiKeyValue };
  if (providerId === PROVIDER_IDS.anthropic) {
    provider.headers = { Authorization: `Bearer ${apiKeyValue}` };
  }
  provider.models = models;
  return provider;
}

export function buildManagedProviders(models, allowedIds, options = {}) {
  const allowed = normalizeAllowed(allowedIds);
  const existingProviders = isRecord(options.existing) ? options.existing : {};
  const generated = {
    [PROVIDER_IDS.responses]: {},
    [PROVIDER_IDS.chat]: {},
    [PROVIDER_IDS.anthropic]: {},
  };
  const warnings = [];
  let skipped = 0;
  const seen = new Set();

  for (const item of Array.isArray(models) ? models : []) {
    if (!isRecord(item)) {
      skipped += 1;
      continue;
    }
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || item.disabled === true || seen.has(id)) {
      skipped += 1;
      continue;
    }
    if (!allowed.has(id)) {
      skipped += 1;
      continue;
    }
    const effective = mergeRawWithSummary(item, allowed.get(id));
    const providerId = classifyModel(effective);
    if (!providerId) {
      skipped += 1;
      continue;
    }
    seen.add(id);
    generated[providerId][id] = buildModelForProvider(effective, providerId);
  }

  const providers = {};
  for (const providerId of MANAGED_PROVIDER_IDS) {
    const sorted = {};
    for (const id of Object.keys(generated[providerId]).sort()) {
      sorted[id] = generated[providerId][id];
    }
    const existingName =
      isRecord(existingProviders[providerId]) && typeof existingProviders[providerId].name === "string"
        ? existingProviders[providerId].name.trim()
        : "";
    providers[providerId] = buildProviderObject(providerId, sorted, options, existingName);
  }

  const oldIds = new Set();
  for (const providerId of MANAGED_PROVIDER_IDS) {
    const oldModels = existingProviders[providerId]?.models;
    if (isRecord(oldModels)) {
      for (const id of Object.keys(oldModels)) oldIds.add(id);
    }
  }
  const newIds = new Set(seen);
  let added = 0;
  let updated = 0;
  for (const id of newIds) {
    if (oldIds.has(id)) updated += 1;
    else added += 1;
  }
  let removed = 0;
  for (const id of oldIds) {
    if (!newIds.has(id)) removed += 1;
  }

  if (typeof options.configModel === "string" && options.configModel.includes("/")) {
    const slash = options.configModel.indexOf("/");
    const providerPart = options.configModel.slice(0, slash).trim();
    const modelPart = options.configModel.slice(slash + 1).trim();
    if (
      MANAGED_PROVIDER_IDS.includes(providerPart) &&
      modelPart &&
      !(modelPart in generated[providerPart])
    ) {
      warnings.push(
        `Модель по умолчанию "${options.configModel}" отсутствует в новой синхронизации — проверьте поле "model" в конфигурации.`,
      );
    }
  }

  return {
    providers,
    stats: {
      totalModels: newIds.size,
      added,
      updated,
      removed,
      skipped,
    },
    warnings,
  };
}
