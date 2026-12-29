import test from "node:test";
import assert from "node:assert/strict";
import {
  buildManagedProviders,
  buildModelCost,
  classifyModel,
  GENERIC_CHAT_PRESET,
  MANAGED_PROVIDER_IDS,
  num,
} from "../src/generator.js";

function makeModel(overrides) {
  return {
    id: "gpt-6.2-astra",
    name: "GPT 6.2 Astra",
    apis: ["responses"],
    context_window: 200000,
    max_input_tokens: 180000,
    max_output_tokens: 64000,
    input: "2.5",
    output: "10",
    cache_read: "0.25",
    cache_write: "",
    cache_write_1h: null,
    ...overrides,
  };
}

test("num parses numeric strings and omits invalid or negative values", () => {
  assert.equal(num("2.50"), 2.5);
  assert.equal(num(0), 0);
  assert.equal(num("-1"), undefined);
  assert.equal(num(""), undefined);
  assert.equal(num(null), undefined);
  assert.equal(num("abc"), undefined);
  assert.equal(num(Number.POSITIVE_INFINITY), undefined);
});

test("classifyModel respects explicit apis and fallback presets", () => {
  assert.equal(
    classifyModel({ id: "claude-opus-5-5-kiro", apis: ["messages", "chat_completions", "responses"] }),
    "arcmux-anthropic",
  );
  assert.equal(
    classifyModel({ id: "claude-sonnet-5-5-kiro", apis: ["chat_completions", "responses"] }),
    "arcmux-chat",
  );
  assert.equal(classifyModel({ id: "deepseek-v4.1-flash", apis: ["chat", "responses"] }), "arcmux-chat");
  assert.equal(classifyModel({ id: "gpt-6.3-astra", apis: ["responses"] }), "arcmux");
  assert.equal(classifyModel({ id: "mystery-model", apis: ["responses"] }), "arcmux");
  assert.equal(classifyModel({ id: "mystery-model", apis: ["messages"] }), null);

  // Arcmux may expose several APIs for one model; the provider must follow the model family.
  const allApis = ["chat_completions", "responses", "messages"];
  assert.equal(classifyModel({ id: "gpt-6.3-astra", apis: allApis }), "arcmux");
  assert.equal(classifyModel({ id: "mystery-model", apis: allApis }), "arcmux");
  assert.equal(classifyModel({ id: "claude-opus-5-5-kiro", apis: allApis }), "arcmux-anthropic");
  assert.equal(classifyModel({ id: "deepseek-v4.1-flash", apis: allApis }), "arcmux-chat");
  assert.equal(classifyModel({ id: "glm-5.3", apis: allApis }), "arcmux-chat");

  assert.equal(classifyModel({ id: "claude-anything" }), "arcmux-anthropic");
  assert.equal(classifyModel({ id: "glm-5.3-flash" }), "arcmux-chat");
  assert.equal(classifyModel({ id: "kimi-k3.1-pro" }), "arcmux-chat");
  assert.equal(classifyModel({ id: "gpt-6.2-astra" }), "arcmux");
  assert.equal(classifyModel({ id: "other-model" }), "arcmux");
  assert.equal(classifyModel({ id: "   " }), null);
  assert.equal(classifyModel(null), null);
});

test("buildModelCost handles cache pricing and long-context tiers", () => {
  assert.deepEqual(
    buildModelCost({ input: "2.5", output: 10, cache_read: 0.25, cache_write: 1, cache_write_1h: 1.5 }),
    {
      input: 2.5,
      output: 10,
      cache: { read: 0.25, write: 1, write_1h: 1.5 },
    },
  );
  assert.deepEqual(buildModelCost({ input: "", output: null, cache_read: "x" }), undefined);

  const tiered = buildModelCost({
    input: "1",
    output: "5",
    cache_read: "0.1",
    long_context: {
      threshold: "272000",
      input: "2",
      output: "",
      cache_write_1h: "",
    },
  });
  assert.deepEqual(tiered, [
    { input: 1, output: 5, cache: { read: 0.1 } },
    {
      tier: { type: "context", size: 272000 },
      input: 2,
      output: 5,
      cache: { read: 0.1 },
    },
  ]);

  // A tier without a valid threshold falls back to the plain base cost.
  assert.deepEqual(buildModelCost({ input: 1, long_context: { threshold: 0, input: 2 } }), { input: 1 });
});

