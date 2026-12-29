import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rooot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GUI_PATH = path.join(rooot, "gui", "init.js");

function baseSnapshot(overrides = {}) {
  return {
    ok: true,
    state: "ok",
    loggedIn: true,
    homeVisible: true,
    discordEnabled: false,
    refreshIntervalSec: 60,
    available: "12.34567",
    currency: "USD",
    error: null,
    authRequired: false,
    lastUpdatedAt: Date.now(),
    keyMasked: "am-…abcd",
    accountLabel: "tester",
    ...overrides,
  };
}

function makeNode(type, props, children) {
  return { type, props: props || {}, children: children || [] };
}

function makeUi() {
  const ui = {};
  for (const name of [
    "col", "row", "box", "frame", "divider", "spacer", "button", "switch", "badge", "pill",
  ]) {
    ui[name] = (props, children) => makeNode(name, props, Array.isArray(children) ? children : []);
  }
  ui.text = (content, props) => makeNode("text", { ...(props || {}), content });
  ui.icon = (name, props) => makeNode("icon", { ...(props || {}), name });
  ui.settingsRow = (props, control) => makeNode("settingsRow", props, control ? [control] : []);
  ui.settingsList = (props, rows) => makeNode("settingsList", props, rows || []);
  return ui;
}

function flatten(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (typeof node.type === "string") out.push(node);
  for (const child of node.children || []) flatten(child, out);
  return out;
}

function collectText(node) {
  return flatten(node)
    .filter((n) => n.type === "text")
    .map((n) => n.props.content ?? n.props.text ?? "");
}

async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

