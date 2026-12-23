import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";

import {
  EXPIRED_MESSAGE,
  LOGIN_EXPIRED_MESSAGE,
  LOGIN_STALE_MESSAGE,
  ServerState,
} from "../src/service.js";

const quietLogger = { warn() {} };

function createStorage(initial = {}) {
  const map = new Map(Object.entries(structuredClone(initial)));
  return {
    map,
    async get(key) {
      return map.has(key) ? structuredClone(map.get(key)) : undefined;
    },
    async set(key, value) {
      if (value === null || value === undefined) {
        map.delete(key);
        return;
      }
      map.set(key, structuredClone(value));
    },
    async remove(key) {
      map.delete(key);
    },
  };
}

function jsonResponse(data, options = {}) {
  const headers = new Headers({ "content-type": "application/json" });
  for (const cookie of options.cookies ?? []) headers.append("set-cookie", cookie);
  return new Response(data === undefined ? "" : JSON.stringify(data), {
    status: options.status ?? 200,
    headers,
  });
}

function makeFetch(handler) {
  const calls = [];
  async function fetchFn(url, init = {}) {
    const headers = init.headers ?? {};
    const call = {
      url: String(url),
      method: (init.method ?? "GET").toUpperCase(),
      path: new URL(String(url)).pathname,
      headers,
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const response = await handler(call);
    if (response === undefined) {
      throw new Error(`unexpected request in test: ${call.method} ${call.path}`);
    }
    return response;
  }
  fetchFn.calls = calls;
  return fetchFn;
}

function header(call, name) {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(call.headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function createState(options = {}) {
  return new ServerState({
    storage: options.storage ?? createStorage(),
    fetch: options.fetch,
    env: options.env ?? {},
    homeDir: options.homeDir,
    configPath: options.configPath,
    now: options.now,
    logger: quietLogger,
    refreshThrottleMs: options.refreshThrottleMs,
  });
}

const VALID_CONFIG = `{
  // keep this comment
  "model": "arcmux-chat/old-chat-model",
  "providers": {
    "other": {
      "name": "Other",
      "models": {
        "keep-model": { "name": "Keep Model" }
      }
    },
    "arcmux-chat": {
      "name": "ARCMUX (Chat Completions)",
      "package": "@opencode/ai/providers/openai-compatible",
      "models": {
        "old-chat-model": { "name": "Old Chat Model" }
      }
    }
  }
}
`;

const ACCOUNT_MODELS = [
  {
    id: "chat-a",
    name: "Chat A",
    context_window: 128000,
    max_output_tokens: 131072,
    apis: ["chat_completions"],
    input: 0.5,
    output: 1.5,
  },
  {
    id: "claude-a",
    name: "Claude A",
    context_window: 200000,
    apis: ["messages"],
    input: 3,
    output: 15,
  },
  {
    id: "resp-a",
    name: "Responses A",
    context_window: 128000,
    max_output_tokens: 128000,
    apis: ["responses"],
    input: 1,
    output: 2,
  },
  {
    id: "disabled-model",
    name: "Disabled",
    disabled: true,
    apis: ["responses"],
    input: 1,
    output: 2,
  },
];

const ALLOWED_MODELS = {
  data: [{ id: "chat-a" }, { id: "claude-a" }, { id: "resp-a" }, { id: "disabled-model" }],
};

function makeConfigDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "arcmux-service-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("ServerState loads defaults, tolerates old stored settings, and reports logged out", async () => {
  const storage = createStorage({
    settings: { refreshIntervalSec: 120, homeVisible: false },
  });
  const fetch = makeFetch(() => {
    throw new Error("no network expected without a session");
  });
  const state = createState({ storage, fetch });
  await state.init();

  const snapshot = state.status();
  assert.equal(snapshot.ok, false);
  assert.equal(snapshot.state, "logged_out");
  assert.equal(snapshot.loggedIn, false);
  assert.equal(snapshot.available, null);
  assert.equal(snapshot.currency, "USD");
  assert.equal(snapshot.error, null);
  assert.equal(snapshot.homeVisible, false);
  assert.equal(snapshot.discordEnabled, true);
  assert.equal(snapshot.refreshIntervalSec, 120);
  assert.equal(snapshot.lastUpdatedAt, null);
  assert.equal(snapshot.keyMasked, null);
  assert.equal(snapshot.accountLabel, null);
  assert.equal(snapshot.authRequired, false);
  assert.equal(fetch.calls.length, 0);

  assert.deepEqual(state.getSettings(), {
    settings: { refreshIntervalSec: 120, homeVisible: false, discordEnabled: true },
    snapshot,
  });
});

test("ServerState ignores out-of-range stored settings", async () => {
  const storage = createStorage({
    settings: { refreshIntervalSec: 5, homeVisible: "yes", discordEnabled: "no" },
  });
  const state = createState({ storage });
  await state.init();
  assert.equal(state.status().refreshIntervalSec, 60);
  assert.equal(state.status().homeVisible, true);
  assert.equal(state.status().discordEnabled, true);
});

test("setSettings validates input and persists settings including discordEnabled", async () => {
  const storage = createStorage();
  const state = createState({ storage });
  await state.init();

  const updated = await state.setSettings({
    refreshIntervalSec: 300,
    homeVisible: false,
    discordEnabled: false,
  });
  assert.deepEqual(updated.settings, {
    refreshIntervalSec: 300,
    homeVisible: false,
    discordEnabled: false,
  });
  assert.equal(updated.snapshot.refreshIntervalSec, 300);
  assert.equal(updated.snapshot.homeVisible, false);
  assert.equal(updated.snapshot.discordEnabled, false);
  assert.deepEqual(storage.map.get("settings"), {
    refreshIntervalSec: 300,
    homeVisible: false,
    discordEnabled: false,
  });

  for (const badInterval of [9, 3601, 1.5, "60", null]) {
    await assert.rejects(
      () => state.setSettings({ refreshIntervalSec: badInterval }),
      /Интервал должен быть целым числом от 10 до 3600 секунд\./,
    );
  }
  await assert.rejects(
    () => state.setSettings({ homeVisible: "on" }),
    /Параметр homeVisible должен быть логическим\./,
  );
  await assert.rejects(
    () => state.setSettings({ discordEnabled: "on" }),
    /Параметр discordEnabled должен быть логическим\./,
  );
  await assert.rejects(() => state.setSettings(null), /Ожидается объект настроек\./);

  assert.deepEqual(storage.map.get("settings"), {
    refreshIntervalSec: 300,
    homeVisible: false,
    discordEnabled: false,
  });

  const onlyDiscord = await state.setSettings({ discordEnabled: true });
  assert.deepEqual(onlyDiscord.settings, {
    refreshIntervalSec: 300,
    homeVisible: false,
    discordEnabled: true,
  });

  const restored = createState({ storage });
  await restored.init();
  assert.deepEqual(restored.getSettings().settings, {
    refreshIntervalSec: 300,
    homeVisible: false,
    discordEnabled: true,
  });
});

test("Telegram login flow stores session cookies, polls, and refreshes balance", async () => {
  const now = 1_700_000_000_000;
  const storage = createStorage();
  let pollCalls = 0;
  const fetch = makeFetch((call) => {
    if (call.method === "POST" && call.path === "/auth/telegram-bot/requests") {
      assert.ok(header(call, "origin"));
      assert.equal(header(call, "origin"), "https://app.arcmux.net");
      assert.equal(header(call, "referer"), "https://app.arcmux.net/");
      assert.equal(header(call, "content-type"), "application/json");
      assert.deepEqual(call.body, {});
      return jsonResponse(
        {
          bot_url: "https://t.me/arcmux_bot?start=token1",
          expires_at: new Date(now + 60_000).toISOString(),
        },
        { cookies: ["__Host-arcmux_tgbot=challenge1; Path=/; Secure; HttpOnly"] },
      );
    }
    if (call.method === "POST" && call.path === "/auth/telegram-bot/requests/poll") {
      pollCalls += 1;
      assert.match(header(call, "cookie") ?? "", /__Host-arcmux_tgbot=challenge1/);
      assert.deepEqual(call.body, {});
      if (pollCalls === 1) return jsonResponse({ status: "pending" });
      return jsonResponse(
        { status: "signed_in" },
        {
          cookies: [
            "__Host-arcmux_tgbot=; Max-Age=0; Path=/; Secure; HttpOnly",
            "__Host-arcmux_session=session2; Path=/; Secure; HttpOnly",
            "prefs=v1; Path=/",
          ],
        },
      );
    }
    if (call.method === "GET" && call.path === "/account/balance") {
      assert.match(header(call, "cookie") ?? "", /__Host-arcmux_session=session2/);
      assert.equal(header(call, "origin"), "https://app.arcmux.net");
      assert.equal(header(call, "referer"), "https://app.arcmux.net/");
      return jsonResponse({ available: "12.34000", currency: "usd" });
    }
    return undefined;
  });

  const state = createState({ storage, fetch, now: () => now });
  await state.init();
  assert.equal(fetch.calls.length, 0);

  const challenge = await state.loginStart();
  assert.match(challenge.loginId, /^[0-9a-f-]{36}$/);
  assert.equal(challenge.botUrl, "https://t.me/arcmux_bot?start=token1");
  assert.equal(challenge.expiresAt, new Date(now + 60_000).toISOString());

  assert.deepEqual(await state.loginPoll({ loginId: challenge.loginId }), { status: "pending" });
  const signedIn = await state.loginPoll({ loginId: challenge.loginId });
  assert.equal(signedIn.status, "signed_in");
  assert.equal(signedIn.snapshot.state, "ok");
  assert.equal(signedIn.snapshot.ok, true);
  assert.equal(signedIn.snapshot.available, "12.34000");
  assert.equal(signedIn.snapshot.currency, "USD");
  assert.equal(signedIn.snapshot.loggedIn, true);
  assert.equal(signedIn.snapshot.lastUpdatedAt, now);
  assert.equal(signedIn.snapshot.authRequired, false);

  const storedSession = storage.map.get("session");
  assert.deepEqual(storedSession.cookies, { "__Host-arcmux_session": "session2", prefs: "v1" });
  assert.equal(storedSession.savedAt, now);

  assert.deepEqual(await state.loginPoll({ loginId: challenge.loginId }), {
    status: "expired",
    message: LOGIN_STALE_MESSAGE,
  });

  // A new ServerState restores the stored session and loads the balance on init.
  const restarted = createState({ storage, fetch, now: () => now + 1000 });
  await restarted.init();
  const restored = restarted.status();
  assert.equal(restored.state, "ok");
  assert.equal(restored.available, "12.34000");
  assert.equal(restored.loggedIn, true);
});

test("loginPoll swallows transient errors, handles terminal statuses, and local expiry", async () => {
  const now = 2_000_000_000_000;
  const storage = createStorage();
  let nextLogin = 0;
  let queue = [];
  const fetch = makeFetch((call) => {
    if (call.path === "/auth/telegram-bot/requests") {
      nextLogin += 1;
      return jsonResponse(
        {
          bot_url: `https://t.me/bot?start=${nextLogin}`,
          expires_at: new Date(now + 60_000).toISOString(),
        },
        { cookies: [`tgbot=ch${nextLogin}; Path=/`] },
      );
    }
    if (call.path === "/auth/telegram-bot/requests/poll") {
      const item = queue.shift();
      if (item instanceof Error) throw item;
      if (typeof item === "function") return item();
      return jsonResponse({ status: item, ...(item === "error" ? { message: "upstream failure" } : {}) });
    }
    if (call.path === "/account/balance") {
      return jsonResponse({ available: "1.00" });
    }
    return undefined;
  });
  const state = createState({ storage, fetch, now: () => now });
  await state.init();

  // Transient network and 5xx failures do not stop polling.
  let challenge = await state.loginStart();
  queue = [
    new TypeError("fetch failed"),
    () => jsonResponse({ error: "bad gateway" }, { status: 502 }),
    "pending",
    "cancelled",
  ];
  assert.deepEqual(await state.loginPoll({ loginId: challenge.loginId }), { status: "pending" });
  assert.deepEqual(await state.loginPoll({ loginId: challenge.loginId }), { status: "pending" });
  assert.deepEqual(await state.loginPoll({ loginId: challenge.loginId }), { status: "pending" });
  assert.deepEqual(await state.loginPoll({ loginId: challenge.loginId }), {
    status: "cancelled",
    message: "Вход в Arcmux отменён.",
  });
  assert.deepEqual(await state.loginPoll({ loginId: challenge.loginId }), {
    status: "expired",
    message: LOGIN_STALE_MESSAGE,
  });

  // Terminal account statuses have clear Russian messages.
  const terminalCases = [
    ["expired", "Время на вход истекло. Начните заново: /arcmux login."],
    ["account_suspended", "Аккаунт Arcmux заблокирован."],
    ["account_deleted", "Аккаунт Arcmux удалён."],
    ["error", "upstream failure"],
  ];
  for (const [status, message] of terminalCases) {
    const challenge = await state.loginStart();
    queue = [status];
    assert.deepEqual(await state.loginPoll({ loginId: challenge.loginId }), { status, message });
  }

  // Auth failure on poll means the challenge is gone/expired.
  challenge = await state.loginStart();
  queue = [() => jsonResponse({ error: "gone" }, { status: 401 })];
  assert.deepEqual(await state.loginPoll({ loginId: challenge.loginId }), {
    status: "expired",
    message: LOGIN_EXPIRED_MESSAGE,
  });
  assert.deepEqual(await state.loginPoll({ loginId: challenge.loginId }), {
    status: "expired",
    message: LOGIN_STALE_MESSAGE,
  });

  // 400 is also treated as gone.
  challenge = await state.loginStart();
  queue = [() => jsonResponse({ error: "bad" }, { status: 400 })];
  assert.deepEqual(await state.loginPoll({ loginId: challenge.loginId }), {
    status: "expired",
    message: LOGIN_EXPIRED_MESSAGE,
  });

  // Locally expired challenge does not hit the network.
  challenge = await state.loginStart();
  const callsBefore = fetch.calls.length;
  state.now = () => now + 61_000;
  assert.deepEqual(await state.loginPoll({ loginId: challenge.loginId }), {
    status: "expired",
    message: LOGIN_EXPIRED_MESSAGE,
  });
  assert.equal(fetch.calls.length, callsBefore);

  // Unknown id and cancel.
  assert.deepEqual(await state.loginPoll({ loginId: "unknown" }), {
    status: "expired",
    message: LOGIN_STALE_MESSAGE,
  });
  state.now = () => now;
  challenge = await state.loginStart();
  assert.deepEqual(await state.loginCancel({ loginId: challenge.loginId }), { ok: true });
  assert.deepEqual(await state.loginPoll({ loginId: challenge.loginId }), {
    status: "expired",
    message: LOGIN_STALE_MESSAGE,
  });
  assert.deepEqual(await state.loginPoll({}), {
    status: "error",
    message: "Не указан идентификатор входа.",
  });
});

test("loginStart surfaces sanitized errors without leaking request details", async () => {
  const fetch = makeFetch((call) => {
    if (call.path === "/auth/telegram-bot/requests") {
      return jsonResponse({ error: { message: "temporarily unavailable" } }, { status: 503 });
    }
    return undefined;
  });
  const state = createState({ fetch });
  await state.init();
  await assert.rejects(
    () => state.loginStart(),
    (err) => {
      assert.match(err.message, /Сервер Arcmux вернул ошибку \(HTTP 503\): temporarily unavailable/);
      assert.doesNotMatch(err.message, /cookie|token|secret/i);
      return true;
    },
  );
});

test("refresh throttles, forces refresh, keeps stale balance on errors, and marks expired sessions", async () => {
  let now = 3_000_000_000_000;
  let balanceMode = "ok";
  let balanceCalls = 0;
  const fetch = makeFetch((call) => {
    if (call.path === "/account/balance") {
      balanceCalls += 1;
      if (balanceMode === "ok") return jsonResponse({ available: "12.34000" });
      if (balanceMode === "ok2") return jsonResponse({ available: 7.5 });
      if (balanceMode === "401") return jsonResponse({ error: "unauthorized" }, { status: 401 });
      if (balanceMode === "500") return jsonResponse({ error: "boom" }, { status: 500 });
      if (balanceMode === "network") throw new TypeError("fetch failed");
      if (balanceMode === "429") return jsonResponse({ error: "slow down" }, { status: 429 });
    }
    return undefined;
  });
  const storage = createStorage({ session: { cookies: { sid: "abc" }, savedAt: 1 } });
  const state = createState({
    storage,
    fetch,
    now: () => now,
    refreshThrottleMs: 2000,
  });
  await state.init();
  assert.equal(balanceCalls, 1);
  assert.equal(state.status().state, "ok");
  assert.equal(state.status().available, "12.34000");
  assert.equal(state.status().lastUpdatedAt, now);

  // Within throttle window a non-forced refresh returns the cached snapshot.
  now += 1000;
  let snapshot = await state.refresh({});
  assert.equal(snapshot.available, "12.34000");
  assert.equal(balanceCalls, 1);

  // Force bypasses the throttle.
  balanceMode = "ok2";
  snapshot = await state.refresh({ force: true });
  assert.equal(balanceCalls, 2);
  assert.equal(snapshot.available, "7.5");
  assert.equal(snapshot.lastUpdatedAt, now);

  // After the throttle window a normal refresh hits the network and keeps stale balance on 500.
  now += 2500;
  balanceMode = "500";
  snapshot = await state.refresh({});
  assert.equal(balanceCalls, 3);
  assert.equal(snapshot.ok, false);
  assert.equal(snapshot.state, "error");
  assert.equal(snapshot.authRequired, false);
  assert.equal(snapshot.available, "7.5");
  assert.match(snapshot.error, /Сервер Arcmux вернул ошибку \(HTTP 500\)/);

  // 429 is not an auth error.
  now += 2500;
  balanceMode = "429";
  snapshot = await state.refresh({});
  assert.equal(snapshot.authRequired, false);
  assert.match(snapshot.error, /HTTP 429/);

  // Network failure is not an auth error either.
  now += 2500;
  balanceMode = "network";
  snapshot = await state.refresh({});
  assert.equal(snapshot.authRequired, false);
  assert.match(snapshot.error, /Не удалось подключиться к Arcmux/);

  // Recovery clears the error.
  now += 2500;
  balanceMode = "ok";
  snapshot = await state.refresh({});
  assert.equal(snapshot.state, "ok");
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.error, null);
  assert.equal(snapshot.available, "12.34000");

  // 401 marks the session as expired and non-forced refresh does not hammer the server.
  now += 2500;
  balanceMode = "401";
  snapshot = await state.refresh({});
  assert.equal(snapshot.state, "error");
  assert.equal(snapshot.authRequired, true);
  assert.equal(snapshot.loggedIn, true);
  assert.equal(snapshot.error, EXPIRED_MESSAGE);
  const callsAtExpiry = balanceCalls;

  now += 100_000;
  snapshot = await state.refresh({});
  assert.equal(balanceCalls, callsAtExpiry);
  assert.equal(snapshot.authRequired, true);
  assert.equal(snapshot.error, EXPIRED_MESSAGE);

  // Force still retries after re-login or server recovery.
  balanceMode = "ok";
  snapshot = await state.refresh({ force: true });
  assert.equal(balanceCalls, callsAtExpiry + 1);
  assert.equal(snapshot.state, "ok");
  assert.equal(snapshot.authRequired, false);
});

