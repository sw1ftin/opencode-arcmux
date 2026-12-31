export const DEFAULT_BASE_URL = "https://api.arcmux.net";
export const APP_ORIGIN = "https://app.arcmux.net";
export const REQUEST_TIMEOUT_MS = 15_000;

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export class ArcmuxError extends Error {
  constructor(kind, message, status) {
    super(message);
    this.name = "ArcmuxError";
    this.kind = kind;
    if (status !== undefined) this.status = status;
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeText(value, maxLength = 200) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function upstreamDetail(data) {
  if (!isRecord(data)) return "";
  const candidates = [];
  if (typeof data.message === "string") candidates.push(data.message);
  if (typeof data.error === "string") candidates.push(data.error);
  else if (isRecord(data.error)) {
    if (typeof data.error.message === "string") candidates.push(data.error.message);
    else if (typeof data.error.code === "string") candidates.push(data.error.code);
  }
  if (typeof data.detail === "string") candidates.push(data.detail);
  for (const candidate of candidates) {
    const text = safeText(candidate);
    if (text) return text;
  }
  return "";
}

function combineUpstreamMessages(data) {
  if (!isRecord(data)) return "";
  const message = typeof data.message === "string" ? safeText(data.message) : "";
  const code =
    isRecord(data.error) && typeof data.error.code === "string" ? safeText(data.error.code, 60) : "";
  if (message && code && !message.includes(code)) return `${message} (${code})`;
  if (message) return message;
  if (code) return code;
  return upstreamDetail(data);
}

export function parseSetCookie(header, now = Date.now()) {
  if (typeof header !== "string") return null;
  const parts = header.split(";");
  const pair = parts.shift() ?? "";
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!name || !/^[^\s;=,]+$/.test(name)) return null;

  let maxAgePresent = false;
  let maxAgeExpired = false;
  let expiresAt = null;
  for (const rawAttr of parts) {
    const attr = rawAttr.trim();
    if (!attr) continue;
    const attrEq = attr.indexOf("=");
    const key = (attrEq === -1 ? attr : attr.slice(0, attrEq)).trim().toLowerCase();
    const val = attrEq === -1 ? "" : attr.slice(attrEq + 1).trim();
    if (key === "max-age") {
      const seconds = Number.parseInt(val, 10);
      if (Number.isFinite(seconds)) {
        maxAgePresent = true;
        maxAgeExpired = seconds <= 0;
      }
    } else if (key === "expires") {
      const parsed = Date.parse(val);
      if (Number.isFinite(parsed)) expiresAt = parsed;
    }
  }

  let expired = false;
  if (maxAgePresent) expired = maxAgeExpired;
  else if (expiresAt !== null) expired = expiresAt <= now;

  return { name, value, expired };
}

export function mergeCookies(jar, setCookieHeaders, now = Date.now()) {
  const next = { ...(isRecord(jar) ? jar : {}) };
  for (const header of setCookieHeaders ?? []) {
    const parsed = parseSetCookie(header, now);
    if (!parsed) continue;
    if (parsed.expired) delete next[parsed.name];
    else next[parsed.name] = parsed.value;
  }
  return next;
}

export function serializeCookies(jar) {
  if (!isRecord(jar)) return "";
  const parts = [];
  for (const [name, value] of Object.entries(jar)) {
    if (typeof value !== "string" || !name || !/^[^\s;=,]+$/.test(name)) continue;
    const safeValue = value.replace(/[\r\n;]+/g, "");
    parts.push(`${name}=${safeValue}`);
  }
  return parts.join("; ");
}

function splitCombinedSetCookies(raw) {
  if (!raw) return [];
  const text = String(raw);
  if (!text) return [];
  return text.split(/,\s*(?=[^;,\s]+=)/).map((part) => part.trim()).filter(Boolean);
}

function getSetCookieHeaders(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === "function") {
    const list = headers.getSetCookie();
    if (Array.isArray(list)) return list;
  }
  const raw = typeof headers.get === "function" ? headers.get("set-cookie") : headers["set-cookie"];
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  return splitCombinedSetCookies(raw);
}

