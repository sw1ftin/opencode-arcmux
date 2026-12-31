import test from "node:test";
import assert from "node:assert/strict";
import {
  ArcmuxError,
  createArcmuxClient,
  isArcmuxAuthError,
  isTelegramBotUrl,
  mergeCookies,
  parseSetCookie,
  serializeCookies,
} from "../src/arcmux.js";

function jsonResponse({ status = 200, body = {}, setCookies = [] } = {}) {
  const headers = {
    getSetCookie: () => setCookies,
    get: (name) => (name.toLowerCase() === "content-type" ? "application/json" : null),
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function createFetch(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    const call = {
      url: String(url),
      method: init?.method ?? "GET",
      headers: init?.headers ?? {},
      body: init?.body,
    };
    calls.push(call);
    return handler(call, calls.length);
  };
  return { fetch, calls };
}

test("cookie parsing, merging and serialization respect expiry attributes", () => {
  assert.deepEqual(parseSetCookie("__Host-arcmux_tgbot=abc123; Path=/; Secure; HttpOnly"), {
    name: "__Host-arcmux_tgbot",
    value: "abc123",
    expired: false,
  });
  assert.deepEqual(parseSetCookie("session=dead; Max-Age=0; Path=/"), {
    name: "session",
    value: "dead",
    expired: true,
  });
  assert.equal(parseSetCookie("invalid-cookie"), null);
  assert.equal(parseSetCookie("=noname"), null);
  assert.equal(parseSetCookie("empty=").value, "");

  const jar = mergeCookies(
    { old: "1", keep: "2" },
    [
      "keep=updated; Path=/",
      "new=value=with=equals; Path=/",
      "old=gone; Max-Age=0",
    ],
  );
  assert.deepEqual(jar, { keep: "updated", new: "value=with=equals" });
  const rotated = mergeCookies(jar, ["__Host-arcmux_tgbot=abc; Path=/; Secure; HttpOnly"]);
  assert.equal(rotated["__Host-arcmux_tgbot"], "abc");
  assert.equal(serializeCookies({ a: "1", b: "2" }), "a=1; b=2");
  assert.equal(serializeCookies({}), "");
});

test("isTelegramBotUrl only allows https t.me links", () => {
  assert.equal(isTelegramBotUrl("https://t.me/arcmux_bot?start=abc"), true);
  assert.equal(isTelegramBotUrl("https://telegram.me/arcmux_bot?start=abc"), true);
  assert.equal(isTelegramBotUrl("http://t.me/arcmux_bot"), false);
  assert.equal(isTelegramBotUrl("https://evil.example/t.me"), false);
  assert.equal(isTelegramBotUrl("https://t.me.evil.example/bot"), false);
  assert.equal(isTelegramBotUrl("https://telegram.dog/arcmux_bot"), true);
  assert.equal(isTelegramBotUrl("javascript:alert(1)"), false);
  assert.equal(isTelegramBotUrl(null), false);
});

test("loginStart posts JSON with browser headers and stores Set-Cookie", async () => {
  const { fetch, calls } = createFetch(() =>
    jsonResponse({
      body: { bot_url: "https://t.me/arcmux_bot?start=token", expires_at: "2030-01-01T00:00:00Z" },
      setCookies: ["__Host-arcmux_tgbot=challenge-token; Path=/; Secure; HttpOnly"],
    }),
  );
  const client = createArcmuxClient({ fetch });
  const result = await client.loginStart();

  assert.match(result.loginId, /^[0-9a-f-]{36}$/);
  assert.equal(result.botUrl, "https://t.me/arcmux_bot?start=token");
  assert.equal(result.expiresAt, "2030-01-01T00:00:00Z");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.arcmux.net/auth/telegram-bot/requests");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers["Content-Type"], "application/json");
  assert.equal(calls[0].headers.Origin, "https://app.arcmux.net");
  assert.equal(calls[0].headers.Referer, "https://app.arcmux.net/");
  assert.equal(calls[0].headers.Accept, "application/json");
  assert.match(calls[0].headers["User-Agent"], /Mozilla|Chrome/);
  assert.equal(calls[0].body, "{}");
  assert.equal(calls[0].headers.Cookie, undefined);
  assert.deepEqual(client.getCookies(), { "__Host-arcmux_tgbot": "challenge-token" });
});

test("loginStart rejects invalid payloads and includes sanitized upstream messages", async () => {
  const { fetch } = createFetch(() =>
    jsonResponse({ body: { bot_url: "https://evil.example/phish", expires_at: "2030-01-01T00:00:00Z" } }),
  );
  await assert.rejects(createArcmuxClient({ fetch }).loginStart(), (error) => {
    assert.equal(error instanceof ArcmuxError, true);
    assert.equal(error.kind, "parse");
    return true;
  });

  const { fetch: failing } = createFetch(() =>
    jsonResponse({ status: 429, body: { message: "too many attempts", error: { code: "rate_limited" } } }),
  );
  await assert.rejects(createArcmuxClient({ fetch: failing }).loginStart(), (error) => {
    assert.equal(error.kind, "http");
    assert.equal(error.status, 429);
    assert.match(error.message, /HTTP 429/);
    assert.match(error.message, /too many attempts/);
    assert.match(error.message, /rate_limited/);
    return true;
  });
});

test("loginPoll sends cookies, rotates them, and parses all statuses", async () => {
  let step = 0;
  const { fetch, calls } = createFetch(() => {
    step += 1;
    if (step === 1) {
      return jsonResponse({
        body: { status: "pending", user: { secret: "not-used" } },
        setCookies: ["__Host-arcmux_tgbot=rotated; Path=/; Secure; HttpOnly"],
      });
    }
    return jsonResponse({
      body: { status: "cancelled", message: "user pressed stop" },
      setCookies: [
        "__Host-arcmux_tgbot=; Max-Age=0; Path=/",
        "__Host-arcmux_session=session-1; Path=/; Secure; HttpOnly",
      ],
    });
  });
  const client = createArcmuxClient({ fetch, cookies: { "__Host-arcmux_tgbot": "initial" } });

  const pending = await client.loginPoll("login-1");
  assert.equal(pending.status, "pending");
  assert.equal(calls[0].url, "https://api.arcmux.net/auth/telegram-bot/requests/poll");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers.Cookie, "__Host-arcmux_tgbot=initial");
  assert.equal(calls[0].headers.Origin, "https://app.arcmux.net");
  assert.deepEqual(client.getCookies(), { "__Host-arcmux_tgbot": "rotated" });

  const cancelled = await client.loginPoll("login-1");
  assert.deepEqual(cancelled, { status: "cancelled", message: "user pressed stop" });
  assert.equal(calls[1].headers.Cookie, "__Host-arcmux_tgbot=rotated");
  assert.deepEqual(client.getCookies(), { "__Host-arcmux_session": "session-1" });
});

