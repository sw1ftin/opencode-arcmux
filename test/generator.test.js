import test from "node:test";
import assert from "node:assert/strict";
import {
  API_KEY_ENV_NAME,
  DISCOVERY_FORMAT,
  ENV_API_KEY_TEMPLATE,
  ENV_KEY_ALIASES,
  LEGACY_API_KEY_ENV_NAME,
  LEGACY_ENV_API_KEY_TEMPLATE,
  MANAGED_PROVIDER_IDS,
  PROVIDER_BASE_URL,
  PROVIDER_SPECS,
  buildManagedProviders,
  envTemplateName,
} from "../src/generator.js";

const IMAGE_MODELS = ["gpt-image-2", "gpt-image-2.5", "gpt-image-2.6"];

const DISCOVERED = {
  arcmux: ["gpt-6.3-astra", { id: "gpt-6.2-astra" }],
  "arcmux-chat": ["deepseek-v4.1-flash", { id: "glm-5.3" }],
  "arcmux-anthropic": [{ id: "claude-opus-5-5-kiro" }],
  "arcmux-images": ["gpt-image-2", { id: "gpt-image-2.5", name: "Custom Image Name" }, "gpt-image-2.6"],
};

function imageModel(name) {
  return {
    type: "image",
    name,
    package: "@opencode/ai/providers/openai-compatible/images",
    capabilities: { input: ["text", "image"], output: ["image"] },
  };
}

test("env template helpers and constants match the Arcmux native discovery guide", () => {
  assert.equal(API_KEY_ENV_NAME, "ARCMUX_KEY");
  assert.equal(LEGACY_API_KEY_ENV_NAME, "ARCMUX_API_KEY");
  assert.deepEqual(Array.from(ENV_KEY_ALIASES), ["ARCMUX_KEY", "ARCMUX_API_KEY"]);
  assert.equal(ENV_API_KEY_TEMPLATE, "{env:ARCMUX_KEY}");
  assert.equal(LEGACY_ENV_API_KEY_TEMPLATE, "{env:ARCMUX_API_KEY}");
  assert.equal(DISCOVERY_FORMAT, "openrouter");
  assert.equal(PROVIDER_BASE_URL, "https://api.arcmux.net/v1");
  assert.deepEqual(Array.from(MANAGED_PROVIDER_IDS), [
    "arcmux",
    "arcmux-chat",
    "arcmux-anthropic",
    "arcmux-images",
  ]);
  assert.equal(PROVIDER_SPECS.arcmux.discoveryPath, "/v1/models/responses");
  assert.equal(PROVIDER_SPECS["arcmux-chat"].discoveryPath, "/v1/models/chat");
  assert.equal(PROVIDER_SPECS["arcmux-anthropic"].discoveryPath, "/v1/models/anthropic");
  assert.equal(PROVIDER_SPECS["arcmux-images"].discoveryPath, null);
  assert.equal(PROVIDER_SPECS["arcmux-images"].catalogPath, "/models/images");
  assert.equal(
    PROVIDER_SPECS["arcmux-images"].modelPackage,
    "@opencode/ai/providers/openai-compatible/images",
  );
  assert.deepEqual(Array.from(MANAGED_PROVIDER_IDS, (id) => PROVIDER_SPECS[id].package), [
    "@opencode/ai/providers/openai/responses",
    "@opencode/ai/providers/openai-compatible",
    "@opencode/ai/providers/anthropic",
    "@opencode/ai/providers/openai-compatible",
  ]);

  assert.equal(envTemplateName("{env:ARCMUX_KEY}"), "ARCMUX_KEY");
  assert.equal(envTemplateName("  {env:CUSTOM_KEY_1}  "), "CUSTOM_KEY_1");
  assert.equal(envTemplateName("{env:1BAD}"), null);
  assert.equal(envTemplateName("sk-literal"), null);
  assert.equal(envTemplateName(null), null);
});

