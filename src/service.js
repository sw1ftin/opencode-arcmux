import { homedir } from "node:os";
import { ArcmuxError, createArcmuxClient, isArcmuxAuthError } from "./arcmux.js";
import {
  detectEnvApiKeyTemplate,
  parseConfigText,
  readConfigFile,
  resolveConfigPath,
  updateConfigText,
  writeConfigText,
} from "./config.js";
import {
  DEFAULT_CURRENCY,
  DEFAULT_INTERVAL_SEC,
  isValidIntervalSec,
  maskApiKey,
  MAX_INTERVAL_SEC,
  MIN_INTERVAL_SEC,
} from "./format.js";
import {
  buildManagedProviders,
  ENV_KEY_ALIASES,
  MANAGED_PROVIDER_IDS,
  PROVIDER_IDS,
  PROVIDER_SPECS,
} from "./generator.js";

export const EXPIRED_MESSAGE = "Сессия истекла — выполните /arcmux login";
export const LOGIN_EXPIRED_MESSAGE = "Время на вход истекло. Начните заново: /arcmux login";
export const LOGIN_STALE_MESSAGE = "Запрос на вход устарел. Начните заново: /arcmux login";

const LOGIN_STATUS_MESSAGES = {
  cancelled: "Вход в Arcmux отменён.",
  expired: "Время на вход истекло. Начните заново: /arcmux login.",
  account_suspended: "Аккаунт Arcmux заблокирован.",
  account_deleted: "Аккаунт Arcmux удалён.",
};

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function cookieSignature(cookies) {
  const entries = Object.entries(cookies).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(entries);
}

function syncFailure(message, extra = {}) {
  return {
    ok: false,
    message,
    providers: [],
    totalModels: 0,
    added: 0,
    updated: 0,
    removed: 0,
    skipped: 0,
    keyCreated: false,
    warnings: [],
    ...extra,
  };
}

function isTransientPollError(err) {
  if (!(err instanceof ArcmuxError)) return false;
  if (err.kind === "network") return true;
  if (err.status === 429) return true;
  if (err.kind === "http" && (err.status === undefined || err.status >= 500)) return true;
  return false;
}

function isGoneChallengeError(err) {
  if (!(err instanceof ArcmuxError)) return false;
  if (err.kind === "auth") return true;
  return err.status === 400 || err.status === 404 || err.status === 410;
}

export class ServerState {
  constructor(options = {}) {
    this.storage = options.storage ?? null;
    this.env = options.env ?? process.env;
    this.homeDir = options.homeDir ?? homedir();
    this.explicitConfigPath = options.configPath ?? null;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.logger = options.logger ?? console;
    this.refreshThrottleMs = Number.isFinite(options.refreshThrottleMs)
      ? Math.max(0, options.refreshThrottleMs)
      : 2000;
    this.client =
      options.client ??
      createArcmuxClient({
        fetch: options.fetch,
        baseUrl: options.baseUrl,
        timeoutMs: options.timeoutMs,
        cookies: {},
      });

    this.settings = { refreshIntervalSec: DEFAULT_INTERVAL_SEC, homeVisible: true, discordEnabled: true };
    this.sessionEstablished = false;
    this.loggedIn = false;
    this.accountLabel = null;
    this.available = null;
    this.currency = DEFAULT_CURRENCY;
    this.error = null;
    this.authRequired = false;
    this.state = "logged_out";
    this.lastUpdatedAt = null;
    this.lastBalanceAttemptAt = null;
    this.apiKey = null;
    this.persistedCookiesSig = null;
    this.lastLoggedError = null;
    this.challenges = new Map();
    this._lock = Promise.resolve();
    this._initialized = false;
  }

  async init() {
    if (this._initialized) return this;
    this._initialized = true;
    try {
      await this._withLock(async () => {
        await this._loadFromStorage();
        await this._refreshInternal(true);
      });
    } catch (err) {
      this._logWarn("Не удалось инициализировать состояние Arcmux", err);
    }
    return this;
  }