test("loginPoll accepts signed_in and stores the arcmux_session cookie", async () => {
  const { fetch, calls } = createFetch(() =>
    jsonResponse({
      body: { status: "signed_in" },
      setCookies: [
        "__Host-arcmux_tgbot=; Max-Age=0; Path=/; Secure; HttpOnly",
        "arcmux_session=session-token; Path=/; HttpOnly; Secure; SameSite=Lax",
      ],
    }),
  );
  const client = createArcmuxClient({ fetch, cookies: { "__Host-arcmux_tgbot": "pending-token" } });

  const result = await client.loginPoll("login-1");
  assert.deepEqual(result, { status: "signed_in" });
  assert.equal(calls[0].headers.Cookie, "__Host-arcmux_tgbot=pending-token");
  assert.deepEqual(client.getCookies(), { arcmux_session: "session-token" });
});

test("loginPoll supports terminal account statuses and rejects unknown status", async () => {
  for (const status of ["signed_in", "cancelled", "expired", "account_suspended", "account_deleted", "error"]) {
    const client = createArcmuxClient({
      fetch: async () => jsonResponse({ body: { status } }),
    });
    const result = await client.loginPoll("login-1");
    assert.equal(result.status, status);
  }
  const client = createArcmuxClient({
    fetch: async () => jsonResponse({ body: { status: "mystery" } }),
  });
  await assert.rejects(client.loginPoll("login-1"), (error) => {
    assert.equal(error.kind, "parse");
    return true;
  });
});

