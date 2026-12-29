import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promises as fs } from "node:fs";
import { applyEdits, modify, parse } from "jsonc-parser";
import { ENV_KEY_ALIASES, MANAGED_PROVIDER_IDS } from "./generator.js";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findEnvTemplate(value) {
  if (typeof value !== "string") return null;
  const match = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/.exec(value);
  if (!match) return null;
  return { template: match[0], name: match[1] };
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

async function isFile(filePath) {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function expandHome(filePath, home) {
  if (typeof filePath !== "string") return "";
  if (filePath === "~") return home;
  if (filePath.startsWith("~/")) return join(home, filePath.slice(2));
  return filePath;
}

export async function resolveConfigPath(options = {}) {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();

  if (typeof options.explicitPath === "string" && options.explicitPath.trim()) {
    return resolve(expandHome(options.explicitPath.trim(), home));
  }

  const envConfig = typeof env.OPENCODE_CONFIG === "string" ? env.OPENCODE_CONFIG.trim() : "";
  if (envConfig) {
    const candidate = resolve(expandHome(envConfig, home));
    if (await isFile(candidate)) return candidate;
  }

  const xdg = typeof env.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : "";
  const candidates = [];
  if (xdg) {
    const base = resolve(expandHome(xdg, home));
    candidates.push(join(base, "opencode", "opencode.jsonc"), join(base, "opencode", "opencode.json"));
  }
  const homeBase = join(home, ".config", "opencode");
  candidates.push(join(homeBase, "opencode.jsonc"), join(homeBase, "opencode.json"));

  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (await isFile(candidate)) return candidate;
  }
  return join(homeBase, "opencode.jsonc");
}

export async function readConfigFile(filePath) {
  try {
    const [text, stat] = await Promise.all([fs.readFile(filePath, "utf8"), fs.stat(filePath)]);
    return { exists: true, text, mode: stat.mode & 0o777 };
  } catch (err) {
    if (err && err.code === "ENOENT") return { exists: false, text: "", mode: null };
    const code = err && typeof err.code === "string" ? err.code : "ошибка";
    throw new Error(`Не удалось прочитать конфигурацию OpenCode (${filePath}): ${code}.`);
  }
}

export function validateConfigV2(config) {
  if (config === undefined) return;
  if (!isRecord(config)) {
    throw new Error("Конфигурация OpenCode должна быть JSON-объектом.");
  }
  if (config.provider !== undefined && config.providers === undefined) {
    throw new Error(
      "В конфигурации OpenCode используется устаревшая схема provider (v1). Переведите конфигурацию на схему providers (v2) и повторите синхронизацию.",
    );
  }
  if (config.providers !== undefined && !isRecord(config.providers)) {
    throw new Error('Поле "providers" в конфигурации OpenCode должно быть объектом.');
  }
}

export function parseConfigText(text, filePath = "") {
  const source = typeof text === "string" ? text : "";
  const errors = [];
  let config;
  if (source.trim() !== "") {
    config = parse(source, errors, { allowTrailingComma: true, disallowComments: false });
  }
  if (errors.length > 0) {
    const where = filePath ? ` (${filePath})` : "";
    throw new Error(`Не удалось разобрать конфигурацию OpenCode${where}: ошибка синтаксиса JSONC.`);
  }
  validateConfigV2(config);
  return config;
}

export function detectEnvApiKeyTemplate(config) {
  if (!isRecord(config) || !isRecord(config.providers)) return null;
  for (const providerId of MANAGED_PROVIDER_IDS) {
    const provider = config.providers[providerId];
    if (!isRecord(provider)) continue;
    if (isRecord(provider.settings) && typeof provider.settings.apiKey === "string") {
      const found = findEnvTemplate(provider.settings.apiKey);
      if (found) return found;
    }
    if (isRecord(provider.headers) && typeof provider.headers.Authorization === "string") {
      const found = findEnvTemplate(provider.headers.Authorization);
      if (found) return found;
    }
    if (Array.isArray(provider.env) && ENV_KEY_ALIASES.some((name) => provider.env.includes(name))) {
      if (!isRecord(provider.settings) || typeof provider.settings.apiKey !== "string") {
        const name = ENV_KEY_ALIASES.find((candidate) => provider.env.includes(candidate));
        return { template: `{env:${name}}`, name };
      }
    }
  }
  return null;
}

export function configUsesEnvApiKey(config) {
  return detectEnvApiKeyTemplate(config) !== null;
}

export function detectFormatting(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let insertSpaces = true;
  let tabSize = 2;
  const match = /\r?\n([ \t]+)\S/.exec(text);
  if (match) {
    const indent = match[1];
    if (indent.includes("\t")) {
      insertSpaces = false;
      tabSize = 1;
    } else {
      tabSize = Math.min(8, Math.max(1, indent.length));
    }
  }
  return { insertSpaces, tabSize, eol };
}

function applyModify(text, path, value, formatting) {
  const edits = modify(text, path, value, { formattingOptions: formatting });
  return applyEdits(text, edits);
}

export function updateConfigText(text, providers, options = {}) {
  const source = typeof text === "string" ? text : "";
  if (!isRecord(providers)) throw new Error("Нет данных провайдеров для обновления конфигурации.");
  for (const providerId of MANAGED_PROVIDER_IDS) {
    if (!isRecord(providers[providerId])) {
      throw new Error(`Не сформирована конфигурация провайдера ${providerId}.`);
    }
  }

  const config = parseConfigText(source, options.filePath ?? "");
  const formatting = detectFormatting(source);
  let updated = source;

  if (!isRecord(config) || config.providers === undefined) {
    const base = updated.trim() === "" ? `{}${formatting.eol}` : updated;
    updated = applyModify(base, ["providers"], {}, formatting);
  }

  for (const providerId of MANAGED_PROVIDER_IDS) {
    updated = applyModify(updated, ["providers", providerId], providers[providerId], formatting);
  }

  const checkErrors = [];
  const result = parse(updated, checkErrors, { allowTrailingComma: true, disallowComments: false });
  if (checkErrors.length > 0 || !isRecord(result) || !isRecord(result.providers)) {
    throw new Error("Не удалось безопасно обновить конфигурацию OpenCode: результат не прошёл проверку.");
  }
  for (const providerId of MANAGED_PROVIDER_IDS) {
    if (!deepEqual(result.providers[providerId], providers[providerId])) {
      throw new Error(`Не удалось безопасно обновить конфигурацию OpenCode: провайдер ${providerId} записан неверно.`);
    }
  }
  if (!updated.endsWith("\n")) updated += formatting.eol;
  return updated;
}

export async function writeConfigText(filePath, text, options = {}) {
  const dir = dirname(filePath);
  await fs.mkdir(dir, { recursive: true });

  let mode = Number.isInteger(options.newFileMode) ? options.newFileMode : 0o600;
  let existed = false;
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new Error(`Путь конфигурации не является файлом: ${filePath}`);
    mode = stat.mode & 0o777;
    existed = true;
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }

  const tempPath = join(dir, `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let handle = null;
  try {
    handle = await fs.open(tempPath, "wx", mode);
    await handle.writeFile(text, "utf8");
    await handle.sync();
    try {
      await handle.chmod(mode);
    } catch {
    }
    await handle.close();
    handle = null;
    await fs.rename(tempPath, filePath);
    return { path: filePath, mode, existed };
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch {
      }
    }
    try {
      await fs.unlink(tempPath);
    } catch {
    }
    const code = err && typeof err.code === "string" ? err.code : "";
    throw new Error(`Не удалось записать конфигурацию OpenCode (${filePath})${code ? `: ${code}` : ""}.`);
  }
}
