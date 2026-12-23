import test from "node:test";
import assert from "node:assert/strict";

import { ArcmuxRpc } from "../src/rpc.js";

function validate(schema, value) {
  return schema["~standard"].validate(value);
}

function makeSnapshot(overrides = {}) {
  return {
    ok: true,
    state: "ok",
    available: "12.34000",
    currency: "USD",
    error: null,
    loggedIn: true,
    homeVisible: true,
    discordEnabled: true,
    refreshIntervalSec: 60,
    lastUpdatedAt: 1_700_000_000_000,
    keyMasked: "sk-…abcd",
    accountLabel: null,
    authRequired: false,
    ...overrides,
  };
}

test("ArcmuxRpc exposes the stable id and all methods", () => {
  assert.equal(ArcmuxRpc.id, "opencode-arcmux");
  assert.deepEqual(Object.keys(ArcmuxRpc.methods).sort(), [
    "getSettings",
    "loginCancel",
    "loginPoll",
    "loginStart",
    "logout",
    "refresh",
    "setSettings",
    "status",
    "syncModels",
  ]);
  assert.deepEqual(ArcmuxRpc.events, {});
  for (const method of Object.values(ArcmuxRpc.methods)) {
    assert.equal(method.input["~standard"].version, 1);
    assert.equal(method.output["~standard"].version, 1);
  }
});

test("empty-input schemas accept undefined as an empty object", () => {
  for (const name of ["status", "loginStart", "logout", "syncModels", "getSettings"]) {
    assert.deepEqual(validate(ArcmuxRpc.methods[name].input, undefined), { value: {} });
    assert.deepEqual(validate(ArcmuxRpc.methods[name].input, null), { value: {} });
  }
  assert.deepEqual(validate(ArcmuxRpc.methods.refresh.input, undefined), {
    value: { force: false },
  });
  assert.deepEqual(validate(ArcmuxRpc.methods.refresh.input, { force: true }), {
    value: { force: true },
  });
  assert.deepEqual(validate(ArcmuxRpc.methods.refresh.input, { force: "yes" }).issues, [
    { message: "Параметр force должен быть логическим.", path: ["force"] },
  ]);
  assert.deepEqual(validate(ArcmuxRpc.methods.setSettings.input, undefined), { value: {} });
  assert.match(
    validate(ArcmuxRpc.methods.status.input, "nope").issues[0].message,
    /Ожидается объект параметров/,
  );
});

test("login inputs validate loginId", () => {
  assert.deepEqual(validate(ArcmuxRpc.methods.loginPoll.input, { loginId: "  abc  " }), {
    value: { loginId: "abc" },
  });
  assert.match(
    validate(ArcmuxRpc.methods.loginPoll.input, {}).issues[0].message,
    /Не указан идентификатор входа/,
  );
  assert.match(
    validate(ArcmuxRpc.methods.loginCancel.input, { loginId: "   " }).issues[0].message,
    /Не указан идентификатор входа/,
  );
});

test("setSettings input validates and passes through discordEnabled", () => {
  assert.deepEqual(
    validate(ArcmuxRpc.methods.setSettings.input, {
      refreshIntervalSec: 300,
      homeVisible: false,
      discordEnabled: false,
    }),
    { value: { refreshIntervalSec: 300, homeVisible: false, discordEnabled: false } },
  );
  assert.deepEqual(validate(ArcmuxRpc.methods.setSettings.input, { discordEnabled: true }), {
    value: { discordEnabled: true },
  });
  assert.match(
    validate(ArcmuxRpc.methods.setSettings.input, { discordEnabled: "off" }).issues[0].message,
    /Параметр discordEnabled должен быть логическим/,
  );
  assert.match(
    validate(ArcmuxRpc.methods.setSettings.input, { discordEnabled: 1 }).issues[0].message,
    /Параметр discordEnabled должен быть логическим/,
  );
  assert.match(
    validate(ArcmuxRpc.methods.setSettings.input, { homeVisible: "yes" }).issues[0].message,
    /Параметр homeVisible должен быть логическим/,
  );
  assert.match(
    validate(ArcmuxRpc.methods.setSettings.input, { refreshIntervalSec: 5 }).issues[0].message,
    /Интервал должен быть целым числом от 10 до 3600 секунд/,
  );
  assert.match(
    validate(ArcmuxRpc.methods.setSettings.input, { refreshIntervalSec: 3601 }).issues[0].message,
    /Интервал должен быть целым числом от 10 до 3600 секунд/,
  );
});

test("status output requires discordEnabled and the existing fields", () => {
  const schema = ArcmuxRpc.methods.status.output;
  assert.deepEqual(validate(schema, makeSnapshot()), { value: makeSnapshot() });

  const missingDiscord = makeSnapshot();
  delete missingDiscord.discordEnabled;
  assert.match(validate(schema, missingDiscord).issues[0].message, /discordEnabled/);
  assert.match(validate(schema, makeSnapshot({ discordEnabled: "true" })).issues[0].message, /discordEnabled/);
  assert.match(validate(schema, makeSnapshot({ state: "weird" })).issues[0].message, /state/);
  assert.match(validate(schema, makeSnapshot({ available: 12.34 })).issues[0].message, /available/);
  assert.match(validate(schema, makeSnapshot({ authRequired: undefined })).issues[0].message, /authRequired/);
  assert.match(validate(schema, null).issues[0].message, /Некорректный статус Arcmux/);
});