test("syncModels without a session fails clearly and leaves the config untouched", async () => {
  const dir = makeConfigDir(test);
  const configPath = join(dir, "opencode.jsonc");
  writeFileSync(configPath, VALID_CONFIG, { mode: 0o600 });
  const fetch = makeFetch(() => {
    throw new Error("no network expected without a session");
  });
  const state = createState({ fetch, configPath });
  await state.init();

  const result = await state.syncModels();
  assert.equal(result.ok, false);
  assert.match(result.message, /Войдите через \/arcmux login/);
  assert.equal(result.totalModels, 0);
  assert.equal(readFileSync(configPath, "utf8"), VALID_CONFIG);
  assert.equal(fetch.calls.length, 0);
});

test("syncModels end-to-end creates an API key, writes literal auth, preserves comments and unrelated providers", async (t) => {
  const dir = makeConfigDir(t);
  const configPath = join(dir, "opencode.jsonc");
  writeFileSync(configPath, VALID_CONFIG, { mode: 0o600 });
  const storage = createStorage({
    session: { cookies: { sid: "session-cookie" }, savedAt: 1 },
  });

  const fetch = makeFetch((call) => {
    if (call.path === "/account/balance") return jsonResponse({ available: "5.00" });
    if (call.path === "/account/models") {
      assert.match(header(call, "cookie") ?? "", /sid=session-cookie/);
      return jsonResponse(ACCOUNT_MODELS);
    }
    if (call.path === "/account/keys" && call.method === "POST") {
      assert.match(header(call, "cookie") ?? "", /sid=session-cookie/);
      assert.deepEqual(call.body, { name: "opencode" });
      return jsonResponse({ key: "sk-created-key-123456", name: "opencode" });
    }
    if (call.path === "/v1/models" && call.method === "GET") {
      assert.equal(header(call, "authorization"), "Bearer sk-created-key-123456");
      return jsonResponse(ALLOWED_MODELS);
    }
    return undefined;
  });

  const state = createState({ storage, fetch, configPath });
  await state.init();

  const result = await state.syncModels();
  assert.equal(result.ok, true, result.message);
  assert.equal(result.keyCreated, true);
  assert.equal(result.configPath, configPath);
  assert.equal(result.totalModels, 3);
  assert.equal(result.added, 3);
  assert.equal(result.updated, 0);
  assert.equal(result.removed, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.providers, [
    { id: "arcmux", modelCount: 1 },
    { id: "arcmux-chat", modelCount: 1 },
    { id: "arcmux-anthropic", modelCount: 1 },
  ]);
  assert.ok(result.warnings.some((w) => w.includes("old-chat-model")));
  assert.match(result.message, /Модели синхронизированы: всего 3, добавлено 3, обновлено 0, удалено 1, пропущено 1\./);

  // Key goes to storage and is masked in status/result outputs.
  assert.equal(storage.map.get("apiKey").key, "sk-created-key-123456");
  assert.equal(storage.map.get("apiKey").source, "created");
  const masked = state.status().keyMasked;
  assert.ok(masked && masked.includes("…"));
  assert.ok(!masked.includes("sk-created-key-123456"));
  assert.ok(!JSON.stringify(result).includes("sk-created-key-123456"));
  assert.ok(!JSON.stringify(state.status()).includes("sk-created-key-123456"));
  assert.ok(!JSON.stringify(storage.map.get("session")).includes("sk-created-key-123456"));

  // Config keeps comments, unrelated providers, and other top-level fields.
  const text = readFileSync(configPath, "utf8");
  assert.match(text, /\/\/ keep this comment/);
  assert.match(text, /"Keep Model"/);
  const parsed = parseJsonc(text);
  assert.equal(parsed.model, "arcmux-chat/old-chat-model");
  assert.deepEqual(parsed.providers.other, parseJsonc(VALID_CONFIG).providers.other);
  assert.deepEqual(Object.keys(parsed.providers["arcmux-chat"].models), ["chat-a"]);
  assert.deepEqual(Object.keys(parsed.providers.arcmux.models), ["resp-a"]);
  assert.deepEqual(Object.keys(parsed.providers["arcmux-anthropic"].models), ["claude-a"]);
  assert.equal(parsed.providers.arcmux.settings.apiKey, "sk-created-key-123456");
  assert.equal(parsed.providers["arcmux-chat"].settings.apiKey, "sk-created-key-123456");
  assert.equal(parsed.providers["arcmux-anthropic"].settings.apiKey, "sk-created-key-123456");
  assert.equal(parsed.providers["arcmux-anthropic"].headers.Authorization, "Bearer sk-created-key-123456");
  assert.equal(parsed.providers.arcmux.env, undefined);
  assert.equal(parsed.providers.arcmux.settings.baseURL, "https://api.arcmux.net/v1");
});