  status() {
    return {
      ok: this.state === "ok" && !this.error && !this.authRequired,
      state: this.state,
      available: this.available,
      currency: this.currency,
      error: this.error,
      loggedIn: this.loggedIn,
      homeVisible: this.settings.homeVisible,
      discordEnabled: this.settings.discordEnabled,
      refreshIntervalSec: this.settings.refreshIntervalSec,
      lastUpdatedAt: this.lastUpdatedAt,
      keyMasked: maskApiKey(this.apiKey),
      accountLabel: this.accountLabel,
      authRequired: this.authRequired,
    };
  }

  async refresh(input = {}) {
    const force = isRecord(input) && input.force === true;
    return this._withLock(() => this._refreshInternal(force));
  }

  async loginStart() {
    return this._withLock(async () => {
      this._pruneChallenges();
      const result = await this.client.loginStart();
      const expiresAtMs = Date.parse(result.expiresAt);
      this.challenges.set(result.loginId, {
        loginId: result.loginId,
        botUrl: result.botUrl,
        expiresAt: result.expiresAt,
        expiresAtMs,
      });
      return { loginId: result.loginId, botUrl: result.botUrl, expiresAt: result.expiresAt };
    });
  }

  async loginPoll(input = {}) {
    const loginId = typeof input === "string" ? input : isRecord(input) ? input.loginId : "";
    return this._withLock(async () => {
      const id = typeof loginId === "string" ? loginId.trim() : "";
      if (!id) return { status: "error", message: "Не указан идентификатор входа." };

      const challenge = this.challenges.get(id);
      if (!challenge) return { status: "expired", message: LOGIN_STALE_MESSAGE };
      if (Number.isFinite(challenge.expiresAtMs) && this.now() >= challenge.expiresAtMs) {
        this.challenges.delete(id);
        return { status: "expired", message: LOGIN_EXPIRED_MESSAGE };
      }

      let result;
      try {
        result = await this.client.loginPoll(id);
      } catch (err) {
        if (isTransientPollError(err)) return { status: "pending" };
        if (isGoneChallengeError(err)) {
          this.challenges.delete(id);
          return { status: "expired", message: LOGIN_EXPIRED_MESSAGE };
        }
        this.challenges.delete(id);
        return {
          status: "error",
          message: this._describeError(err, "Не удалось проверить статус входа в Arcmux."),
        };
      }

      const status = result.status;
      if (status === "pending") return { status: "pending" };

      if (status === "signed_in") {
        this.challenges.delete(id);
        const cookieNames = Object.keys(this.client.getCookies());
        const hasSessionCookie = cookieNames.some((name) => name === "arcmux_session" || /session/i.test(name));
        if (!hasSessionCookie) {
          return { status: "error", message: "Arcmux подтвердил вход, но не выдал сессионную cookie." };
        }
        this.sessionEstablished = true;
        this.loggedIn = true;
        this.authRequired = false;
        this.error = null;
        if (typeof result.accountLabel === "string" && result.accountLabel.trim()) {
          this.accountLabel = result.accountLabel.trim().slice(0, 80);
        }
        await this._persistSessionIfChanged(true);
        const snapshot = await this._refreshInternal(true);
        return { status: "signed_in", snapshot };
      }

      this.challenges.delete(id);
      if (status === "error") {
        return {
          status,
          message: result.message || "Не удалось войти в Arcmux.",
        };
      }
      const message = LOGIN_STATUS_MESSAGES[status];
      return message ? { status, message } : { status };
    });
  }

  async loginCancel(input = {}) {
    const loginId = typeof input === "string" ? input : isRecord(input) ? input.loginId : "";
    return this._withLock(async () => {
      if (typeof loginId === "string" && loginId.trim()) this.challenges.delete(loginId.trim());
      this._pruneChallenges();
      return { ok: true };
    });
  }

  async logout() {
    return this._withLock(async () => {
      this.challenges.clear();
      this.client.clearCookies();
      this.sessionEstablished = false;
      this.loggedIn = false;
      this.accountLabel = null;
      this.available = null;
      this.currency = DEFAULT_CURRENCY;
      this.error = null;
      this.authRequired = false;
      this.state = "logged_out";
      this.lastUpdatedAt = null;
      this.lastBalanceAttemptAt = null;
      this.persistedCookiesSig = null;
      this.lastLoggedError = null;
      await this._storageRemove("session");
      return { ok: true, snapshot: this.status() };
    });
  }