test("buildManagedProviders builds v2 models for all three providers", () => {
  const models = [
    makeModel({ id: "gpt-6.2-astra", name: "GPT 6.2 Astra" }),
    makeModel({
      id: "mystery-plain",
      name: "",
      apis: ["responses"],
      input: undefined,
      output: undefined,
      cache_read: undefined,
    }),
    makeModel({
      id: "deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      apis: ["chat_completions"],
      max_input_tokens: undefined,
      context_window: "256000",
      max_output_tokens: undefined,
    }),
    makeModel({
      id: "claude-opus-5-5-kiro",
      name: "Claude Opus 5.5 Kiro",
      apis: ["messages"],
      max_output_tokens: undefined,
    }),
    makeModel({ id: "disabled-model", disabled: true }),
    makeModel({ id: "not-in-api-key" }),
    makeModel({ id: "unsupported-api", apis: ["embeddings"] }),
  ];
  const allowed = ["gpt-6.2-astra", "mystery-plain", "deepseek-v4.1-flash", "claude-opus-5-5-kiro", "disabled-model", "unsupported-api"];

  const built = buildManagedProviders(models, allowed, {
    authMode: "env",
    existing: {
      arcmux: { name: "My ARCMUX", models: { "old-model": {}, "gpt-6.2-astra": {} } },
      "arcmux-chat": { models: { "deepseek-v4.1-flash": {}, "kimi-k3": {} } },
      "arcmux-anthropic": { models: {} },
    },
    configModel: "arcmux-chat/kimi-k3",
  });

  assert.deepEqual(Object.keys(built.providers), Array.from(MANAGED_PROVIDER_IDS));
  assert.deepEqual(built.stats, { totalModels: 4, added: 2, updated: 2, removed: 2, skipped: 3 });
  assert.equal(built.warnings.length, 1);
  assert.match(built.warnings[0], /kimi-k3/);

  // Provider shell keeps the existing display name and env template.
  assert.equal(built.providers.arcmux.name, "My ARCMUX");
  assert.equal(built.providers.arcmux.package, "@opencode/ai/providers/openai/responses");
  assert.deepEqual(built.providers.arcmux.env, ["ARCMUX_API_KEY"]);
  assert.deepEqual(built.providers.arcmux.settings, {
    baseURL: "https://api.arcmux.net/v1",
    apiKey: "{env:ARCMUX_API_KEY}",
  });
  assert.equal(built.providers["arcmux-anthropic"].name, "ARCMUX (Anthropic)");
  assert.deepEqual(built.providers["arcmux-anthropic"].headers, {
    Authorization: "Bearer {env:ARCMUX_API_KEY}",
  });

  // Sorted model keys inside each provider.
  assert.deepEqual(Object.keys(built.providers.arcmux.models), ["gpt-6.2-astra", "mystery-plain"]);
  assert.deepEqual(Object.keys(built.providers["arcmux-chat"].models), ["deepseek-v4.1-flash"]);
  assert.deepEqual(Object.keys(built.providers["arcmux-anthropic"].models), ["claude-opus-5-5-kiro"]);

  const chatModel = built.providers["arcmux-chat"].models["deepseek-v4.1-flash"];
  assert.equal(chatModel.name, "DeepSeek V4.1 Flash");
  assert.deepEqual(chatModel.limit, { context: 256000, output: 384000 });
  assert.deepEqual(chatModel.capabilities, {
    input: ["text", "image"],
    output: ["text"],
    reasoning: { supported: true },
  });
  assert.deepEqual(chatModel.compatibility, { reasoningField: "reasoning_content" });
  assert.deepEqual(chatModel.settings, { reasoningEffort: "high" });
  assert.deepEqual(chatModel.variants, [
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "high", settings: { reasoningEffort: "high" } },
    { id: "max", settings: { reasoningEffort: "max" } },
  ]);
  assert.deepEqual(chatModel.cost, {
    input: 2.5,
    output: 10,
    cache: { read: 0.25 },
  });
});