test("syncModels keeps env auth template when ARCMUX_API_KEY is set and does not create a key", async (t) => {
  const dir = makeConfigDir(t);
  const configPath = join(dir, "opencode.jsonc");
  const envConfig = `{
  "providers": {
    "arcmux": {
      "name": "ARCMUX",
      "package": "@opencode/ai/providers/openai/responses",
      "env": ["ARCMUX_API_KEY"],
      "settings": {
        "baseURL": "https://api.arcmux.net/v1",
        "apiKey": "{env:ARCMUX_API_KEY}"
      },
      "models": {}
    }
  }
}
`;
  writeFileSync(configPath, envConfig);
  const storage = createStorage({
    session: { cookies: { sid: "session-cookie" }, savedAt: 1 },
  });
  const fetch = makeFetch((call) => {
    if (call.path === "/account/balance") return jsonResponse({ available: "5.00" });
    if (call.path === "/account/models") return jsonResponse(ACCOUNT_MODELS);
    if (call.path === "/v1/models") {
      assert.equal(header(call, "authorization"), "Bearer sk-env-key-999");
      assert.equal(header(call, "cookie"), undefined);
      return jsonResponse(ALLOWED_MODELS);
    }
    if (call.path === "/account/keys") throw new Error("should not create a key");
    return undefined;
  });
  const state = createState({
    storage,
    fetch,
    configPath,
    env: { ARCMUX_API_KEY: "sk-env-key-999" },
  });
  await state.init();

  const result = await state.syncModels();
  assert.equal(result.ok, true, result.message);
  assert.equal(result.keyCreated, false);
  assert.equal(result.totalModels, 3);
  assert.equal(result.removed, 0);
  assert.deepEqual(result.warnings, []);
  assert.equal(storage.map.get("apiKey"), undefined);

  const text = readFileSync(configPath, "utf8");
  const parsed = parseJsonc(text);
  assert.equal(parsed.providers.arcmux.settings.apiKey, "{env:ARCMUX_API_KEY}");
  assert.deepEqual(parsed.providers.arcmux.env, ["ARCMUX_API_KEY"]);
  assert.equal(parsed.providers["arcmux-chat"].settings.apiKey, "{env:ARCMUX_API_KEY}");
  assert.equal(
    parsed.providers["arcmux-anthropic"].headers.Authorization,
    "Bearer {env:ARCMUX_API_KEY}",
  );
  assert.ok(!text.includes("sk-env-key-999"));
});