  getSettings() {
    return { settings: { ...this.settings }, snapshot: this.status() };
  }

  async setSettings(input = {}) {
    if (!isRecord(input)) throw new Error("Ожидается объект настроек.");
    if (input.refreshIntervalSec !== undefined) {
      if (!isValidIntervalSec(input.refreshIntervalSec)) {
        throw new Error(
          `Интервал должен быть целым числом от ${MIN_INTERVAL_SEC} до ${MAX_INTERVAL_SEC} секунд.`,
        );
      }
    }
    if (input.homeVisible !== undefined && typeof input.homeVisible !== "boolean") {
      throw new Error("Параметр homeVisible должен быть логическим.");
    }
    if (input.discordEnabled !== undefined && typeof input.discordEnabled !== "boolean") {
      throw new Error("Параметр discordEnabled должен быть логическим.");
    }
    return this._withLock(async () => {
      if (input.refreshIntervalSec !== undefined) {
        this.settings.refreshIntervalSec = input.refreshIntervalSec;
      }
      if (input.homeVisible !== undefined) this.settings.homeVisible = input.homeVisible;
      if (input.discordEnabled !== undefined) this.settings.discordEnabled = input.discordEnabled;
      await this._storageSet("settings", { ...this.settings });
      return { settings: { ...this.settings }, snapshot: this.status() };
    });
  }

  async syncModels() {
    return this._withLock(() => this._syncModelsInternal());
  }

  async _refreshInternal(force = false) {
    const cookiesPresent = Object.keys(this.client.getCookies()).length > 0;
    if (!this.sessionEstablished || !cookiesPresent) {
      if (this.sessionEstablished && !cookiesPresent) {
        this.sessionEstablished = false;
        this.accountLabel = null;
        this.persistedCookiesSig = null;
        await this._storageRemove("session");
      }
      this._applyLoggedOut();
      return this.status();
    }

    const now = this.now();
    if (!force) {
      if (this.authRequired) return this.status();
      if (
        this.lastBalanceAttemptAt !== null &&
        now - this.lastBalanceAttemptAt < this.refreshThrottleMs
      ) {
        return this.status();
      }
    }
    this.lastBalanceAttemptAt = now;

    try {
      const balance = await this.client.getBalance();
      await this._persistSessionIfChanged();
      this.available = balance.available;
      this.currency = balance.currency || DEFAULT_CURRENCY;
      this.error = null;
      this.authRequired = false;
      this.state = "ok";
      this.loggedIn = this.sessionEstablished && Object.keys(this.client.getCookies()).length > 0;
      this.lastUpdatedAt = this.now();
      this.lastLoggedError = null;
    } catch (err) {
      await this._persistSessionIfChanged();
      this.loggedIn = this.sessionEstablished && Object.keys(this.client.getCookies()).length > 0;
      if (isArcmuxAuthError(err)) {
        this.authRequired = true;
        this.state = "error";
        this.error = EXPIRED_MESSAGE;
      } else {
        this.authRequired = false;
        this.state = "error";
        this.error = this._describeError(err, "Не удалось получить баланс Arcmux.");
      }
      this._logOncePerError(this.error);
    }
    return this.status();
  }

  _applyLoggedOut() {
    this.loggedIn = false;
    this.state = "logged_out";
    this.available = null;
    this.currency = DEFAULT_CURRENCY;
    this.error = null;
    this.authRequired = false;
    this.lastUpdatedAt = null;
    this.lastLoggedError = null;
  }

  _markSessionExpired() {
    this.authRequired = true;
    this.state = "error";
    this.error = EXPIRED_MESSAGE;
    this.loggedIn = this.sessionEstablished && Object.keys(this.client.getCookies()).length > 0;
  }

  async _discoverModels(apiKey) {
    const discovered = {};
    for (const providerId of MANAGED_PROVIDER_IDS) {
      const spec = PROVIDER_SPECS[providerId];
      if (!spec.discoveryPath) continue;
      discovered[providerId] = await this.client.listDiscoveryModels(spec.discoveryPath, apiKey);
    }
    discovered[PROVIDER_IDS.images] = await this.client.listImageModels();
    return discovered;
  }