function loadGui(options = {}) {
  const snapshot = baseSnapshot();
  const calls = [];
  const toasts = [];
  const external = [];
  const dialogCalls = [];
  const contributions = [];
  let disposeHandler = null;
  let nextToast = 1;

  let state = { ...snapshot };
  const dialogQueue = {
    confirm: [...(options.confirm ?? [])],
    select: [...(options.select ?? [])],
    prompt: [...(options.prompt ?? [])],
  };
  let loginPollCount = 0;
  let refreshFailures = options.refreshFailures ?? 0;
  let loginPollOutcome = options.loginPollOutcome ?? "pending";

  const view = {
    Memo: (key, version, build) => build(),
    Handler: (fn) => fn,
  };

  const services = {
    Server: {
      async RpcAsync(rpcId, method, input = {}, opts = {}) {
        calls.push({ rpcId, method, input, opts });
        const ok = (json) => ({ ok: true, status: 200, json: { output: json }, text: "" });
        if (options.appErrorMethod === method) {
          return { ok: false, status: 500, json: { type: "rpc.internal", message: "RPC call failed" }, text: "" };
        }
        if (method === "refresh") {
          if (refreshFailures > 0) {
            refreshFailures -= 1;
            throw new Error("RPC недоступен: тест");
          }
          return ok(state);
        }
        if (method === "setSettings") {
          state = { ...state, ...input };
          return ok({
            settings: {
              refreshIntervalSec: state.refreshIntervalSec,
              homeVisible: state.homeVisible,
              discordEnabled: state.discordEnabled,
            },
            snapshot: state,
          });
        }
        if (method === "syncModels") {
          return ok({
            ok: true,
            message: "ok",
            totalModels: 3,
            added: 1,
            updated: 1,
            removed: 0,
            skipped: 1,
            warnings: [],
            configPath: "/tmp/opencode.jsonc",
          });
        }
        if (method === "loginStart") {
          return ok({
            loginId: "login-1",
            botUrl: "https://t.me/arcmux_test_bot?start=abc",
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          });
        }
        if (method === "loginPoll") {
          loginPollCount += 1;
          if (loginPollOutcome === "signed_in") {
            state = { ...state };
            return ok({ status: "signed_in", message: "Готово", snapshot: state });
          }
          if (options.loginPollSequence && loginPollCount >= options.loginPollSequence) {
            return ok({ status: "signed_in", message: "Готово", snapshot: state });
          }
          return ok({ status: "pending" });
        }
        if (method === "loginCancel") return ok({ ok: true });
        if (method === "logout") {
          state = baseSnapshot({
            loggedIn: false,
            state: "logged_out",
            available: null,
            accountLabel: null,
            lastUpdatedAt: null,
          });
          return ok({ ok: true, snapshot: state });
        }
        throw new Error("unexpected rpc " + method);
      },
    },
    Toast: {
      Show(spec) {
        const handle = { spec, Dismiss() { handle.dismissed = true; }, Update(next) { handle.spec = next; } };
        toasts.push({ kind: "show", handle });
        return handle;
      },
      Info(title, description) { toasts.push({ kind: "info", title, description }); return {}; },
      Success(title, description) { toasts.push({ kind: "success", title, description }); return {}; },
      Error(title, description) { toasts.push({ kind: "error", title, description }); return {}; },
    },
    Dialog: {
      async ConfirmAsync(opts) {
        dialogCalls.push({ kind: "confirm", opts });
        return dialogQueue.confirm.length ? dialogQueue.confirm.shift() : true;
      },
      async SelectAsync(opts) {
        dialogCalls.push({ kind: "select", opts });
        return dialogQueue.select.length ? dialogQueue.select.shift() : null;
      },
      async PromptAsync(opts) {
        dialogCalls.push({ kind: "prompt", opts });
        return dialogQueue.prompt.length ? dialogQueue.prompt.shift() : null;
      },
    },
    System: {
      OpenExternal(url) { external.push(url); },
    },
  };

  const ctx = {
    options: {},
    Disposing: { Connect(fn) { disposeHandler = fn; } },
    GetService(name) {
      if (!(name in services)) throw new Error("unknown service " + name);
      return services[name];
    },
  };
  const add = (type) => (spec) => {
    const contribution = {
      type,
      spec,
      withdraw() {},
      Refresh() { contribution.refreshes = (contribution.refreshes || 0) + 1; },
    };
    contributions.push(contribution);
    return contribution;
  };
  for (const type of [
    "AddSlot", "AddTitlebarItem", "AddComposerPill", "AddCommand", "AddSettingsPage", "AddMenuItem",
  ]) {
    ctx[type] = add(type);
  }

  let windowFactory = null;
  const pluginStub = {
    defineWindow(fn) {
      windowFactory = fn;
      return { __window: fn };
    },
  };

  const code = fs.readFileSync(GUI_PATH, "utf8");
  const module = { exports: {} };
  const localRequire = (name) => {
    if (name === "@opencode/plugin") return pluginStub;
    if (name === "@opencode/ui") return makeUi();
    throw new Error("unexpected require " + name);
  };
  // Desktop loads plain .js plugin files as CommonJS even though the package is ESM.
  new Function("require", "module", "exports", code)(localRequire, module, module.exports);
  assert.equal(typeof windowFactory, "function", "plugin.defineWindow must be called by the CJS entry");
  module.exports.__window(ctx);

  const find = (type) => contributions.find((c) => c.type === type);
  const byId = (type, id) => contributions.find((c) => c.type === type && c.spec.id === id);

  return {
    state: () => state,
    calls,
    toasts,
    external,
    dialogCalls,
    contributions,
    view,
    slot: () => byId("AddSlot", "arcmux-bottom-strip"),
    titlebar: () => byId("AddTitlebarItem", "arcmux-balance"),
    pill: () => byId("AddComposerPill", "arcmux-composer-pill"),
    command(id) { return byId("AddCommand", id); },
    settingsPage: () => byId("AddSettingsPage", "arcmux"),
    dispose() { if (disposeHandler) disposeHandler("reload"); },
    count(method) { return calls.filter((c) => c.method === method).length; },
    lastCall(method) { return [...calls].reverse().find((c) => c.method === method); },
  };
}