test("getBalance returns available as a validated numeric string", async () => {
  const { fetch, calls } = createFetch(() => jsonResponse({ body: { available: "12.34000" } }));
  const client = createArcmuxClient({ fetch, cookies: { session: "abc" } });
  const balance = await client.getBalance();
  assert.equal(balance.available, "12.34000");
  assert.equal(balance.currency, "USD");
  assert.equal(calls[0].url, "https://api.arcmux.net/account/balance");
  assert.equal(calls[0].headers.Cookie, "session=abc");
  assert.equal(calls[0].headers.Authorization, undefined);

  const { fetch: numeric } = createFetch(() => jsonResponse({ body: { available: 5, currency: "eur" } }));
  const numericBalance = await createArcmuxClient({ fetch: numeric }).getBalance();
  assert.equal(numericBalance.available, "5");
  assert.equal(numericBalance.currency, "EUR");

  const { fetch: bad } = createFetch(() => jsonResponse({ body: { available: null } }));
  await assert.rejects(createArcmuxClient({ fetch: bad }).getBalance(), (error) => error.kind === "parse");
});

test("401 and 403 map to auth errors without leaking cookies or keys", async () => {
  for (const status of [401, 403]) {
    const { fetch } = createFetch(() =>
      jsonResponse({ status, body: { message: "session is invalid", error: "unauthorized" } }),
    );
    const client = createArcmuxClient({ fetch, cookies: { secretCookie: "cookie-secret-value" } });
    await assert.rejects(client.getBalance(), (error) => {
      assert.equal(error instanceof ArcmuxError, true);
      assert.equal(error.kind, "auth");
      assert.equal(error.status, status);
      assert.equal(isArcmuxAuthError(error), true);
      assert.match(error.message, /Авторизация Arcmux не пройдена/);
      assert.equal(error.message.includes("cookie-secret-value"), false);
      return true;
    });
  }
});

test("HTTP, parse, timeout and network failures map to sanitized error kinds", async () => {
  const { fetch: serverError } = createFetch(() =>
    jsonResponse({ status: 502, body: { message: "bad gateway", error: { code: "upstream" } } }),
  );
  await assert.rejects(createArcmuxClient({ fetch: serverError }).getBalance(), (error) => {
    assert.equal(error.kind, "http");
    assert.equal(error.status, 502);
    assert.match(error.message, /HTTP 502/);
    assert.match(error.message, /bad gateway/);
    return true;
  });

  const { fetch: html } = createFetch(() => jsonResponse({ body: "<html>oops</html>" }));
  await assert.rejects(createArcmuxClient({ fetch: html }).getBalance(), (error) => error.kind === "parse");

  const timeoutFetch = async () => {
    const error = new Error("The operation was aborted due to timeout");
    error.name = "TimeoutError";
    throw error;
  };
  await assert.rejects(createArcmuxClient({ fetch: timeoutFetch }).getBalance(), (error) => {
    assert.equal(error.kind, "network");
    assert.match(error.message, /Истекло время ожидания/);
    return true;
  });

  const networkFetch = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(createArcmuxClient({ fetch: networkFetch }).getBalance(), (error) => {
    assert.equal(error.kind, "network");
    assert.match(error.message, /Не удалось подключиться/);
    return true;
  });

  const { fetch: plainError } = createFetch(() => jsonResponse({ status: 400, body: { error: "bad request" } }));
  await assert.rejects(createArcmuxClient({ fetch: plainError }).getBalance(), (error) => {
    assert.equal(error.kind, "http");
    assert.match(error.message, /bad request/);
    return true;
  });
});

test("listDiscoveryModels fetches OpenRouter-style lists with bearer auth", async () => {
  const payloads = [
    { object: "list", data: [{ id: "gpt-6.2-astra" }, { id: "claude-sonnet" }] },
    { data: [{ id: "x" }] },
    [{ id: "raw-model" }],
    [],
  ];
  for (const payload of payloads) {
    const { fetch, calls } = createFetch(() => jsonResponse({ body: payload }));
    const client = createArcmuxClient({ fetch, cookies: { session: "s" } });
    const expected = Array.isArray(payload) ? payload : payload.data;
    const list = await client.listDiscoveryModels("/v1/models/chat", "sk-secret-key");
    assert.deepEqual(list, expected);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.arcmux.net/v1/models/chat");
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].headers.Authorization, "Bearer sk-secret-key");
    assert.equal(calls[0].headers.Accept, "application/json");
    assert.equal(calls[0].headers.Cookie, undefined);
  }
});