  async _syncModelsInternal() {
    let configPath;
    try {
      configPath = await resolveConfigPath({
        explicitPath: this.explicitConfigPath ?? undefined,
        env: this.env,
        homeDir: this.homeDir,
      });
    } catch (err) {
      return syncFailure(
        `Не удалось определить путь к конфигурации OpenCode: ${this._describeError(err, "ошибка.")}`,
      );
    }

    let file;
    try {
      file = await readConfigFile(configPath);
    } catch (err) {
      return syncFailure(this._describeError(err, "Не удалось прочитать конфигурацию OpenCode."));
    }

    let config;
    try {
      config = parseConfigText(file.exists ? file.text : "", file.exists ? configPath : "");
    } catch (err) {
      return syncFailure(
        `${this._describeError(err, "Не удалось разобрать конфигурацию OpenCode.")} Конфигурация не изменена.`,
      );
    }

    const existingProviders = isRecord(config) && isRecord(config.providers) ? config.providers : {};
    const warnings = [];
    const detected = detectEnvApiKeyTemplate(config);
    let authMode = "literal";
    let envTemplate = null;
    let envName = null;
    let envTemplateMissing = false;

    if (detected) {
      authMode = "env";
      envTemplate = detected.template;
      envName = detected.name;
      if (!nonEmptyString(this.env[envName]) && ENV_KEY_ALIASES.includes(envName)) {
        const altName = ENV_KEY_ALIASES.find(
          (name) => name !== envName && nonEmptyString(this.env[name]),
        );
        if (altName) {
          warnings.push(
            `Шаблон API-ключа переключён с {env:${envName}} на {env:${altName}}: переменная ${envName} не задана в окружении OpenCode.`,
          );
          envTemplate = `{env:${altName}}`;
          envName = altName;
        }
      }
      if (!nonEmptyString(this.env[envName])) envTemplateMissing = true;
    } else {
      const hasLiteralProvider = MANAGED_PROVIDER_IDS.some((providerId) => {
        const provider = existingProviders[providerId];
        return (
          isRecord(provider) &&
          isRecord(provider.settings) &&
          typeof provider.settings.apiKey === "string" &&
          provider.settings.apiKey.trim() !== ""
        );
      });
      if (!hasLiteralProvider) {
        const envNameCandidate = ENV_KEY_ALIASES.find((name) => nonEmptyString(this.env[name]));
        if (envNameCandidate) {
          authMode = "env";
          envName = envNameCandidate;
          envTemplate = `{env:${envName}}`;
        }
      }
    }

    const candidates = [];
    const seenKeys = new Set();
    const addCandidate = (key) => {
      const normalized = nonEmptyString(key);
      if (normalized && !seenKeys.has(normalized)) {
        seenKeys.add(normalized);
        candidates.push(normalized);
      }
    };
    addCandidate(this.apiKey);
    if (authMode === "env") {
      if (nonEmptyString(this.env[envName])) addCandidate(this.env[envName]);
      for (const name of ENV_KEY_ALIASES) {
        if (name !== envName) addCandidate(this.env[name]);
      }
    }

    const loginHint =
      authMode === "env"
        ? candidates.length > 0
          ? `API-ключ Arcmux не подошёл: проверьте переменную ${envName} в окружении OpenCode или войдите через /arcmux login.`
          : `API-ключ Arcmux не найден: задайте переменную ${envName} в окружении OpenCode или войдите через /arcmux login.`
        : "Войдите через /arcmux login, чтобы синхронизировать модели.";

    let discovered = null;
    let usedKey = null;
    for (const candidate of candidates) {
      try {
        discovered = await this._discoverModels(candidate);
        usedKey = candidate;
        break;
      } catch (err) {
        if (isArcmuxAuthError(err)) continue;
        return syncFailure(
          `Не удалось получить список моделей discovery Arcmux: ${this._describeError(err, "ошибка запроса.")}`,
          { warnings },
        );
      }
    }

    let keyCreated = false;
    if (discovered === null) {
      if (!this.sessionEstablished || Object.keys(this.client.getCookies()).length === 0) {
        return syncFailure(loginHint, { warnings });
      }
      let created;
      try {
        created = await this.client.createApiKey("opencode");
        await this._persistSessionIfChanged();
      } catch (err) {
        await this._persistSessionIfChanged();
        if (isArcmuxAuthError(err)) {
          this._markSessionExpired();
          return syncFailure(EXPIRED_MESSAGE, { warnings });
        }
        return syncFailure(
          `Не удалось создать API-ключ Arcmux: ${this._describeError(err, "ошибка запроса.")}`,
          { warnings },
        );
      }
      keyCreated = true;
      usedKey = created.key;
      this.apiKey = usedKey;
      const stored = await this._storageSet("apiKey", {
        key: usedKey,
        createdAt: this.now(),
        source: "created",
      });
      if (!stored) warnings.push("Не удалось сохранить API-ключ в хранилище плагина.");
      if (authMode === "env") {
        warnings.push(
          `Создан новый API-ключ Arcmux, но конфигурация использует ${envTemplate}: убедитесь, что переменная ${envName} задана в окружении OpenCode.`,
        );
      }
      try {
        discovered = await this._discoverModels(usedKey);
      } catch (err) {
        if (isArcmuxAuthError(err)) this._markSessionExpired();
        return syncFailure(
          `Не удалось проверить созданный API-ключ Arcmux: ${this._describeError(err, "ошибка запроса.")}`,
          { keyCreated: true, warnings },
        );
      }
    }

    if (envTemplateMissing) {
      warnings.push(
        `Конфигурация использует ${envTemplate}, но переменная ${envName} не задана в окружении OpenCode.`,
      );
    }

    let built;
    try {
      built = buildManagedProviders({
        authMode,
        envTemplate,
        apiKey: authMode === "literal" ? usedKey : undefined,
        existing: existingProviders,
        configModel: isRecord(config) && typeof config.model === "string" ? config.model : undefined,
        discovered,
      });
    } catch (err) {
      return syncFailure(
        `Не удалось сформировать конфигурацию native discovery: ${this._describeError(err, "ошибка генерации.")}`,
        { keyCreated, warnings },
      );
    }
    warnings.push(...built.warnings);
    const stats = built.stats;

    const textModelCount = stats.totalModels - (built.modelCounts[PROVIDER_IDS.images] ?? 0);
    if (stats.totalModels === 0 || textModelCount === 0) {
      return syncFailure(
        "Arcmux не вернул ни одной текстовой модели для native discovery. Синхронизация отменена, конфигурация не изменена.",
        { keyCreated, skipped: stats.skipped, warnings },
      );
    }

    let updatedText;
    try {
      updatedText = updateConfigText(file.text, built.providers, { filePath: configPath });
    } catch (err) {
      return syncFailure(this._describeError(err, "Не удалось обновить конфигурацию OpenCode."), {
        keyCreated,
        skipped: stats.skipped,
        warnings,
      });
    }

    try {
      await writeConfigText(configPath, updatedText);
    } catch (err) {
      return syncFailure(this._describeError(err, "Не удалось записать конфигурацию OpenCode."), {
        keyCreated,
        skipped: stats.skipped,
        warnings,
      });
    }

    const providers = MANAGED_PROVIDER_IDS.map((id) => ({
      id,
      modelCount: built.modelCounts[id] ?? 0,
    }));
    const message =
      `Модели ArcMux настроены: в каталоге Arcmux моделей: ${stats.totalModels} ` +
      `(добавлено ${stats.added}, обновлено ${stats.updated}, удалено ${stats.removed}` +
      `${stats.skipped ? `, пропущено ${stats.skipped}` : ""}). ` +
      "OpenCode загрузит модели автоматически.";

    return {
      ok: true,
      message,
      providers,
      totalModels: stats.totalModels,
      added: stats.added,
      updated: stats.updated,
      removed: stats.removed,
      skipped: stats.skipped,
      keyCreated,
      configPath,
      warnings,
    };
  }