test("Desktop GUI registers contributions and renders booted balance", async () => {
  const h = loadGui();
  try {
    await flush();
    assert.equal(h.count("refresh"), 1);
    assert.equal(h.lastCall("refresh").input.force, false);
    assert.equal(h.lastCall("refresh").opts.server, "local");

    const slot = h.slot();
    assert.equal(slot.spec.at, "window.bottom");
    assert.equal(h.contributions.filter((c) => c.type === "AddCommand").length, 5);
    assert.equal(h.contributions.filter((c) => c.type === "AddSettingsPage").length, 1);
    for (const cmd of h.contributions.filter((c) => c.type === "AddCommand")) {
      assert.equal(typeof cmd.spec.keywords, "string", `${cmd.spec.id}: keywords must be a space-separated string`);
    }

    const tree = slot.spec.render(h.view, {});
    assert.deepEqual(tree.children[1].props.align, "center");
    assert.ok(collectText(tree).includes("ArcMux: $12.35"));
    assert.ok(collectText(tree).some((t) => t.includes("tester")));
    const buttons = flatten(tree).filter((n) => n.type === "button");
    assert.deepEqual(buttons.map((b) => b.props.text), ["Обновить", "1 мин", "Выйти"]);

    const item = h.titlebar().spec.show();
    assert.equal(item.label, "ArcMux: $12.35");
    assert.equal(item.icon, "window-analytics");

    const pill = h.pill().spec.show({ sessionId: "s", directory: "/tmp" });
    assert.equal(pill.label, "ArcMux: $12.35");
    assert.deepEqual(pill.rows.map((r) => r.id), [
      "arcmux-refresh", "arcmux-sync", "arcmux-interval", "arcmux-logout",
    ]);

    const page = h.settingsPage();
    assert.equal(page.spec.id, "arcmux");
    assert.ok(collectText(page.spec.render(h.view, {})).includes("ArcMux"));
    assert.equal(h.settingsPage().spec.renderActions(h.view).type, "row");
  } finally {
    h.dispose();
  }
});

test("Desktop GUI unwraps RPC output and does not retry application errors", async () => {
  const h = loadGui({ appErrorMethod: "loginStart" });
  try {
    await flush();
    assert.ok(collectText(h.slot().spec.render(h.view, {})).includes("ArcMux: $12.35"));

    await h.command("arcmux.login").spec.run();
    await flush();
    assert.equal(h.count("loginStart"), 1, "application RPC error must not trigger a duplicate loginStart");
    assert.ok(h.toasts.some((t) => t.kind === "error" && t.title === "Не удалось начать вход в Arcmux"));
  } finally {
    h.dispose();
  }
});

test("Desktop GUI switches, settings, manual refresh and interval change work", async () => {
  const h = loadGui({ select: ["custom"], prompt: ["45s"] });
  try {
    await flush();

    let switches = flatten(h.settingsPage().spec.render(h.view, {})).filter((n) => n.type === "switch");
    assert.equal(switches.length, 2);
    assert.equal(switches[0].props.checked, true);
    assert.equal(switches[1].props.checked, false);

    // ui.switch passes a UiEvent with `checked`; turning it off must save false.
    switches[0].props.onChange({ checked: false });
    await flush();
    assert.deepEqual(h.lastCall("setSettings").input, { homeVisible: false });
    assert.equal(h.state().homeVisible, false);
    assert.equal(h.slot().spec.render(h.view, {}), null);
    assert.equal(h.titlebar().spec.show(), null);
    assert.ok(h.pill().spec.show({ sessionId: "s", directory: "/tmp" }), "composer pill stays reachable when hidden");

    switches = flatten(h.settingsPage().spec.render(h.view, {})).filter((n) => n.type === "switch");
    switches[0].props.onChange({ checked: true });
    await flush();
    assert.deepEqual(h.lastCall("setSettings").input, { homeVisible: true });
    assert.ok(h.slot().spec.render(h.view, {}));

    switches = flatten(h.settingsPage().spec.render(h.view, {})).filter((n) => n.type === "switch");
    switches[1].props.onChange({ checked: true });
    await flush();
    assert.deepEqual(h.lastCall("setSettings").input, { discordEnabled: true });
    assert.equal(h.state().discordEnabled, true);

    const refreshButton = flatten(h.slot().spec.render(h.view, {})).find((n) => n.type === "button" && n.props.text === "Обновить");
    const before = h.count("refresh");
    refreshButton.props.onPress();
    await flush();
    assert.equal(h.count("refresh"), before + 1);
    assert.equal(h.lastCall("refresh").input.force, true);

    const intervalButton = flatten(h.slot().spec.render(h.view, {})).find((n) => n.type === "button" && n.props.text === "1 мин");
    intervalButton.props.onPress();
    await flush();
    assert.equal(h.dialogCalls.at(-2).kind, "select");
    assert.equal(h.dialogCalls.at(-2).opts.options.at(-1).value, "custom");
    assert.equal(h.dialogCalls.at(-1).kind, "prompt");
    assert.deepEqual(h.lastCall("setSettings").input, { refreshIntervalSec: 45 });
    assert.equal(h.state().refreshIntervalSec, 45);
    const after = flatten(h.slot().spec.render(h.view, {})).filter((n) => n.type === "button").map((b) => b.props.text);
    assert.ok(after.includes("45 с"));
    assert.ok(h.toasts.some((t) => t.kind === "success" && t.title === "Интервал обновления сохранён"));
  } finally {
    h.dispose();
  }
});