test("loginStart, loginPoll, loginCancel, and logout output validation", () => {
  const loginStart = { loginId: "id", botUrl: "https://t.me/bot?start=x", expiresAt: "2030-01-01T00:00:00Z" };
  assert.deepEqual(validate(ArcmuxRpc.methods.loginStart.output, loginStart), { value: loginStart });
  assert.match(
    validate(ArcmuxRpc.methods.loginStart.output, { ...loginStart, botUrl: "" }).issues[0].message,
    /botUrl/,
  );

  for (const status of [
    "pending",
    "signed_in",
    "cancelled",
    "expired",
    "account_suspended",
    "account_deleted",
    "error",
  ]) {
    const value = { status };
    assert.deepEqual(validate(ArcmuxRpc.methods.loginPoll.output, value), { value });
  }
  const signedIn = { status: "signed_in", snapshot: makeSnapshot() };
  assert.deepEqual(validate(ArcmuxRpc.methods.loginPoll.output, signedIn), { value: signedIn });
  assert.match(
    validate(ArcmuxRpc.methods.loginPoll.output, { status: "unknown" }).issues[0].message,
    /Некорректный статус проверки входа/,
  );
  assert.match(
    validate(ArcmuxRpc.methods.loginPoll.output, { status: "pending", message: 5 }).issues[0].message,
    /Некорректное сообщение/,
  );
  assert.match(
    validate(ArcmuxRpc.methods.loginPoll.output, { status: "signed_in", snapshot: { ok: true } }).issues[0]
      .message,
    /Некорректный статус Arcmux/,
  );

  assert.deepEqual(validate(ArcmuxRpc.methods.loginCancel.output, { ok: true }), {
    value: { ok: true },
  });
  assert.match(
    validate(ArcmuxRpc.methods.loginCancel.output, { ok: false }).issues[0].message,
    /отмены входа/,
  );

  const logout = { ok: true, snapshot: makeSnapshot({ state: "logged_out", loggedIn: false, available: null }) };
  assert.deepEqual(validate(ArcmuxRpc.methods.logout.output, logout), { value: logout });
  assert.match(
    validate(ArcmuxRpc.methods.logout.output, { ok: true, snapshot: {} }).issues[0].message,
    /Некорректный статус Arcmux/,
  );
});

test("settings output validates discordEnabled in settings and snapshot", () => {
  const good = {
    settings: { refreshIntervalSec: 60, homeVisible: true, discordEnabled: false },
    snapshot: makeSnapshot({ discordEnabled: false }),
  };
  for (const name of ["getSettings", "setSettings"]) {
    const schema = ArcmuxRpc.methods[name].output;
    assert.deepEqual(validate(schema, good), { value: good });

    const missingSetting = { ...good, settings: { refreshIntervalSec: 60, homeVisible: true } };
    assert.match(validate(schema, missingSetting).issues[0].message, /discordEnabled/);

    const missingSnapshot = { ...good, snapshot: makeSnapshot() };
    delete missingSnapshot.snapshot.discordEnabled;
    assert.match(validate(schema, missingSnapshot).issues[0].message, /discordEnabled/);

    assert.match(
      validate(schema, { ...good, settings: { ...good.settings, refreshIntervalSec: 5 } }).issues[0].message,
      /Некорректный интервал/,
    );
  }
});

test("syncModels output validates success and failure shapes", () => {
  const schema = ArcmuxRpc.methods.syncModels.output;
  const failure = {
    ok: false,
    message: "Войдите через /arcmux login, чтобы синхронизировать модели.",
    providers: [],
    totalModels: 0,
    added: 0,
    updated: 0,
    removed: 0,
    skipped: 0,
    keyCreated: false,
    warnings: [],
  };
  assert.deepEqual(validate(schema, failure), { value: failure });

  const success = {
    ok: true,
    message: "Модели синхронизированы",
    providers: [{ id: "arcmux", modelCount: 2 }],
    totalModels: 2,
    added: 1,
    updated: 1,
    removed: 0,
    skipped: 0,
    keyCreated: true,
    configPath: "/tmp/opencode.jsonc",
    warnings: ["warning"],
  };
  assert.deepEqual(validate(schema, success), { value: success });
  assert.match(validate(schema, { ...success, warnings: "no" }).issues[0].message, /warnings/);
  assert.match(validate(schema, { ...success, added: "1" }).issues[0].message, /added/);
  assert.match(validate(schema, { ...success, message: undefined }).issues[0].message, /message/);
  assert.match(
    validate(schema, { ...success, providers: [{ id: "arcmux" }] }).issues[0].message,
    /providers/,
  );
});