  async _loadFromStorage() {
    const storedSettings = await this._storageGet("settings");
    if (isRecord(storedSettings)) {
      if (isValidIntervalSec(storedSettings.refreshIntervalSec)) {
        this.settings.refreshIntervalSec = storedSettings.refreshIntervalSec;
      }
      if (typeof storedSettings.homeVisible === "boolean") {
        this.settings.homeVisible = storedSettings.homeVisible;
      }
      if (typeof storedSettings.discordEnabled === "boolean") {
        this.settings.discordEnabled = storedSettings.discordEnabled;
      }
    }

    const storedSession = await this._storageGet("session");
    if (isRecord(storedSession) && isRecord(storedSession.cookies)) {
      const cookies = {};
      for (const [name, value] of Object.entries(storedSession.cookies)) {
        if (typeof value === "string") cookies[name] = value;
      }
      if (Object.keys(cookies).length > 0) {
        this.client.setCookies(cookies);
        this.sessionEstablished = true;
        this.loggedIn = true;
        this.state = "loading";
        if (typeof storedSession.accountLabel === "string" && storedSession.accountLabel.trim()) {
          this.accountLabel = storedSession.accountLabel.trim().slice(0, 80);
        }
        this.persistedCookiesSig = cookieSignature(this.client.getCookies());
      }
    }

    const storedKey = await this._storageGet("apiKey");
    let key = null;
    if (typeof storedKey === "string") key = storedKey.trim();
    else if (isRecord(storedKey) && typeof storedKey.key === "string") key = storedKey.key.trim();
    if (key) this.apiKey = key;
  }