export function isTelegramBotUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return host === "t.me" || host === "telegram.me" || host === "telegram.dog";
  } catch {
    return false;
  }
}

function normalizeLoginStatus(raw) {
  if (typeof raw !== "string") return null;
  const status = raw.trim().toLowerCase();
  return status || null;
}

export function createArcmuxClient(options = {}) {
  const baseUrl = String(options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : REQUEST_TIMEOUT_MS;
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  let cookies = { ...(isRecord(options.cookies) ? options.cookies : {}) };
  let loginCounter = 0;

  if (typeof fetchImpl !== "function") {
    throw new TypeError("Arcmux client requires a fetch implementation");
  }

  async function request(method, path, requestOptions = {}) {
    const { body, apiKey, account = false, acceptAnyStatus = false } = requestOptions;
    const headers = { Accept: "application/json", "User-Agent": userAgent };
    if (account) {
      headers.Origin = APP_ORIGIN;
      headers.Referer = `${APP_ORIGIN}/`;
    }
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (account) {
      const cookieHeader = serializeCookies(cookies);
      if (cookieHeader) headers.Cookie = cookieHeader;
    }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const reason = err && typeof err === "object" && typeof err.name === "string" ? err.name : "";
      const suffix = reason === "TimeoutError" || reason === "AbortError" ? " Истекло время ожидания." : "";
      throw new ArcmuxError(
        "network",
        `Не удалось подключиться к Arcmux. Проверьте подключение к интернету.${suffix}`,
      );
    }

    const setCookies = getSetCookieHeaders(response.headers);
    if (setCookies.length > 0) cookies = mergeCookies(cookies, setCookies);

    let text = "";
    try {
      text = typeof response.text === "function" ? await response.text() : "";
    } catch {
      text = "";
    }
    let data;
    let parseFailed = false;
    if (text.trim()) {
      try {
        data = JSON.parse(text);
      } catch {
        parseFailed = true;
      }
    }

    const status = typeof response.status === "number" ? response.status : response.ok ? 200 : 500;
    if (!response.ok && !acceptAnyStatus) {
      const detail = combineUpstreamMessages(data);
      const suffix = detail ? `: ${detail}` : "";
      if (status === 401 || status === 403) {
        throw new ArcmuxError(
          "auth",
          `Авторизация Arcmux не пройдена (HTTP ${status})${suffix}`,
          status,
        );
      }
      throw new ArcmuxError("http", `Сервер Arcmux вернул ошибку (HTTP ${status})${suffix}`, status);
    }
    if (parseFailed) {
      throw new ArcmuxError("parse", "Некорректный ответ Arcmux: не удалось разобрать JSON.", status);
    }
    return { status, data };
  }

  async function loginStart() {
    const { data } = await request("POST", "/auth/telegram-bot/requests", { body: {}, account: true });
    if (!isRecord(data)) throw new ArcmuxError("parse", "Arcmux не вернул данные для входа.");
    const botUrl = typeof data.bot_url === "string" ? data.bot_url.trim() : "";
    const expiresAt = typeof data.expires_at === "string" ? data.expires_at.trim() : "";
    if (!botUrl || !expiresAt || !Number.isFinite(Date.parse(expiresAt))) {
      throw new ArcmuxError("parse", "Arcmux вернул неполные данные для входа.");
    }
    if (!isTelegramBotUrl(botUrl)) {
      throw new ArcmuxError("parse", "Arcmux вернул ссылку на вход, которая не ведёт в Telegram.");
    }
    loginCounter += 1;
    const loginId =
      typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID()
        : `login-${Date.now()}-${loginCounter}`;
    return { loginId, botUrl, expiresAt };
  }

  async function loginPoll(loginId) {
    if (typeof loginId !== "string" || !loginId.trim()) {
      throw new ArcmuxError("parse", "Не указан идентификатор входа.");
    }
    const { data } = await request("POST", "/auth/telegram-bot/requests/poll", {
      body: {},
      account: true,
    });
    if (!isRecord(data)) throw new ArcmuxError("parse", "Arcmux вернул некорректный статус входа.");
    const status = normalizeLoginStatus(data.status);
    const allowed = new Set([
      "pending",
      "signed_in",
      "cancelled",
      "expired",
      "account_suspended",
      "account_deleted",
      "error",
    ]);
    if (!status || !allowed.has(status)) {
      throw new ArcmuxError("parse", "Arcmux вернул неизвестный статус входа.");
    }
    const result = { status };
    const message = safeText(data.message ?? (typeof data.error === "string" ? data.error : ""));
    if (message) result.message = message;
    return result;
  }

  async function getBalance() {
    const { data } = await request("GET", "/account/balance", { account: true });
    if (!isRecord(data)) throw new ArcmuxError("parse", "Arcmux вернул некорректный баланс.");
    const raw = data.available;
    const available =
      typeof raw === "string" ? raw.trim() : typeof raw === "number" && Number.isFinite(raw) ? String(raw) : "";
    if (!available || !Number.isFinite(Number(available))) {
      throw new ArcmuxError("parse", "Arcmux вернул некорректный баланс.");
    }
    const currency =
      typeof data.currency === "string" && data.currency.trim()
        ? data.currency.trim().toUpperCase()
        : "USD";
    return { available, currency };
  }

  async function listDiscoveryModels(path, apiKey) {
    if (typeof apiKey !== "string" || !apiKey.trim()) {
      throw new ArcmuxError("auth", "Не задан API-ключ Arcmux.", 401);
    }
    const requestPath = typeof path === "string" ? path.trim() : "";
    if (!requestPath.startsWith("/") || requestPath.startsWith("//")) {
      throw new ArcmuxError("parse", "Некорректный путь списка моделей discovery.");
    }
    const { data } = await request("GET", requestPath, { apiKey: apiKey.trim() });
    const list = Array.isArray(data) ? data : isRecord(data) && Array.isArray(data.data) ? data.data : null;
    if (!list) throw new ArcmuxError("parse", "Arcmux вернул некорректный список моделей discovery.");
    return list;
  }

  async function listImageModels() {
    const { data } = await request("GET", "/models/images");
    const list = Array.isArray(data)
      ? data
      : isRecord(data) && Array.isArray(data.models)
        ? data.models
        : isRecord(data) && Array.isArray(data.data)
          ? data.data
          : null;
    if (!list) throw new ArcmuxError("parse", "Arcmux вернул некорректный список image-моделей.");
    return list;
  }

  async function createApiKey(name = "opencode") {
    const { data } = await request("POST", "/account/keys", {
      body: { name: typeof name === "string" && name.trim() ? name.trim() : "opencode" },
      account: true,
    });
    let key = "";
    if (isRecord(data)) {
      if (typeof data.key === "string") key = data.key.trim();
      else if (isRecord(data.data) && typeof data.data.key === "string") key = data.data.key.trim();
    }
    if (!key) throw new ArcmuxError("parse", "Arcmux не вернул API-ключ.");
    return { key };
  }

  return {
    getCookies: () => ({ ...cookies }),
    setCookies(next) {
      cookies = {};
      if (isRecord(next)) {
        for (const [name, value] of Object.entries(next)) {
          if (typeof value === "string") cookies[name] = value;
        }
      }
    },
    clearCookies() {
      cookies = {};
    },
    loginStart,
    loginPoll,
    getBalance,
    listDiscoveryModels,
    listImageModels,
    createApiKey,
  };
}

export function isArcmuxAuthError(err) {
  return err instanceof ArcmuxError && err.kind === "auth";
}