test("listDiscoveryModels validates paths, keys and response shape", async () => {
  const { fetch, calls } = createFetch(() => jsonResponse({ body: { data: [] } }));
  const client = createArcmuxClient({ fetch });
  for (const key of ["", "   ", null, undefined]) {
    await assert.rejects(client.listDiscoveryModels("/v1/models/responses", key), (error) => {
      assert.equal(error.kind, "auth");
      return true;
    });
  }
  for (const path of ["", "v1/models", "//evil.example/models", null]) {
    await assert.rejects(client.listDiscoveryModels(path, "k"), (error) => {
      assert.equal(error.kind, "parse");
      return true;
    });
  }
  assert.equal(calls.length, 0);

  const { fetch: invalid } = createFetch(() => jsonResponse({ body: { models: [] } }));
  await assert.rejects(createArcmuxClient({ fetch: invalid }).listDiscoveryModels("/v1/models", "k"), (error) => {
    assert.equal(error.kind, "parse");
    return true;
  });

  const { fetch: denied } = createFetch(() => jsonResponse({ status: 401, body: { error: "invalid api key" } }));
  await assert.rejects(createArcmuxClient({ fetch: denied }).listDiscoveryModels("/v1/models", "k"), (error) => {
    assert.equal(error.kind, "auth");
    return true;
  });
});

test("listImageModels fetches the public image catalog without auth", async () => {
  const payloads = [
    { models: [{ id: "gpt-image-2" }, { id: "gpt-image-2.6" }] },
    { data: [{ id: "gpt-image-2.5" }] },
    [{ id: "raw-image" }],
    { models: [] },
  ];
  for (const payload of payloads) {
    const { fetch, calls } = createFetch(() => jsonResponse({ body: payload }));
    const client = createArcmuxClient({ fetch, cookies: { session: "s" } });
    const expected = Array.isArray(payload)
      ? payload
      : Array.isArray(payload.models)
        ? payload.models
        : payload.data;
    const list = await client.listImageModels();
    assert.deepEqual(list, expected);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.arcmux.net/models/images");
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].headers.Authorization, undefined);
    assert.equal(calls[0].headers.Cookie, undefined);
    assert.equal(calls[0].headers.Accept, "application/json");
  }

  const { fetch: invalid } = createFetch(() => jsonResponse({ body: { items: [] } }));
  await assert.rejects(createArcmuxClient({ fetch: invalid }).listImageModels(), (error) => {
    assert.equal(error.kind, "parse");
    assert.match(error.message, /image-моделей/);
    return true;
  });

  const { fetch: down } = createFetch(() =>
    jsonResponse({ status: 503, body: { error: "catalog down" } }),
  );
  await assert.rejects(createArcmuxClient({ fetch: down }).listImageModels(), (error) => {
    assert.equal(error.kind, "http");
    assert.match(error.message, /HTTP 503.*catalog down/);
    return true;
  });
});

test("createApiKey creates the key and sanitizes failures", async () => {
  const { fetch, calls } = createFetch(() =>
    jsonResponse({ body: { key: "sk-created-key", name: "opencode", prefix: "sk-c" } }),
  );
  const client = createArcmuxClient({ fetch, cookies: { session: "s" } });
  const created = await client.createApiKey();
  assert.deepEqual(created, { key: "sk-created-key" });
  assert.equal(calls[0].url, "https://api.arcmux.net/account/keys");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers["Content-Type"], "application/json");
  assert.equal(calls[0].headers.Cookie, "session=s");
  assert.deepEqual(JSON.parse(calls[0].body), { name: "opencode" });

  const { fetch: nested } = createFetch(() => jsonResponse({ body: { data: { key: "sk-nested" } } }));
  assert.deepEqual(await createArcmuxClient({ fetch: nested }).createApiKey("custom"), { key: "sk-nested" });

  const { fetch: missing } = createFetch(() => jsonResponse({ body: { prefix: "sk-x" } }));
  await assert.rejects(createArcmuxClient({ fetch: missing }).createApiKey(), (error) => error.kind === "parse");

  const { fetch: denied } = createFetch(() => jsonResponse({ status: 403, body: { message: "forbidden" } }));
  await assert.rejects(createArcmuxClient({ fetch: denied }).createApiKey(), (error) => {
    assert.equal(error.kind, "auth");
    assert.equal(error.message.includes("sk-"), false);
    return true;
  });
});

test("client exposes injected cookie jar helpers and clears them", () => {
  const client = createArcmuxClient({ fetch: async () => jsonResponse(), cookies: { a: "1" } });
  assert.deepEqual(client.getCookies(), { a: "1" });
  client.setCookies({ b: "2" });
  assert.deepEqual(client.getCookies(), { b: "2" });
  client.clearCookies();
  assert.deepEqual(client.getCookies(), {});
});