  async _persistSessionIfChanged(force = false) {
    if (!this.sessionEstablished) return false;
    const cookies = this.client.getCookies();
    const sig = cookieSignature(cookies);
    if (!force && sig === this.persistedCookiesSig) return true;
    if (Object.keys(cookies).length === 0) {
      const removed = await this._storageRemove("session");
      if (removed) this.persistedCookiesSig = sig;
      return removed;
    }
    const ok = await this._storageSet("session", {
      cookies,
      savedAt: this.now(),
      accountLabel: this.accountLabel ?? null,
    });
    if (ok) this.persistedCookiesSig = sig;
    return ok;
  }

  async _storageGet(key) {
    if (!this.storage || typeof this.storage.get !== "function") return undefined;
    try {
      return await this.storage.get(key);
    } catch (err) {
      this._logWarn(`Не удалось прочитать настройки плагина (${key})`, err);
      return undefined;
    }
  }

  async _storageSet(key, value) {
    if (!this.storage || typeof this.storage.set !== "function") return false;
    try {
      await this.storage.set(key, value);
      return true;
    } catch (err) {
      this._logWarn(`Не удалось сохранить данные плагина (${key})`, err);
      return false;
    }
  }

  async _storageRemove(key) {
    if (!this.storage) return false;
    try {
      if (typeof this.storage.remove === "function") {
        await this.storage.remove(key);
        return true;
      }
      if (typeof this.storage.set === "function") {
        await this.storage.set(key, null);
        return true;
      }
      return false;
    } catch (err) {
      this._logWarn(`Не удалось удалить данные плагина (${key})`, err);
      return false;
    }
  }

  _pruneChallenges() {
    const now = this.now();
    for (const [id, challenge] of this.challenges) {
      if (Number.isFinite(challenge.expiresAtMs) && now >= challenge.expiresAtMs) {
        this.challenges.delete(id);
      }
    }
  }

  _withLock(fn) {
    const run = this._lock.then(fn, fn);
    this._lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  _describeError(err, fallback) {
    let message = "";
    if (err instanceof Error && typeof err.message === "string") message = err.message;
    message = message.replace(/\s+/g, " ").trim();
    if (!message) message = fallback;
    return message.length > 400 ? `${message.slice(0, 397)}…` : message;
  }

  _logOncePerError(message) {
    if (!message || message === this.lastLoggedError) return;
    this.lastLoggedError = message;
    this._logWarn(message);
  }

  _logWarn(context, err) {
    let suffix = "";
    if (err !== undefined) suffix = `: ${this._describeError(err, "неизвестная ошибка")}`;
    else if (typeof context === "string" && context) suffix = "";
    try {
      const line = err !== undefined ? `[opencode-arcmux] ${context}${suffix}` : `[opencode-arcmux] ${context}`;
      if (this.logger && typeof this.logger.warn === "function") this.logger.warn(line);
    } catch {
    }
  }
}

export default ServerState;