test("multi-API models are grouped by family instead of the order of apis", () => {
  const apis = ["chat_completions", "responses", "messages"];
  const models = [
    makeModel({ id: "gpt-6.3-astra", name: "GPT-6.3 Astra", apis }),
    makeModel({ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", apis }),
    makeModel({ id: "claude-opus-5-5-kiro", name: "Claude Opus 5.5 · Kiro", apis }),
  ];
  const built = buildManagedProviders(models, models.map((model) => model.id), { authMode: "env" });

  assert.deepEqual(Object.keys(built.providers.arcmux.models), ["gpt-6.3-astra"]);
  assert.deepEqual(Object.keys(built.providers["arcmux-chat"].models), ["deepseek-v4.1-flash"]);
  assert.deepEqual(Object.keys(built.providers["arcmux-anthropic"].models), ["claude-opus-5-5-kiro"]);
  assert.equal(built.stats.totalModels, 3);
});

test("presets, API efforts, and provider-specific settings are applied correctly", () => {
  const models = [
    makeModel({
      id: "muse-spark-1.3-contributor",
      apis: ["chat_completions"],
      max_input_tokens: 64000,
      max_output_tokens: 4096,
    }),
    makeModel({ id: "generic-chat-model", apis: ["chat_completions"], name: "Generic" }),
    makeModel({
      id: "deepseek-v4.1-flash",
      apis: ["chat_completions"],
      efforts: ["low", "max"],
      max_output_tokens: 12345,
    }),
    makeModel({ id: "claude-sonnet-5-5-kiro", apis: ["messages"] }),
    makeModel({ id: "gpt-6.2-astra", apis: ["responses"] }),
  ];
  const built = buildManagedProviders(models, models.map((m) => m.id), {
    authMode: "literal",
    apiKey: "sk-literal-secret",
  });

  const muse = built.providers["arcmux-chat"].models["muse-spark-1.3-contributor"];
  assert.equal(muse.limit.output, 4096);
  assert.deepEqual(muse.capabilities.input, ["text"]);
  assert.deepEqual(muse.settings, { reasoningEffort: "high" });
  assert.deepEqual(
    muse.variants.map((variant) => variant.id),
    ["minimal", "low", "medium", "high", "xhigh"],
  );

  const generic = built.providers["arcmux-chat"].models["generic-chat-model"];
  assert.deepEqual(generic.settings, { reasoningEffort: "high" });
  assert.deepEqual(
    generic.variants.map((variant) => variant.id),
    GENERIC_CHAT_PRESET.efforts,
  );

  const deepseek = built.providers["arcmux-chat"].models["deepseek-v4.1-flash"];
  assert.equal(deepseek.limit.output, 12345);
  // Preferred "high" is missing from API efforts, so the first API effort becomes default.
  assert.deepEqual(deepseek.settings, { reasoningEffort: "low" });
  assert.deepEqual(deepseek.variants, [
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "max", settings: { reasoningEffort: "max" } },
  ]);

  const claude = built.providers["arcmux-anthropic"].models["claude-sonnet-5-5-kiro"];
  assert.deepEqual(claude.settings, { thinking: { type: "adaptive" }, effort: "high" });
  assert.equal(claude.compatibility, undefined);
  assert.deepEqual(claude.variants[0], { id: "low", settings: { effort: "low" } });
  assert.deepEqual(claude.variants.find((variant) => variant.id === "high"), {
    id: "high",
    settings: { effort: "high" },
  });
  assert.equal(claude.variants.length, 6);

  const gpt = built.providers.arcmux.models["gpt-6.2-astra"];
  assert.deepEqual(gpt.settings, { reasoningEffort: "high" });
  assert.equal(gpt.compatibility, undefined);
  assert.deepEqual(gpt.variants[0], { id: "low", settings: { reasoningEffort: "low" } });

  // Literal auth writes the key into managed providers and does not add env.
  for (const providerId of MANAGED_PROVIDER_IDS) {
    const provider = built.providers[providerId];
    assert.equal(provider.env, undefined);
    assert.equal(provider.settings.apiKey, "sk-literal-secret");
  }
  assert.deepEqual(built.providers["arcmux-anthropic"].headers, {
    Authorization: "Bearer sk-literal-secret",
  });
});

test("plain responses models have no reasoning settings; literal mode requires a key", () => {
  const built = buildManagedProviders(
    [
      makeModel({
        id: "plain-model",
        name: "",
        apis: ["responses"],
        input: undefined,
        output: undefined,
        cache_read: undefined,
        cache_write: undefined,
        cache_write_1h: undefined,
        context_window: undefined,
        max_input_tokens: undefined,
        max_output_tokens: undefined,
      }),
    ],
    ["plain-model"],
    { authMode: "literal", apiKey: "sk-key" },
  );
  const model = built.providers.arcmux.models["plain-model"];
  assert.equal(model.name, "plain-model");
  assert.equal(model.cost, undefined);
  assert.deepEqual(model.limit, { context: 128000, output: 128000 });
  assert.deepEqual(model.capabilities, { input: ["text"], output: ["text"] });
  assert.equal(model.settings, undefined);
  assert.equal(model.variants, undefined);

  assert.throws(
    () => buildManagedProviders([], [], { authMode: "literal", apiKey: "" }),
    /API key/,
  );
  const empty = buildManagedProviders([], [], { authMode: "env" });
  assert.equal(empty.stats.totalModels, 0);
  for (const providerId of MANAGED_PROVIDER_IDS) {
    assert.deepEqual(empty.providers[providerId].models, {});
  }
});

test("summary entries from /v1/models can enrich sparse account models", () => {
  const built = buildManagedProviders(
    [{ id: "gpt-6.2-astra", apis: ["responses"], input: 1, output: 2 }],
    [
      {
        id: "gpt-6.2-astra",
        efforts: ["low", "high"],
        max_output_tokens: 4096,
        context_window: 8000,
      },
    ],
    { authMode: "env" },
  );
  const model = built.providers.arcmux.models["gpt-6.2-astra"];
  assert.deepEqual(model.settings, { reasoningEffort: "high" });
  assert.deepEqual(model.variants, [
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "high", settings: { reasoningEffort: "high" } },
  ]);
  assert.equal(model.limit.output, 4096);
  assert.equal(model.limit.context, 8000);
  assert.equal(model.cost.input, 1);
});