test("buildManagedProviders writes native discovery providers in env mode", () => {
  const existing = {
    arcmux: {
      name: "My ARCMUX",
      package: "old/package",
      env: ["ARCMUX_API_KEY"],
      headers: { Authorization: "Bearer old" },
      settings: { baseURL: "old", apiKey: "{env:ARCMUX_API_KEY}" },
      models: { "old-model": {}, "gpt-6.3-astra": {} },
    },
    "arcmux-chat": {
      name: "  ",
      models: { "deepseek-v4.1-flash": {} },
    },
    "arcmux-anthropic": {
      name: "Custom Anthropic",
    },
    "arcmux-images": {
      name: "My Images",
      models: { "gpt-image-2.5": {} },
    },
    other: { name: "Other", models: { untouched: {} } },
  };
  const built = buildManagedProviders({
    authMode: "env",
    envTemplate: LEGACY_ENV_API_KEY_TEMPLATE,
    existing,
    configModel: "arcmux-chat/glm-5.3#high",
    discovered: {
      arcmux: ["gpt-6.3-astra", { id: "gpt-6.2-astra" }, "", "gpt-6.3-astra"],
      "arcmux-chat": DISCOVERED["arcmux-chat"],
      "arcmux-anthropic": DISCOVERED["arcmux-anthropic"],
      "arcmux-images": DISCOVERED["arcmux-images"],
    },
  });

  assert.deepEqual(Object.keys(built.providers), [
    "arcmux",
    "arcmux-chat",
    "arcmux-anthropic",
    "arcmux-images",
  ]);
  assert.deepEqual(built.modelCounts, {
    arcmux: 2,
    "arcmux-chat": 2,
    "arcmux-anthropic": 1,
    "arcmux-images": 3,
  });
  assert.deepEqual(built.stats, { totalModels: 8, added: 2, updated: 3, removed: 1, skipped: 2 });
  assert.deepEqual(built.warnings, []);

  assert.deepEqual(built.providers.arcmux, {
    name: "My ARCMUX",
    package: "@opencode/ai/providers/openai/responses",
    settings: {
      baseURL: "https://api.arcmux.net/v1",
      apiKey: "{env:ARCMUX_API_KEY}",
    },
    discovery: { format: "openrouter", path: "/v1/models/responses" },
  });
  assert.deepEqual(built.providers["arcmux-chat"], {
    name: "ARCMUX (Chat Completions)",
    package: "@opencode/ai/providers/openai-compatible",
    settings: {
      baseURL: "https://api.arcmux.net/v1",
      apiKey: "{env:ARCMUX_API_KEY}",
    },
    discovery: { format: "openrouter", path: "/v1/models/chat" },
  });
  assert.deepEqual(built.providers["arcmux-anthropic"], {
    name: "Custom Anthropic",
    package: "@opencode/ai/providers/anthropic",
    settings: {
      baseURL: "https://api.arcmux.net/v1",
      apiKey: "{env:ARCMUX_API_KEY}",
    },
    discovery: { format: "openrouter", path: "/v1/models/anthropic" },
  });

  assert.deepEqual(built.providers["arcmux-images"], {
    name: "My Images",
    package: "@opencode/ai/providers/openai-compatible",
    settings: {
      baseURL: "https://api.arcmux.net/v1",
      apiKey: "{env:ARCMUX_API_KEY}",
    },
    models: {
      "gpt-image-2": imageModel("GPT Image 2"),
      "gpt-image-2.5": imageModel("Custom Image Name"),
      "gpt-image-2.6": imageModel("GPT Image 2.6"),
    },
  });

  for (const providerId of MANAGED_PROVIDER_IDS) {
    const provider = built.providers[providerId];
    assert.equal(provider.env, undefined);
    assert.equal(provider.headers, undefined);
    if (providerId === "arcmux-images") {
      assert.equal(provider.discovery, undefined);
    } else {
      assert.equal(provider.models, undefined);
    }
  }
  // The caller's existing providers are not mutated.
  assert.deepEqual(Object.keys(existing.arcmux.models), ["old-model", "gpt-6.3-astra"]);
  assert.equal(existing.arcmux.settings.baseURL, "old");
});

