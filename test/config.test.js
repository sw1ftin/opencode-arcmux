import test from "node:test";
import assert from "node:assert/strict";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  chmodSync,
  statSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import {
  configUsesEnvApiKey,
  parseConfigText,
  readConfigFile,
  resolveConfigPath,
  updateConfigText,
  validateConfigV2,
  writeConfigText,
} from "../src/config.js";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "opencode-arcmux-config-"));
}

function sampleProviders() {
  return {
    arcmux: {
      name: "ARCMUX",
      package: "@opencode/ai/providers/openai/responses",
      env: ["ARCMUX_API_KEY"],
      settings: {
        baseURL: "https://api.arcmux.net/v1",
        apiKey: "{env:ARCMUX_API_KEY}",
      },
      models: {
        "new-model": {
          name: "New Model",
          limit: { context: 128000, output: 128000 },
          capabilities: { input: ["text"], output: ["text"] },
        },
      },
    },
    "arcmux-chat": {
      name: "ARCMUX (Chat Completions)",
      package: "@opencode/ai/providers/openai-compatible",
      env: ["ARCMUX_API_KEY"],
      settings: {
        baseURL: "https://api.arcmux.net/v1",
        apiKey: "{env:ARCMUX_API_KEY}",
      },
      models: {},
    },
    "arcmux-anthropic": {
      name: "ARCMUX (Anthropic)",
      package: "@opencode/ai/providers/anthropic",
      env: ["ARCMUX_API_KEY"],
      settings: {
        baseURL: "https://api.arcmux.net/v1",
        apiKey: "{env:ARCMUX_API_KEY}",
      },
      headers: { Authorization: "Bearer {env:ARCMUX_API_KEY}" },
      models: {},
    },
    "arcmux-images": {
      name: "ARCMUX (Images)",
      package: "@opencode/ai/providers/openai-compatible",
      settings: {
        baseURL: "https://api.arcmux.net/v1",
        apiKey: "{env:ARCMUX_API_KEY}",
      },
      models: {
        "gpt-image-2": {
          type: "image",
          name: "GPT Image 2",
          package: "@opencode/ai/providers/openai-compatible/images",
          capabilities: { input: ["text", "image"], output: ["image"] },
        },
      },
    },
  };
}

test("resolveConfigPath follows explicit, env, XDG and home order", async () => {
  const dir = tempDir();
  const home = join(dir, "home");
  const xdg = join(dir, "xdg");
  const custom = join(dir, "custom.jsonc");
  mkdirSync(join(xdg, "opencode"), { recursive: true });
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  writeFileSync(custom, "{}");

  // Missing explicit path is still honored so sync can create it.
  assert.equal(
    await resolveConfigPath({ explicitPath: join(dir, "missing.jsonc"), env: {}, homeDir: home }),
    join(dir, "missing.jsonc"),
  );

  // Existing explicit path wins.
  assert.equal(
    await resolveConfigPath({ explicitPath: custom, env: { OPENCODE_CONFIG: custom }, homeDir: home }),
    custom,
  );

  // Existing OPENCODE_CONFIG wins over XDG.
  assert.equal(
    await resolveConfigPath({ env: { OPENCODE_CONFIG: custom }, homeDir: home }),
    custom,
  );

  // Missing OPENCODE_CONFIG is ignored.
  const xdgJson = join(xdg, "opencode", "opencode.json");
  writeFileSync(xdgJson, "{}");
  assert.equal(
    await resolveConfigPath({
      env: { OPENCODE_CONFIG: join(dir, "nope"), XDG_CONFIG_HOME: xdg },
      homeDir: home,
    }),
    xdgJson,
  );

  // XDG jsonc wins over XDG json.
  const xdgJsonc = join(xdg, "opencode", "opencode.jsonc");
  writeFileSync(xdgJsonc, "{}");
  assert.equal(
    await resolveConfigPath({ env: { XDG_CONFIG_HOME: xdg }, homeDir: home }),
    xdgJsonc,
  );

  // Home jsonc beats home json.
  const homeJsonc = join(home, ".config", "opencode", "opencode.jsonc");
  writeFileSync(homeJsonc, "{}");
  assert.equal(await resolveConfigPath({ env: {}, homeDir: home }), homeJsonc);
  writeFileSync(join(home, ".config", "opencode", "opencode.json"), "{}");
  assert.equal(await resolveConfigPath({ env: {}, homeDir: home }), homeJsonc);
});