test("syncModels falls back from rejected saved/env keys to a newly created key with a warning", async (t) => {
  const dir = makeConfigDir(t);
  const configPath = join(dir, "opencode.jsonc");
  writeFileSync(
    configPath,
    `{
  "providers": {
    "arcmux": {
      "package": "@opencode/ai/providers/openai/responses",
      "env": ["ARCMUX_API_KEY"],
      "settings": { "baseURL": "https://api.arcmux.net/v1", "apiKey": "{env:ARCMUX_API_KEY}" },
      "models": {}
    }
  }
}
`,
  );
  const storage = createStorage({
    session: { cookies: { sid: "session-cookie" }, savedAt: 1 },
    apiKey: { key: "sk-old-saved-key", createdAt: 1, source: "created" },
  });
  const createdKeys = [];
  const fetch = makeFetch((call) => {
    if (call.path === "/account/balance") return jsonResponse({ available: "5.00" });
    if (call.path === "/account/models") return jsonResponse(ACCOUNT_MODELS);
    if (call.path === "/v1/models") {
      const auth = header(call, "authorization");
      if (auth === "Bearer sk-old-saved-key" || auth === "Bearer sk-env-key") {
        return jsonResponse({ error: "invalid api key" }, { status: 401 });
      }
      if (auth === "Bearer sk-new-fallback-key") return jsonResponse(ALLOWED_MODELS);
      return jsonResponse({ error: "bad key" }, { status: 401 });
    }
    if (call.path === "/account/keys" && call.method === "POST") {
      createdKeys.push(call.body);
      return jsonResponse({ key: "sk-new-fallback-key" });
    }
    return undefined;
  });
  const state = createState({
    storage,
    fetch,
    configPath,
    env: { ARCMUX_API_KEY: "sk-env-key" },
  });
  await state.init();

  const result = await state.syncModels();
  assert.equal(result.ok, true, result.message);
  assert.equal(result.keyCreated, true);
  assert.deepEqual(createdKeys, [{ name: "opencode" }]);
  assert.deepEqual(
    fetch.calls.filter((c) => c.path === "/v1/models").map((c) => header(c, "authorization")),
    ["Bearer sk-old-saved-key", "Bearer sk-env-key", "Bearer sk-new-fallback-key"],
  );
  assert.equal(storage.map.get("apiKey").key, "sk-new-fallback-key");
  assert.ok(
    result.warnings.some((w) =>
      w.includes("конфигурация использует {env:ARCMUX_API_KEY}: убедитесь, что переменная ARCMUX_API_KEY"),
    ),
  );
  const text = readFileSync(configPath, "utf8");
  assert.ok(!text.includes("sk-new-fallback-key"));
  const parsed = parseJsonc(text);
  assert.equal(parsed.providers["arcmux-chat"].settings.apiKey, "{env:ARCMUX_API_KEY}");
});