test("buildManagedProviders supports literal auth and counts an initial catalog as updated", () => {
  const built = buildManagedProviders({
    authMode: "literal",
    apiKey: "  sk-literal-secret  ",
    discovered: {
      arcmux: ["gpt-6.3-astra", { id: "gpt-6.2-astra" }],
      "arcmux-chat": ["deepseek-v4.1-flash", "glm-5.3"],
      "arcmux-anthropic": ["claude-opus-5-5-kiro"],
      "arcmux-images": ["gpt-image-2", { id: "gpt-image-2.6" }],
    },
  });
  assert.deepEqual(built.stats, { totalModels: 7, added: 0, updated: 7, removed: 0, skipped: 0 });
  for (const provider of Object.values(built.providers)) {
    assert.equal(provider.settings.apiKey, "sk-literal-secret");
    assert.equal(provider.settings.baseURL, "https://api.arcmux.net/v1");
  }
  assert.deepEqual(Object.keys(built.providers["arcmux-images"].models), [
    "gpt-image-2",
    "gpt-image-2.6",
  ]);
});

test("buildManagedProviders accepts sparse discovery lists without failing", () => {
  const built = buildManagedProviders({
    authMode: "env",
    envTemplate: ENV_API_KEY_TEMPLATE,
    discovered: {
      arcmux: null,
      "arcmux-chat": "not-an-array",
      "arcmux-anthropic": [null, 42, { id: 7 }, { id: "   " }, "claude-opus-5-5-kiro"],
    },
  });
  assert.deepEqual(built.modelCounts, {
    arcmux: 0,
    "arcmux-chat": 0,
    "arcmux-anthropic": 1,
    "arcmux-images": 0,
  });
  assert.deepEqual(built.stats, { totalModels: 1, added: 0, updated: 1, removed: 0, skipped: 4 });

  const empty = buildManagedProviders({ authMode: "env", envTemplate: ENV_API_KEY_TEMPLATE });
  assert.equal(empty.stats.totalModels, 0);
  assert.equal(empty.stats.updated, 0);
  assert.equal(empty.stats.skipped, 0);
  for (const providerId of MANAGED_PROVIDER_IDS) {
    if (providerId === "arcmux-images") {
      assert.deepEqual(empty.providers[providerId].models, {});
      assert.equal(empty.providers[providerId].discovery, undefined);
    } else {
      assert.equal(empty.providers[providerId].models, undefined);
      assert.deepEqual(empty.providers[providerId].discovery, {
        format: "openrouter",
        path: PROVIDER_SPECS[providerId].discoveryPath,
      });
    }
  }
});

test("buildManagedProviders validates auth options", () => {
  assert.throws(() => buildManagedProviders({ authMode: "literal", apiKey: "" }), /API key/);
  assert.throws(() => buildManagedProviders({ authMode: "literal", apiKey: "   " }), /API key/);
  assert.throws(() => buildManagedProviders({ authMode: "env" }), /\{env:NAME\}/);
  assert.throws(
    () => buildManagedProviders({ authMode: "env", envTemplate: "sk-plain" }),
    /\{env:NAME\}/,
  );
});