test("Desktop GUI model sync, Telegram login and logout commands work", async () => {
  const previousTask = globalThis.task;
  globalThis.task = { wait: async () => {} };
  const h = loadGui({ loginPollSequence: 2, confirm: [true, true] });
  try {
    await flush();

    await h.command("arcmux.sync").spec.run();
    assert.equal(h.dialogCalls[0].kind, "confirm");
    assert.match(h.dialogCalls[0].opts.title, /Синхронизировать модели/);
    assert.equal(h.count("syncModels"), 1);
    assert.ok(h.toasts.some((t) => t.kind === "success" && t.title === "Native discovery ArcMux настроена"));

    await h.command("arcmux.login").spec.run();
    await flush();
    assert.equal(h.count("loginStart"), 1);
    assert.equal(h.count("loginPoll"), 2, "login polls until signed_in");
    assert.deepEqual(h.external, ["https://t.me/arcmux_test_bot?start=abc"]);
    const loginToast = h.toasts.find((t) => t.kind === "show");
    assert.equal(loginToast.handle.spec.title, "Вход в Arcmux");
    assert.deepEqual(loginToast.handle.spec.actions.map((a) => a.label), ["Открыть Telegram", "Отмена"]);
    assert.ok(h.toasts.some((t) => t.kind === "success" && t.title === "Вход в Arcmux выполнен"));
    assert.ok(!h.pill().spec.show({ sessionId: "s", directory: "/tmp" }).rows.some((r) => r.id === "arcmux-login-cancel"));

    assert.equal(h.command("arcmux.logout").spec.enabled(), true);
    await h.command("arcmux.logout").spec.run();
    await flush();
    assert.equal(h.count("logout"), 1);
    assert.equal(h.state().loggedIn, false);
    const buttons = flatten(h.slot().spec.render(h.view, {})).filter((n) => n.type === "button").map((b) => b.props.text);
    assert.ok(buttons.includes("Войти"));
    assert.ok(h.toasts.some((t) => t.kind === "success" && t.title === "Вы вышли из Arcmux"));
    assert.equal(h.command("arcmux.logout").spec.enabled(), false);
  } finally {
    h.dispose();
    if (previousTask === undefined) delete globalThis.task;
    else globalThis.task = previousTask;
  }
});

test("Desktop GUI shows boot failure and recovers after manual refresh", async () => {
  const h = loadGui({ refreshFailures: 2 });
  try {
    await flush();
    let texts = collectText(h.slot().spec.render(h.view, {}));
    assert.ok(texts.includes("ArcMux: нет связи"));
    assert.equal(h.titlebar().spec.show().icon, "warning");

    await h.command("arcmux.refresh").spec.run();
    await flush();
    texts = collectText(h.slot().spec.render(h.view, {}));
    assert.ok(texts.includes("ArcMux: $12.35"));
    assert.equal(h.titlebar().spec.show().icon, "window-analytics");
  } finally {
    h.dispose();
  }
});