test("parseConfigText validates v2 schema and rejects legacy provider", () => {
  const parsed = parseConfigText('{\n  // comment\n  "providers": {"other": {}},\n}\n');
  assert.deepEqual(parsed, { providers: { other: {} } });

  assert.throws(
    () => parseConfigText('{"provider": {"old": {}}}'),
    /устаревшая схема provider/,
  );
  assert.throws(() => parseConfigText('{"providers": []}'), /providers.*объектом/);
  assert.throws(() => parseConfigText("{ broken"), /Не удалось разобрать/);
  assert.throws(() => parseConfigText("[]"), /Конфигурация/);
  assert.throws(() => validateConfigV2({ providers: [] }), /providers/);
  assert.throws(() => validateConfigV2({ provider: {} }), /устаревшая схема/);
  assert.doesNotThrow(() => validateConfigV2({ providers: {}, provider: { legacy: {} } }));
  assert.doesNotThrow(() => validateConfigV2(undefined));
});

test("readConfigFile handles missing, existing and invalid files", async () => {
  const dir = tempDir();
  const file = join(dir, "opencode.jsonc");
  assert.deepEqual(await readConfigFile(file), { exists: false, text: "", mode: null });
  writeFileSync(file, '{ "providers": {} }');
  const existing = await readConfigFile(file);
  assert.equal(existing.exists, true);
  assert.equal(existing.text, '{ "providers": {} }');
  assert.equal(existing.mode, statSync(file).mode & 0o777);
  // readConfigFile only reads raw text; parsing happens in parseConfigText.
  writeFileSync(file, "{ oops");
  assert.equal((await readConfigFile(file)).text, "{ oops");
  await assert.rejects(readConfigFile(dir), /Не удалось прочитать/);
});

test("configUsesEnvApiKey detects env templates and ignores literal keys", () => {
  const envConfig = { providers: sampleProviders() };
  assert.equal(configUsesEnvApiKey(envConfig), true);

  const headersOnly = {
    providers: {
      "arcmux-anthropic": { headers: { Authorization: "Bearer {env:ARCMUX_API_KEY}" } },
    },
  };
  assert.equal(configUsesEnvApiKey(headersOnly), true);

  const literal = { providers: { arcmux: { settings: { apiKey: "sk-literal" } } } };
  assert.equal(configUsesEnvApiKey(literal), false);

  const envOnly = { providers: { arcmux: { env: ["ARCMUX_API_KEY"] } } };
  assert.equal(configUsesEnvApiKey(envOnly), true);

  assert.equal(configUsesEnvApiKey({ providers: { other: {} } }), false);
  assert.equal(configUsesEnvApiKey({}), false);
});