test("buildManagedProviders warns when the top-level model is missing from discovery", () => {
  const missing = buildManagedProviders({
    authMode: "env",
    envTemplate: ENV_API_KEY_TEMPLATE,
    existing: { arcmux: { name: "A" } },
    discovered: DISCOVERED,
    configModel: "arcmux-chat/old-chat-model",
  });
  assert.equal(missing.warnings.length, 1);
  assert.match(missing.warnings[0], /old-chat-model/);
  assert.match(missing.warnings[0], /arcmux-chat/);

  const present = buildManagedProviders({
    authMode: "env",
    envTemplate: ENV_API_KEY_TEMPLATE,
    discovered: DISCOVERED,
    configModel: "arcmux-chat/glm-5.3#high",
  });
  assert.deepEqual(present.warnings, []);

  const managedProviderOnly = buildManagedProviders({
    authMode: "env",
    envTemplate: ENV_API_KEY_TEMPLATE,
    discovered: DISCOVERED,
    configModel: "arcmux/gpt-6.3-astra",
  });
  assert.deepEqual(managedProviderOnly.warnings, []);

  const otherProvider = buildManagedProviders({
    authMode: "env",
    envTemplate: ENV_API_KEY_TEMPLATE,
    discovered: DISCOVERED,
    configModel: "other/anything",
  });
  assert.deepEqual(otherProvider.warnings, []);

  const noSlash = buildManagedProviders({
    authMode: "env",
    envTemplate: ENV_API_KEY_TEMPLATE,
    discovered: DISCOVERED,
    configModel: "gpt-6.3-astra",
  });
  assert.deepEqual(noSlash.warnings, []);
});

test("buildManagedProviders accepts discovered maps and ignores unknown provider entries", () => {
  const discoveredMap = new Map([
    ["arcmux", ["gpt-6.3-astra"]],
    ["arcmux-chat", [{ id: "deepseek-v4.1-flash" }]],
    ["arcmux-anthropic", ["claude-opus-5-5-kiro"]],
    ["arcmux-images", [{ id: "gpt-image-2" }, { id: "gpt-image-2.6" }]],
    ["unknown", ["ignored"]],
  ]);
  const built = buildManagedProviders({
    authMode: "env",
    envTemplate: ENV_API_KEY_TEMPLATE,
    discovered: discoveredMap,
  });
  assert.deepEqual(built.modelCounts, {
    arcmux: 1,
    "arcmux-chat": 1,
    "arcmux-anthropic": 1,
    "arcmux-images": 2,
  });
  assert.equal(built.stats.totalModels, 5);
});

test("buildManagedProviders counts repeat syncs against persisted image models", () => {
  const first = buildManagedProviders({
    authMode: "env",
    envTemplate: ENV_API_KEY_TEMPLATE,
    discovered: DISCOVERED,
  });
  assert.deepEqual(first.stats, { totalModels: 8, added: 0, updated: 8, removed: 0, skipped: 0 });

  const second = buildManagedProviders({
    authMode: "env",
    envTemplate: ENV_API_KEY_TEMPLATE,
    existing: first.providers,
    discovered: DISCOVERED,
  });
  assert.deepEqual(second.stats, { totalModels: 8, added: 0, updated: 3, removed: 0, skipped: 0 });

  const changed = buildManagedProviders({
    authMode: "env",
    envTemplate: ENV_API_KEY_TEMPLATE,
    existing: first.providers,
    discovered: { ...DISCOVERED, "arcmux-images": ["gpt-image-2", { id: "gpt-image-3" }] },
  });
  assert.deepEqual(changed.stats, { totalModels: 7, added: 1, updated: 1, removed: 2, skipped: 0 });
});

test("buildManagedProviders normalizes sparse image catalogs and fallback names", () => {
  const built = buildManagedProviders({
    authMode: "env",
    envTemplate: ENV_API_KEY_TEMPLATE,
    discovered: {
      "arcmux-images": [null, 42, { id: "  " }, { id: "gpt-image-3" }, { id: "gpt-image-3" }],
    },
  });
  assert.deepEqual(built.modelCounts["arcmux-images"], 1);
  assert.equal(built.stats.skipped, 4);
  assert.equal(built.providers["arcmux-images"].models["gpt-image-3"].name, "GPT Image 3");

  const custom = buildManagedProviders({
    authMode: "env",
    envTemplate: ENV_API_KEY_TEMPLATE,
    discovered: { "arcmux-images": [{ id: "custom-image", name: "  Nice Image  " }] },
  });
  assert.equal(custom.providers["arcmux-images"].models["custom-image"].name, "Nice Image");
});