test("syncModels rejects empty account model lists and API key creation failures without touching config", async (t) => {
  const dir = makeConfigDir(t);
  const configPath = join(dir, "opencode.jsonc");
  writeFileSync(configPath, VALID_CONFIG);
  const storage = createStorage({
    session: { cookies: { sid: "session-cookie" }, savedAt: 1 },
  });
  let mode = "empty";
  const fetch = makeFetch((call) => {
    if (call.path === "/account/balance") return jsonResponse({ available: "5.00" });
    if (call.path === "/account/models") return jsonResponse(mode === "empty" ? [] : ACCOUNT_MODELS);
    if (call.path === "/v1/models") return jsonResponse({ error: "unauthorized" }, { status: 401 });
    if (call.path === "/account/keys") return jsonResponse({ error: "key quota exceeded" }, { status: 500 });
    return undefined;
  });
  const state = createState({ storage, fetch, configPath });
  await state.init();

  let result = await state.syncModels();
  assert.equal(result.ok, false);
  assert.match(result.message, /не вернул ни одной модели/);
  assert.equal(readFileSync(configPath, "utf8"), VALID_CONFIG);

  mode = "models";
  result = await state.syncModels();
  assert.equal(result.ok, false);
  assert.match(result.message, /Не удалось создать API-ключ Arcmux: .*HTTP 500.*key quota exceeded/);
  assert.equal(result.keyCreated, false);
  assert.equal(readFileSync(configPath, "utf8"), VALID_CONFIG);
  assert.equal(storage.map.get("apiKey"), undefined);
});