test("updateConfigText preserves comments, formatting and unrelated providers", () => {
  const original = `{
  // Top level comment
  "$schema": "https://opencode.ai/config.json",
  "model": "arcmux-chat/old", // default model
  "providers": {
    // Foreign provider must survive untouched
    "other": {
      "name": "Other",
      "package": "other-package",
      "settings": { "baseURL": "https://example.invalid/v1", "apiKey": "keep-me" },
      "models": { "keep": { "name": "Keep" } }
    },
    "arcmux": {
      "name": "Old name",
      "package": "old-package",
      "models": { "stale": {} }
    },
  },
  "plugins": ["billion-context"],
}
`;
  const providers = sampleProviders();
  const updated = updateConfigText(original, providers, { filePath: "/tmp/opencode.jsonc" });

  // Comments outside managed provider blocks survive.
  assert.match(updated, /\/\/ Top level comment/);
  assert.match(updated, /\/\/ default model/);
  assert.match(updated, /\/\/ Foreign provider must survive untouched/);
  assert.match(updated, /"plugins": \["billion-context"\]/);

  const parsed = parseJsonc(updated);
  assert.deepEqual(parsed.providers.other, parseJsonc(original).providers.other);
  assert.deepEqual(parsed.providers.arcmux, providers.arcmux);
  assert.deepEqual(parsed.providers["arcmux-chat"], providers["arcmux-chat"]);
  assert.deepEqual(parsed.providers["arcmux-anthropic"], providers["arcmux-anthropic"]);
  assert.deepEqual(parsed.providers["arcmux-images"], providers["arcmux-images"]);
  assert.equal(parsed.providers.arcmux.models.stale, undefined);
  assert.equal(parsed.model, "arcmux-chat/old");
  assert.deepEqual(parsed.plugins, ["billion-context"]);

  // Root key order is preserved.
  assert.ok(updated.indexOf('"$schema"') < updated.indexOf('"model"'));
  assert.ok(updated.indexOf('"model"') < updated.indexOf('"providers"'));
  assert.ok(updated.indexOf('"providers"') < updated.indexOf('"plugins"'));
});

test("updateConfigText inserts providers when missing and handles empty files", () => {
  const updated = updateConfigText('{\n  // keep\n  "plugins": []\n}\n', sampleProviders(), {
    filePath: "/tmp/opencode.jsonc",
  });
  assert.match(updated, /\/\/ keep/);
  const parsed = parseJsonc(updated);
  assert.deepEqual(parsed, { plugins: [], providers: sampleProviders() });

  const fromEmpty = updateConfigText("", sampleProviders(), { filePath: "/tmp/opencode.jsonc" });
  assert.deepEqual(parseJsonc(fromEmpty), { providers: sampleProviders() });

  // A comment-only file is not valid JSONC config; it fails safely without writes.
  assert.throws(
    () => updateConfigText("// just a comment\n", sampleProviders(), { filePath: "/tmp/opencode.jsonc" }),
    /Не удалось разобрать/,
  );
});

test("updateConfigText rejects legacy v1 configs without producing output", () => {
  const legacy = '{ "provider": { "arcmux": { "models": {} } } }';
  assert.throws(
    () => updateConfigText(legacy, sampleProviders(), { filePath: "/tmp/opencode.jsonc" }),
    /устаревшая схема/,
  );
});

test("updateConfigText does not mutate its input and output always parses", () => {
  const original = '{ "providers": {} }';
  const providers = sampleProviders();
  const snapshot = JSON.stringify(providers);
  const updated = updateConfigText(original, providers, { filePath: "/tmp/opencode.jsonc" });
  assert.equal(JSON.stringify(providers), snapshot);
  assert.equal(original, '{ "providers": {} }');
  assert.deepEqual(parseJsonc(updated).providers, sampleProviders());
});

test("writeConfigText writes atomically, creates dirs and sets safe permissions", async () => {
  const dir = tempDir();
  const file = join(dir, "nested", "opencode.jsonc");
  await writeConfigText(file, '{"providers":{}}\n');
  assert.equal(readFileSync(file, "utf8"), '{"providers":{}}\n');
  assert.equal(existsSync(file), true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(dir, "nested")), ["opencode.jsonc"]);

  const existing = join(dir, "existing.jsonc");
  writeFileSync(existing, "old");
  chmodSync(existing, 0o640);
  await writeConfigText(existing, "new\n");
  assert.equal(readFileSync(existing, "utf8"), "new\n");
  assert.equal(statSync(existing).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(dir).sort(), ["existing.jsonc", "nested"]);
});
