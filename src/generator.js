export const PROVIDER_BASE_URL = "https://api.arcmux.net/v1";
export const DISCOVERY_FORMAT = "openrouter";

// Site guide uses ARCMUX_KEY; existing installations of the plugin use ARCMUX_API_KEY.
export const API_KEY_ENV_NAME = "ARCMUX_KEY";
export const LEGACY_API_KEY_ENV_NAME = "ARCMUX_API_KEY";
export const ENV_KEY_ALIASES = Object.freeze([API_KEY_ENV_NAME, LEGACY_API_KEY_ENV_NAME]);
export const ENV_API_KEY_TEMPLATE = `{env:${API_KEY_ENV_NAME}}`;
export const LEGACY_ENV_API_KEY_TEMPLATE = `{env:${LEGACY_API_KEY_ENV_NAME}}`;

export const PROVIDER_IDS = Object.freeze({
  responses: "arcmux",
  chat: "arcmux-chat",
  anthropic: "arcmux-anthropic",
  images: "arcmux-images",
});

export const PROVIDER_SPECS = Object.freeze({
  [PROVIDER_IDS.responses]: Object.freeze({
    id: PROVIDER_IDS.responses,
    name: "ARCMUX",
    package: "@opencode/ai/providers/openai/responses",
    discoveryPath: "/v1/models/responses",
  }),
  [PROVIDER_IDS.chat]: Object.freeze({
    id: PROVIDER_IDS.chat,
    name: "ARCMUX (Chat Completions)",
    package: "@opencode/ai/providers/openai-compatible",
    discoveryPath: "/v1/models/chat",
  }),
  [PROVIDER_IDS.anthropic]: Object.freeze({
    id: PROVIDER_IDS.anthropic,
    name: "ARCMUX (Anthropic)",
    package: "@opencode/ai/providers/anthropic",
    discoveryPath: "/v1/models/anthropic",
  }),
  [PROVIDER_IDS.images]: Object.freeze({
    id: PROVIDER_IDS.images,
    name: "ARCMUX (Images)",
    package: "@opencode/ai/providers/openai-compatible",
    discoveryPath: null,
    catalogPath: "/models/images",
    modelPackage: "@opencode/ai/providers/openai-compatible/images",
  }),
});

export const MANAGED_PROVIDER_IDS = Object.freeze([
  PROVIDER_IDS.responses,
  PROVIDER_IDS.chat,
  PROVIDER_IDS.anthropic,
  PROVIDER_IDS.images,
]);

const ENV_TEMPLATE_PATTERN = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function envTemplateName(template) {
  if (typeof template !== "string") return null;
  const match = ENV_TEMPLATE_PATTERN.exec(template.trim());
  return match ? match[1] : null;
}

function normalizeDiscoveredList(raw) {
  const ids = [];
  const names = new Map();
  const seen = new Set();
  let skipped = 0;
  for (const item of Array.isArray(raw) ? raw : []) {
    const id =
      typeof item === "string"
        ? item.trim()
        : isRecord(item) && typeof item.id === "string"
          ? item.id.trim()
          : "";
    if (!id || seen.has(id)) {
      skipped += 1;
      continue;
    }
    seen.add(id);
    ids.push(id);
    const name = isRecord(item) && typeof item.name === "string" ? item.name.trim() : "";
    if (name) names.set(id, name);
  }
  return { ids, names, skipped };
}

function imageModelName(id, names) {
  const explicit = names.get(id);
  if (explicit) return explicit;
  const match = /^gpt-image-(.+)$/i.exec(id);
  return match ? `GPT Image ${match[1]}` : id;
}

function buildImageModel(id, names, packageName) {
  return {
    type: "image",
    name: imageModelName(id, names),
    package: packageName,
    capabilities: {
      input: ["text", "image"],
      output: ["image"],
    },
  };
}

function discoveredFor(discovered, providerId) {
  if (discovered instanceof Map) return discovered.get(providerId);
  if (isRecord(discovered)) return discovered[providerId];
  return undefined;
}

export function buildManagedProviders(options = {}) {
  const authMode = options.authMode === "literal" ? "literal" : "env";
  const envTemplate = typeof options.envTemplate === "string" ? options.envTemplate.trim() : "";
  const apiKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";

  if (authMode === "literal" && !apiKey) {
    throw new Error("Literal auth mode requires an API key");
  }
  if (authMode === "env" && !envTemplateName(envTemplate)) {
    throw new Error("Env auth mode requires a valid {env:NAME} template");
  }

  const existingProviders = isRecord(options.existing) ? options.existing : {};
  const providers = {};
  const modelCounts = {};
  const discoveredIds = {};
  const newIds = new Set();
  const newImageIds = new Set();
  const warnings = [];
  let skipped = 0;
  let totalModels = 0;

  for (const providerId of MANAGED_PROVIDER_IDS) {
    const spec = PROVIDER_SPECS[providerId];
    const existing = existingProviders[providerId];
    const existingName =
      isRecord(existing) && typeof existing.name === "string" ? existing.name.trim() : "";
    const { ids, names, skipped: invalid } = normalizeDiscoveredList(
      discoveredFor(options.discovered, providerId),
    );
    skipped += invalid;
    modelCounts[providerId] = ids.length;
    totalModels += ids.length;
    discoveredIds[providerId] = new Set(ids);
    for (const id of ids) newIds.add(id);

    const provider = {
      name: existingName || spec.name,
      package: spec.package,
      settings: {
        baseURL: PROVIDER_BASE_URL,
        apiKey: authMode === "literal" ? apiKey : envTemplate,
      },
    };
    if (spec.discoveryPath) {
      provider.discovery = {
        format: DISCOVERY_FORMAT,
        path: spec.discoveryPath,
      };
    } else {
      provider.models = {};
      for (const id of ids) {
        provider.models[id] = buildImageModel(id, names, spec.modelPackage);
        newImageIds.add(id);
      }
    }
    providers[providerId] = provider;
  }

  const oldIds = new Set();
  let hasStaticModels = false;
  for (const providerId of MANAGED_PROVIDER_IDS) {
    const existing = existingProviders[providerId];
    if (isRecord(existing) && isRecord(existing.models)) {
      hasStaticModels = true;
      for (const id of Object.keys(existing.models)) oldIds.add(id);
    }
  }

  let added = 0;
  let updated = 0;
  let removed = 0;
  if (hasStaticModels) {
    // Only image models are persisted statically now. Text discovery models are
    // not stored in config, so they should not count as newly added on every sync.
    for (const id of oldIds) {
      if (newIds.has(id)) updated += 1;
      else removed += 1;
    }
    for (const id of newImageIds) {
      if (!oldIds.has(id)) added += 1;
    }
  } else {
    updated = totalModels;
  }

  if (typeof options.configModel === "string" && options.configModel.includes("/")) {
    const slash = options.configModel.indexOf("/");
    const providerPart = options.configModel.slice(0, slash).trim();
    const rawModelPart = options.configModel.slice(slash + 1).trim();
    const modelPart = rawModelPart.split("#")[0].trim();
    if (
      MANAGED_PROVIDER_IDS.includes(providerPart) &&
      modelPart &&
      !discoveredIds[providerPart].has(modelPart)
    ) {
      warnings.push(
        `Модель по умолчанию "${options.configModel}" отсутствует в каталоге Arcmux для провайдера ${providerPart} — проверьте поле "model" в конфигурации.`,
      );
    }
  }

  return {
    providers,
    modelCounts,
    stats: {
      totalModels,
      added,
      updated,
      removed,
      skipped,
    },
    warnings,
  };
}