test("syncModels fails when account models return 401 and marks session expired; invalid config is rejected early", async (t) => {
  const dir = makeConfigDir(t);
  const configPath = join(dir, "opencode.jsonc");
  writeFileSync(configPath, VALID_CONFIG);
  const storage = createStorage({
    session: { cookies: { sid: "session-cookie" }, savedAt: 1 },
  });
  let modelsAuth = false;
  const fetch = makeFetch((call) => {
    if (call.path === "/account/balance") {
      if (modelsAuth) return jsonResponse({ error: "unauthorized" }, { status: 401 });
      return jsonResponse({ available: "5.00" });
    }
    if (call.path === "/account/models") {
      if (modelsAuth) return jsonResponse({ error: "unauthorized" }, { status: 401 });
      return jsonResponse(ACCOUNT_MODELS);
    }
    return undefined;
  });
  const state = createState({ storage, fetch, configPath });
  await state.init();
  modelsAuth = true;
  const result = await state.syncModels();
  assert.equal(result.ok, false);
  assert.equal(result.message, EXPIRED_MESSAGE);
  assert.equal(state.status().authRequired, true);
  assert.equal(readFileSync(configPath, "utf8"), VALID_CONFIG);

  // Legacy v1 config is rejected before any network login check.
  const legacyPath = join(dir, "legacy.jsonc");
  const legacy = '{ "provider": { "arcmux": { "models": {} } } }';
  writeFileSync(legacyPath, legacy);
  const legacyState = createState({ fetch, configPath: legacyPath });
  await legacyState.init();
  const legacyResult = await legacyState.syncModels();
  assert.equal(legacyResult.ok, false);
  assert.match(legacyResult.message, /legacy|v1|providers/i);
  assert.equal(readFileSync(legacyPath, "utf8"), legacy);
});

test("logout clears session and balance but keeps API key and settings; discord toggle persists", async () => {
  let balanceCalls = 0;
  const storage = createStorage({
    session: { cookies: { sid: "session-cookie" }, savedAt: 1, accountLabel: "user@example" },
    apiKey: { key: "sk-saved-key-0000", createdAt: 1, source: "created" },
  });
  const fetch = makeFetch((call) => {
    if (call.path === "/account/balance") {
      balanceCalls += 1;
      return jsonResponse({ available: "9.99" });
    }
    return undefined;
  });
  const state = createState({ storage, fetch });
  await state.init();
  assert.equal(state.status().available, "9.99");
  assert.equal(state.status().accountLabel, "user@example");
  assert.equal(state.status().keyMasked.includes("…"), true);

  await state.setSettings({ refreshIntervalSec: 45, discordEnabled: false });

  const result = await state.logout();
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.state, "logged_out");
  assert.equal(result.snapshot.loggedIn, false);
  assert.equal(result.snapshot.available, null);
  assert.equal(result.snapshot.lastUpdatedAt, null);
  assert.equal(result.snapshot.error, null);
  assert.equal(result.snapshot.refreshIntervalSec, 45);
  assert.equal(result.snapshot.discordEnabled, false);
  assert.ok(result.snapshot.keyMasked && result.snapshot.keyMasked.includes("…"));
  assert.equal(storage.map.has("session"), false);
  assert.equal(storage.map.get("apiKey").key, "sk-saved-key-0000");

  // Logged out instance does not poll balance on restart, but restores other state.
  const callsBefore = balanceCalls;
  const restarted = createState({ storage, fetch });
  await restarted.init();
  assert.equal(balanceCalls, callsBefore);
  assert.equal(restarted.status().state, "logged_out");
  assert.equal(restarted.status().refreshIntervalSec, 45);
  assert.equal(restarted.status().discordEnabled, false);
});
