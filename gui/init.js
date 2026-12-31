"use strict";

const ui = require("@opencode/ui");
const plugin = require("@opencode/plugin");

const RPC_ID = "opencode-arcmux";
const DEFAULT_INTERVAL_SEC = 60;
const MIN_INTERVAL_SEC = 10;
const MAX_INTERVAL_SEC = 3600;
const INTERVAL_PRESETS = [10, 30, 60, 120, 300, 600, 1800, 3600];

let disposed = false;
let serverSvc = null;
let toastSvc = null;
let dialogSvc = null;
let systemSvc = null;
let ctxRef = null;

const state = {
  snapshot: null,
  booted: false,
  bootError: null,
  manualRefreshing: false,
  syncing: false,
  loginPending: null,
  version: 0,
};

const contributions = [];

function bump() {
  state.version += 1;
  for (const contribution of contributions) {
    try {
      contribution?.Refresh?.();
    } catch {}
  }
}

function errText(err) {
  if (!err) return "Неизвестная ошибка";
  if (typeof err === "string") return err;
  return err.message || String(err);
}

function extractError(json) {
  if (!json) return "";
  if (typeof json.error === "string") return json.error;
  if (json.error && typeof json.error.message === "string") return json.error.message;
  if (typeof json.message === "string") return json.message;
  return "";
}

async function rpc(method, input, timeoutSec) {
  if (!serverSvc || typeof serverSvc.RpcAsync !== "function") {
    throw new Error("Desktop RPC недоступен");
  }
  const timeout = timeoutSec || 20;
  let lastError = null;

  const attempts = [
    () => serverSvc.RpcAsync(RPC_ID, method, input || {}, { server: "local", timeout }),
    () => serverSvc.RpcAsync(RPC_ID, method, input || {}, { timeout }),
  ];

  for (let i = 0; i < attempts.length; i += 1) {
    let res;
    try {
      res = await attempts[i]();
    } catch (err) {
      lastError = err;
      if (i < attempts.length - 1) continue;
      throw err;
    }
    if (!res) throw new Error("Пустой ответ RPC");
    if (!res.ok) {
      const message = extractError(res.json) || res.error || res.text || ("HTTP " + res.status);
      throw new Error(message);
    }
    const body = res.json;
    if (
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      Object.prototype.hasOwnProperty.call(body, "output")
    ) {
      return body.output === undefined ? null : body.output;
    }
    return body === undefined ? null : body;
  }
  throw lastError || new Error("Ошибка RPC");
}

const UNIT_SECONDS = {
  s: 1,
  sec: 1,
  m: 60,
  min: 60,
  h: 3600,
  hr: 3600,
  d: 86400,
  day: 86400,
  w: 604800,
};

const INTERVAL_RE = /^\s*(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|hr|d|day|w)?\s*$/i;

function parseInterval(text) {
  const raw = String(text ?? "").trim().toLowerCase();
  if (!raw) return null;
  if (raw === "off" || raw === "none" || raw === "disabled") return 0;
  const match = INTERVAL_RE.exec(raw);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  const unit = (match[2] || "s").toLowerCase();
  const seconds = Math.round(value * (UNIT_SECONDS[unit] || 1));
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return seconds;
}

function formatInterval(sec) {
  const n = Math.max(MIN_INTERVAL_SEC, Math.min(MAX_INTERVAL_SEC, Math.round(Number(sec) || DEFAULT_INTERVAL_SEC)));
  if (n % 3600 === 0) return (n / 3600) + " ч";
  if (n % 60 === 0) return (n / 60) + " мин";
  return n + " с";
}

function formatBalance(value, currency) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  const cur = String(currency || "USD").trim();
  const symbol = cur.toUpperCase() === "USD" ? "$" : cur.toUpperCase() === "EUR" ? "€" : cur.toUpperCase() === "RUB" ? "₽" : "";
  const abs = Math.abs(num).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return (num < 0 ? "−" : "") + (symbol ? symbol + abs : abs + " " + cur);
}

function formatClock(ts) {
  if (!ts || !Number.isFinite(Number(ts))) return "";
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? hh + ":" + mm : String(d.getDate()).padStart(2, "0") + "." + String(d.getMonth() + 1).padStart(2, "0") + " " + hh + ":" + mm;
}

function intervalSeconds() {
  const n = Number(state.snapshot && state.snapshot.refreshIntervalSec);
  if (!Number.isFinite(n)) return DEFAULT_INTERVAL_SEC;
  return Math.max(MIN_INTERVAL_SEC, Math.min(MAX_INTERVAL_SEC, Math.round(n)));
}

function statusInfo() {
  const snap = state.snapshot;
  if (!state.booted && !snap) {
    return { label: "ArcMux: загрузка…", icon: "refresh", tone: "default", title: "Получаем баланс Arcmux", loggedIn: false };
  }
  if (state.bootError && !snap) {
    return { label: "ArcMux: нет связи", icon: "warning", tone: "warning", title: state.bootError, loggedIn: false };
  }
  if (!snap) {
    return { label: "ArcMux: нет данных", icon: "warning", tone: "warning", title: state.bootError || "Нет данных", loggedIn: false };
  }
  if (snap.loggedIn) {
    const balance = formatBalance(snap.available, snap.currency);
    if (snap.state === "error" || snap.error) {
      return {
        label: "ArcMux" + (balance ? ": " + balance : ": ошибка"),
        icon: "warning",
        tone: "warning",
        title: snap.error || "Не удалось обновить баланс",
        loggedIn: true,
      };
    }
    return {
      label: "ArcMux: " + (balance || "баланс —"),
      icon: "window-analytics",
      tone: "default",
      title: "Баланс Arcmux" + (balance ? ": " + balance : ""),
      loggedIn: true,
    };
  }
  if (snap.state === "error") {
    return {
      label: "ArcMux: ошибка",
      icon: "warning",
      tone: "warning",
      title: snap.error || state.bootError || "Ошибка Arcmux",
      loggedIn: false,
    };
  }
  if (state.loginPending) {
    return { label: "ArcMux: вход…", icon: "refresh", tone: "default", title: "Подтвердите вход в Telegram", loggedIn: false };
  }
  return { label: "ArcMux: войти", icon: "enter", tone: "default", title: "Нажмите, чтобы войти через Telegram", loggedIn: false };
}

function toastError(title, description) {
  if (toastSvc) {
    try {
      toastSvc.Error(title, description || undefined);
    } catch {}
  }
}

function toastSuccess(title, description) {
  if (toastSvc) {
    try {
      toastSvc.Success(title, description || undefined);
    } catch {}
  }
}

function toastInfo(title, description) {
  if (toastSvc) {
    try {
      toastSvc.Info(title, description || undefined);
    } catch {}
  }
}

let bootPromise = null;
let refreshInFlight = null;
let timerHandle = null;
let timerIntervalSec = 0;

function applySnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return;
  state.snapshot = snapshot;
  state.booted = true;
  state.bootError = null;
  ensureTimer();
  bump();
}

async function refreshBalance(force, manual) {
  if (refreshInFlight) return refreshInFlight;
  if (manual) {
    state.manualRefreshing = true;
    bump();
  }

  refreshInFlight = (async () => {
    try {
      const snapshot = await rpc("refresh", { force: !!force }, 30);
      if (disposed) return null;
      applySnapshot(snapshot);
      return snapshot;
    } catch (err) {
      if (disposed) return null;
      const message = errText(err);
      state.booted = true;
      state.bootError = message;
      bump();
      if (manual) toastError("Не удалось обновить баланс Arcmux", message);
      return null;
    } finally {
      if (manual) {
        state.manualRefreshing = false;
        if (!disposed) bump();
      }
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

function boot() {
  if (!bootPromise) {
    bootPromise = (async () => {
      await refreshBalance(false, false);
      state.booted = true;
      if (!disposed) {
        ensureTimer();
        bump();
      }
    })();
  }
  return bootPromise;
}

function scheduleTimer(seconds) {
  if (disposed) return;
  timerHandle = setTimeout(async () => {
    timerHandle = null;
    if (disposed) return;
    try {
      if (!state.loginPending) await refreshBalance(false, false);
    } catch {}
    if (!disposed) scheduleTimer(intervalSeconds());
  }, Math.max(1, seconds) * 1000);
}

function ensureTimer() {
  const wanted = intervalSeconds();
  if (timerHandle && timerIntervalSec === wanted) return;
  if (timerHandle) {
    clearTimeout(timerHandle);
    timerHandle = null;
  }
  timerIntervalSec = wanted;
  scheduleTimer(wanted);
}

let loginToken = 0;
let loginToast = null;

async function sleep(seconds) {
  try {
    if (typeof task !== "undefined" && task && typeof task.wait === "function") {
      await task.wait(seconds);
      return;
    }
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

function dismissLoginToast() {
  const toast = loginToast;
  loginToast = null;
  if (toast) {
    try {
      toast.Dismiss();
    } catch {}
  }
}

function clearLoginState() {
  state.loginPending = null;
  dismissLoginToast();
}

async function cancelLogin(silent) {
  loginToken += 1;
  const pending = state.loginPending;
  clearLoginState();
  if (pending && pending.loginId) {
    try {
      await rpc("loginCancel", { loginId: pending.loginId }, 10);
    } catch {}
  }
  if (!silent && !disposed) bump();
}

function showLoginToast(botUrl) {
  dismissLoginToast();
  if (!toastSvc) return;
  const actions = [];
  if (botUrl) {
    actions.push({
      label: "Открыть Telegram",
      openUrl: botUrl,
      variant: "primary",
    });
  }
  actions.push({
    label: "Отмена",
    run: () => {
      void cancelLogin(false);
    },
    variant: "secondary",
  });
  try {
    loginToast = toastSvc.Show({
      title: "Вход в Arcmux",
      description: "Откройте Telegram-бота и подтвердите вход. Окно закроется автоматически.",
      icon: "enter",
      variant: "loading",
      duration: 600,
      persistent: true,
      actions,
    });
  } catch {
    loginToast = null;
  }
}

function finishLogin(token, status, message, snapshot) {
  if (token !== loginToken) return;
  loginToken += 1;
  clearLoginState();

  if (status === "signed_in") {
    if (snapshot && typeof snapshot === "object") {
      applySnapshot(snapshot);
    } else {
      void refreshBalance(true, false);
    }
    toastSuccess(
      "Вход в Arcmux выполнен",
      state.snapshot && state.snapshot.accountLabel
        ? "Аккаунт: " + state.snapshot.accountLabel
        : "Баланс и модели Arcmux доступны."
    );
  } else if (status === "cancelled") {
    toastInfo("Вход отменён", message || "Вход через Telegram не был подтверждён.");
  } else if (status === "expired") {
    toastError("Вход не завершён", message || "Срок действия ссылки истёк. Нажмите «Войти», чтобы получить новую.");
  } else if (status === "account_suspended") {
    toastError("Аккаунт Arcmux заблокирован", message || "Обратитесь в поддержку Arcmux.");
  } else if (status === "account_deleted") {
    toastError("Аккаунт Arcmux удалён", message || "Войдите в другой аккаунт или создайте новый.");
  } else {
    toastError("Ошибка входа в Arcmux", message || "Не удалось завершить вход.");
  }
  if (!disposed) bump();
}

async function pollLogin(start, token) {
  const startedAt = Date.now();
  let deadline = start && typeof start.expiresAt === "string" ? Date.parse(start.expiresAt) : Number(start && start.expiresAt);
  if (!Number.isFinite(deadline) || deadline <= 0) deadline = startedAt + 10 * 60 * 1000;

  while (!disposed && token === loginToken) {
    await sleep(2);
    if (disposed || token !== loginToken) return;

    let result;
    try {
      result = await rpc("loginPoll", { loginId: start.loginId }, 20);
    } catch (err) {
      if (disposed || token !== loginToken) return;
      finishLogin(token, "error", errText(err));
      return;
    }
    if (disposed || token !== loginToken) return;

    const status = result && result.status;
    if (!status || status === "pending") {
      if (Date.now() > deadline + 15000) {
        finishLogin(token, "expired", "Срок действия ссылки истёк. Нажмите «Войти», чтобы получить новую.");
        return;
      }
      continue;
    }
    if (status === "signed_in") {
      finishLogin(token, "signed_in", result.message, result.snapshot);
      return;
    }
    finishLogin(token, status, result && result.message, result && result.snapshot);
    return;
  }
}

async function startLogin() {
  if (state.loginPending) {
    toastInfo("Вход уже ожидает подтверждения", "Откройте Telegram-бота или отмените текущий вход.");
    return;
  }
  if (!state.booted) await boot();
  if (disposed) return;

  loginToken += 1;
  const token = loginToken;
  try {
    const start = await rpc("loginStart", {}, 20);
    if (disposed || token !== loginToken) {
      if (start && start.loginId) {
        try {
          await rpc("loginCancel", { loginId: start.loginId }, 10);
        } catch {}
      }
      return;
    }
    if (!start || !start.loginId) throw new Error("Сервер не вернул идентификатор входа");
    state.loginPending = {
      loginId: start.loginId,
      botUrl: start.botUrl || null,
      expiresAt: start.expiresAt || null,
    };
    bump();

    if (start.botUrl) {
      try {
        systemSvc?.OpenExternal?.(start.botUrl);
      } catch {}
    }
    showLoginToast(start.botUrl);
    void pollLogin(start, token);
  } catch (err) {
    if (token === loginToken) {
      clearLoginState();
      if (!disposed) bump();
    }
    toastError("Не удалось начать вход в Arcmux", errText(err));
  }
}

async function logout() {
  if (!dialogSvc || typeof dialogSvc.ConfirmAsync !== "function") return;
  let confirmed = false;
  try {
    confirmed = await dialogSvc.ConfirmAsync({
      title: "Выйти из Arcmux?",
      body: "Ключ доступа будет удалён с этого компьютера. Для доступа к балансу и моделям потребуется войти снова.",
      confirmLabel: "Выйти",
      cancelLabel: "Отмена",
      destructive: true,
    });
  } catch {
    return;
  }
  if (!confirmed || disposed) return;
  try {
    await cancelLogin(true);
    const result = await rpc("logout", {}, 20);
    if (disposed) return;
    if (result && result.snapshot) applySnapshot(result.snapshot);
    toastSuccess("Вы вышли из Arcmux", "Ключ доступа удалён с компьютера.");
  } catch (err) {
    toastError("Не удалось выйти из Arcmux", errText(err));
  }
}

async function syncModels() {
  if (state.syncing) return;
  if (dialogSvc && typeof dialogSvc.ConfirmAsync === "function") {
    let confirmed = false;
    try {
      confirmed = await dialogSvc.ConfirmAsync({
        title: "Синхронизировать модели Arcmux?",
        body: "Плагин пропишет native discovery для провайдеров ArcMux (arcmux, arcmux-chat, arcmux-anthropic) в opencode.json(c): baseURL, ключ и discovery-пути /v1/models/*. OpenCode сам загрузит модели, лимиты, цены и варианты усилий из каталога Arcmux. Другие провайдеры и настройки не изменяются.",
        confirmLabel: "Синхронизировать",
        cancelLabel: "Отмена",
      });
    } catch {
      return;
    }
    if (!confirmed || disposed) return;
  }
  state.syncing = true;
  bump();
  try {
    const result = await rpc("syncModels", {}, 120);
    if (disposed) return;
    if (result && result.ok === false) {
      toastError("Не удалось синхронизировать модели", result.message || "Ошибка синхронизации");
      return;
    }
    const total = result && Number.isFinite(result.totalModels) ? result.totalModels : 0;
    const added = result && Number.isFinite(result.added) ? result.added : 0;
    const updated = result && Number.isFinite(result.updated) ? result.updated : 0;
    const removed = result && Number.isFinite(result.removed) ? result.removed : 0;
    const warnings = result && Array.isArray(result.warnings) ? result.warnings : [];
    const details = [
      "моделей в каталоге: " + total,
      "добавлено: " + added,
      "обновлено: " + updated,
      "удалено: " + removed,
    ].join(", ");
    const description = warnings.length
      ? details + ". Предупреждения: " + warnings.slice(0, 3).join("; ") + (warnings.length > 3 ? "…" : "")
      : details + ". Конфиг: " + (result && result.configPath ? result.configPath : "opencode.json(c)");
    toastSuccess("Модели ArcMux настроены", description);
  } catch (err) {
    toastError("Не удалось синхронизировать модели", errText(err));
  } finally {
    state.syncing = false;
    if (!disposed) bump();
  }
}

async function updateSettings(patch, successTitle) {
  try {
    const result = await rpc("setSettings", patch, 20);
    if (disposed) return;
    if (result && result.snapshot) applySnapshot(result.snapshot);
    else bump();
    if (successTitle) toastSuccess(successTitle, result && result.settings ? "Интервал: " + formatInterval(result.settings.refreshIntervalSec) : undefined);
  } catch (err) {
    toastError("Не удалось сохранить настройки Arcmux", errText(err));
  }
}

async function chooseInterval() {
  if (!dialogSvc) return;
  const current = intervalSeconds();
  const options = INTERVAL_PRESETS.map((sec) => ({
    value: String(sec),
    label: formatInterval(sec),
    description: sec === current ? "Текущий интервал" : "Обновлять баланс каждые " + formatInterval(sec),
  }));
  options.push({ value: "custom", label: "Другое значение…", description: "Введите интервал вручную, например 45s или 5m" });

  let picked = null;
  try {
    picked = await dialogSvc.SelectAsync({
      title: "Интервал обновления баланса",
      body: "Как часто запрашивать баланс Arcmux. Сейчас: " + formatInterval(current) + ".",
      options,
      value: INTERVAL_PRESETS.includes(current) ? String(current) : "custom",
    });
  } catch {
    return;
  }
  if (!picked || disposed) return;

  let nextSec = null;
  if (picked === "custom") {
    let input = null;
    try {
      input = await dialogSvc.PromptAsync({
        title: "Свой интервал",
        body: "Введите интервал от " + MIN_INTERVAL_SEC + " с до " + formatInterval(MAX_INTERVAL_SEC) + " (например 45s, 5m, 2h).",
        initial: String(current) + "s",
        placeholder: "5m",
        confirmLabel: "Сохранить",
        cancelLabel: "Отмена",
      });
    } catch {
      return;
    }
    if (input === null || input === undefined || disposed) return;
    const parsed = parseInterval(input);
    if (parsed === null) {
      toastError("Неверный интервал", "Не удалось разобрать «" + input.trim() + "». Примеры: 45s, 5m, 2h.");
      return;
    }
    if (parsed < MIN_INTERVAL_SEC || parsed > MAX_INTERVAL_SEC) {
      toastError("Интервал вне диапазона", "Допустимо от " + MIN_INTERVAL_SEC + " секунд до " + formatInterval(MAX_INTERVAL_SEC) + ".");
      return;
    }
    nextSec = parsed;
  } else {
    nextSec = Number(picked);
    if (!Number.isFinite(nextSec) || nextSec < MIN_INTERVAL_SEC || nextSec > MAX_INTERVAL_SEC) return;
  }

  await updateSettings({ refreshIntervalSec: nextSec }, "Интервал обновления сохранён");
}

function currentNode(view, action, props, opts) {
  const options = opts || {};
  let node;
  if (typeof view.Handler === "function") {
    node = view.Handler(action);
  } else {
    node = action;
  }
  return ui.button(Object.assign({ onPress: node }, props, options.extra || {}));
}

function renderBottomStrip(view) {
  return view.Memo("arcmux-bottom-strip", state.version, () => {
    const snap = state.snapshot;
    if (snap && snap.homeVisible === false) return null;
    const info = statusInfo();
    const isLoggedIn = !!(snap && snap.loggedIn);
    const pending = !!state.loginPending;
    const clock = snap && snap.lastUpdatedAt ? formatClock(snap.lastUpdatedAt) : "";
    const account = snap && isLoggedIn && snap.accountLabel ? snap.accountLabel : "";
    const error = state.bootError || (snap && snap.error) || "";

    const children = [];
    const stripIcon = { size: 14 };
    if (info.tone === "warning") stripIcon.tone = "warning";
    else stripIcon.color = "icon-base";
    children.push(ui.icon(info.icon, stripIcon));
    children.push(ui.text(info.label, { size: 12, weight: "medium", color: info.tone === "warning" ? "status-warning" : "text-base", noWrap: true }));
    if (account) children.push(ui.text("· " + account, { size: 12, color: "text-weak", noWrap: true, truncate: true, maxW: 220 }));
    if (clock) children.push(ui.text("· обновлено " + clock, { size: 11, color: "text-weaker", noWrap: true }));
    if (pending) children.push(ui.text("· подтвердите вход в Telegram", { size: 11, color: "status-warning", noWrap: true }));

    children.push(ui.spacer({ grow: 1 }));

    children.push(currentNode(view, () => void refreshBalance(true, true), {
      text: "Обновить",
      icon: "refresh",
      variant: "ghost",
      size: "small",
      loading: state.manualRefreshing,
      disabled: state.manualRefreshing,
      help: "Обновить баланс сейчас" + (error && !state.manualRefreshing ? " · " + error : ""),
    }));
    children.push(currentNode(view, () => void chooseInterval(), {
      text: formatInterval(intervalSeconds()),
      icon: "clock",
      variant: "ghost",
      size: "small",
      help: "Интервал автоматического обновления (сейчас — нажмите, чтобы изменить)",
    }));

    if (pending) {
      children.push(currentNode(view, () => void cancelLogin(false), {
        text: "Отмена",
        icon: "close",
        variant: "ghost",
        size: "small",
        help: "Отменить вход через Telegram",
      }));
    } else if (isLoggedIn) {
      children.push(currentNode(view, () => void logout(), {
        text: "Выйти",
        icon: "arrow-right",
        variant: "ghost",
        size: "small",
        help: "Выйти из аккаунта Arcmux и удалить ключ",
      }));
    } else {
      children.push(currentNode(view, () => void startLogin(), {
        text: "Войти",
        icon: "enter",
        variant: "primary",
        size: "small",
        help: "Войти через Telegram-бота Arcmux",
      }));
    }

    return ui.col({ w: "full", fill: "surface-1", key: "arcmux-strip" }, [
      ui.divider({ color: "border-weak" }),
      ui.row({ w: "full", px: 12, py: 6, gap: 8, align: "center", justify: "start" }, children),
    ]);
  });
}

function renderSettings(view) {
  return view.Memo("arcmux-settings", state.version, () => {
    const snap = state.snapshot;
    const info = statusInfo();
    const isLoggedIn = !!(snap && snap.loggedIn);
    const pending = !!state.loginPending;
    const clock = snap && snap.lastUpdatedAt ? formatClock(snap.lastUpdatedAt) : "ещё не обновлялось";
    const details = [
      snap && snap.accountLabel ? "Аккаунт: " + snap.accountLabel : "",
      snap && snap.keyMasked ? "Ключ: " + snap.keyMasked : "",
      "Обновлено: " + clock,
    ].filter(Boolean).join(" · ");
    const problem = state.bootError || (snap && snap.error) || "";

    const rows = [];

    rows.push(ui.settingsRow(
      {
        id: "arcmux-balance",
        title: "Баланс Arcmux",
        description: (isLoggedIn ? info.label : "Вход не выполнен") + (problem ? " · " + problem : " · " + details),
      },
      currentNode(view, () => void refreshBalance(true, true), {
        text: state.manualRefreshing ? "Обновление…" : "Обновить",
        icon: "refresh",
        variant: "outline",
        size: "small",
        loading: state.manualRefreshing,
        disabled: state.manualRefreshing,
      })
    ));

    rows.push(ui.settingsRow(
      {
        id: "arcmux-account",
        title: "Аккаунт Arcmux",
        description: pending
          ? "Ожидается подтверждение входа в Telegram-боте. Откройте бота или отмените вход."
          : isLoggedIn
            ? "Вы вошли. Ключ хранится локально в конфигурации OpenCode."
            : "Войдите через Telegram-бота Arcmux — плагин сам создаст ключ доступа и сохранит его.",
      },
      pending
        ? currentNode(view, () => void cancelLogin(false), {
            text: "Отменить вход",
            icon: "close",
            variant: "outline",
            size: "small",
          })
        : isLoggedIn
          ? currentNode(view, () => void logout(), {
              text: "Выйти",
              icon: "arrow-right",
              variant: "outline",
              size: "small",
            })
          : currentNode(view, () => void startLogin(), {
              text: "Войти через Telegram",
              icon: "enter",
              variant: "primary",
              size: "small",
            })
    ));

    rows.push(ui.settingsRow(
      {
        id: "arcmux-interval",
        title: "Интервал обновления баланса",
        description: "Сейчас: каждые " + formatInterval(intervalSeconds()) + ". Минимум " + MIN_INTERVAL_SEC + " с, максимум 1 ч.",
      },
      currentNode(view, () => void chooseInterval(), {
        text: formatInterval(intervalSeconds()),
        icon: "clock",
        variant: "outline",
        size: "small",
      })
    ));

    rows.push(ui.settingsRow(
      {
        id: "arcmux-home-visibility",
        title: "Показывать баланс в интерфейсе",
        description: "Нижняя строка баланса в Desktop и строка статуса в TUI. Если выключить, меню в поле ввода, команды и настройки останутся доступны.",
      },
      ui.switch({
        checked: !(snap && snap.homeVisible === false),
        disabled: !state.booted,
        onChange: view.Handler((checked) => {
          const next = !!(checked && checked.checked);
          void updateSettings({ homeVisible: next }, next ? "Баланс Arcmux включён" : "Баланс Arcmux скрыт");
        }),
      })
    ));

    rows.push(ui.settingsRow(
      {
        id: "arcmux-models",
        title: "Модели Arcmux",
        description: "Ручная настройка native discovery текстовых провайдеров ArcMux и image-моделей (arcmux-images) в opencode.json(c) по каталогу с сайта. OpenCode сам загружает модели и цены; автоматической синхронизации нет.",
      },
      currentNode(view, () => void syncModels(), {
        text: state.syncing ? "Синхронизация…" : "Настроить модели",
        icon: "download",
        variant: "outline",
        size: "small",
        loading: state.syncing,
        disabled: state.syncing,
      })
    ));

    rows.push(ui.settingsRow(
      {
        id: "arcmux-discord",
        title: "Discord Rich Presence",
        description: "Показывать активность OpenCode в Discord (если модуль Discord включён в сборке плагина).",
      },
      ui.switch({
        checked: !!(snap && snap.discordEnabled),
        disabled: !state.booted,
        onChange: view.Handler((checked) => {
          const next = !!(checked && checked.checked);
          void updateSettings({ discordEnabled: next }, next ? "Discord Rich Presence включён" : "Discord Rich Presence выключен");
        }),
      })
    ));

    rows.push(ui.settingsRow({
      id: "arcmux-details",
      title: "Подробности",
      description: (details || "Аккаунт: —") + (problem ? " · Ошибка: " + problem : "") + " · Обновление раз в " + formatInterval(intervalSeconds()) + ". Ключ и сессия Arcmux хранятся локально, в opencode.json они не записываются.",
    }));

    const settingsIcon = { size: 18 };
    if (info.tone === "warning") settingsIcon.tone = "warning";
    else settingsIcon.color = "icon-base";

    const header = ui.col({ gap: 4 }, [
      ui.row({ gap: 8, align: "center" }, [
        ui.icon(info.icon, settingsIcon),
        ui.text("ArcMux", { size: 20, weight: "semibold", color: "text-strong" }),
      ]),
      ui.text("Баланс, вход через Telegram и native discovery моделей Arcmux для OpenCode.", { size: 13, color: "text-weak", wrap: true }),
    ]);

    return ui.col({ w: "full", px: 24, py: 16, gap: 16, align: "center", key: "arcmux-settings-page" }, [
      ui.col({ w: "full", maxW: 860, gap: 16 }, [header, ui.settingsList({}, rows)]),
    ]);
  });
}

module.exports = plugin.defineWindow((ctx) => {
  ctxRef = ctx;
  serverSvc = safeService(ctx, "Server");
  toastSvc = safeService(ctx, "Toast");
  dialogSvc = safeService(ctx, "Dialog");
  systemSvc = safeService(ctx, "System");

  try {
    ctx.Disposing.Connect(() => dispose());
  } catch {}

  contributions.push(ctx.AddSlot({
    id: "arcmux-bottom-strip",
    at: "window.bottom",
    order: 100,
    render: (view, props) => {
      void boot();
      return renderBottomStrip(view, props);
    },
  }));

  contributions.push(ctx.AddTitlebarItem({
    id: "arcmux-balance",
    alwaysInTitlebar: true,
    show: () => {
      void boot();
      if (state.snapshot && state.snapshot.homeVisible === false) return null;
      const info = statusInfo();
      return {
        label: info.label,
        title: info.title,
        icon: info.icon,
        busy: state.manualRefreshing || (state.loginPending ? true : false),
      };
    },
    run: () => {
      if (!state.snapshot && !state.booted) {
        void boot();
        return;
      }
      if (!state.snapshot || !state.snapshot.loggedIn) {
        if (!state.loginPending) void startLogin();
        return;
      }
      void refreshBalance(true, true);
    },
  }));

  contributions.push(ctx.AddComposerPill({
    id: "arcmux-composer-pill",
    order: 80,
    show: () => {
      void boot();
      const info = statusInfo();
      const snap = state.snapshot;
      const isLoggedIn = !!(snap && snap.loggedIn);
      const pending = !!state.loginPending;
      const rows = [];

      rows.push({
        id: "arcmux-refresh",
        label: state.manualRefreshing ? "Обновление баланса…" : "Обновить баланс",
        icon: "refresh",
        detail: isLoggedIn ? info.label : "Вход не выполнен",
        run: () => void refreshBalance(true, true),
      });
      rows.push({
        id: "arcmux-sync",
        label: state.syncing ? "Настройка моделей…" : "Настроить native discovery и image-модели",
        icon: "download",
        detail: "Ручное обновление провайдеров и image-моделей ArcMux в opencode.json(c)",
        run: () => void syncModels(),
      });
      rows.push({
        id: "arcmux-interval",
        label: "Интервал обновления: " + formatInterval(intervalSeconds()),
        icon: "clock",
        detail: "Изменить частоту запроса баланса",
        run: () => void chooseInterval(),
      });
      if (pending) {
        rows.push({
          id: "arcmux-login-cancel",
          label: "Отменить вход через Telegram",
          icon: "close",
          tone: "warning",
          detail: "Ожидается подтверждение в боте",
          run: () => void cancelLogin(false),
        });
      } else if (isLoggedIn) {
        rows.push({
          id: "arcmux-logout",
          label: "Выйти из Arcmux",
          icon: "arrow-right",
          detail: snap && snap.accountLabel ? "Аккаунт: " + snap.accountLabel : "Удалить ключ с компьютера",
          run: () => void logout(),
        });
      } else {
        rows.push({
          id: "arcmux-login",
          label: "Войти через Telegram",
          icon: "enter",
          tone: "accent",
          detail: "Откроется бот Arcmux — подтвердите вход",
          run: () => void startLogin(),
        });
      }
      const rowsWithDetails = rows;
      return {
        label: info.label,
        icon: info.icon,
        tone: info.tone === "warning" ? "warning" : isLoggedIn ? undefined : "accent",
        title: info.title + (snap && snap.error ? " · " + snap.error : "") + " · Интервал: " + formatInterval(intervalSeconds()),
        rows: rowsWithDetails,
      };
    },
    run: () => {
      if (!state.snapshot && !state.booted) {
        void boot();
        return;
      }
      if (state.snapshot && state.snapshot.loggedIn) void refreshBalance(true, true);
      else if (!state.loginPending) void startLogin();
    },
  }));

  contributions.push(ctx.AddCommand({
    id: "arcmux.refresh",
    title: "ArcMux: обновить баланс",
    description: "Запросить актуальный баланс Arcmux",
    keywords: "arcmux balance баланс quota квота",
    run: () => refreshBalance(true, true),
  }));

  contributions.push(ctx.AddCommand({
    id: "arcmux.login",
    title: "ArcMux: войти / отменить вход",
    description: "Войти в Arcmux через Telegram-бота или отменить текущий вход",
    keywords: "arcmux login вход войти telegram",
    run: () => {
      if (state.loginPending) return cancelLogin(false);
      return startLogin();
    },
  }));

  contributions.push(ctx.AddCommand({
    id: "arcmux.logout",
    title: "ArcMux: выйти из аккаунта",
    description: "Удалить сохранённый ключ Arcmux с компьютера",
    keywords: "arcmux logout выход выйти",
    enabled: () => !!(state.snapshot && state.snapshot.loggedIn),
    run: () => logout(),
  }));

  contributions.push(ctx.AddCommand({
    id: "arcmux.sync",
    title: "ArcMux: синхронизировать модели",
    description: "Вручную настроить native discovery провайдеров ArcMux в opencode.json(c) по каталогу сайта",
    keywords: "arcmux models модели sync синхронизация",
    run: () => syncModels(),
  }));

  contributions.push(ctx.AddCommand({
    id: "arcmux.interval",
    title: "ArcMux: интервал обновления баланса",
    description: "Выбрать, как часто обновлять баланс Arcmux",
    keywords: "arcmux interval интервал refresh",
    run: () => chooseInterval(),
  }));

  contributions.push(ctx.AddSettingsPage({
    id: "arcmux",
    title: "ArcMux",
    description: "Баланс Arcmux, вход через Telegram и native discovery моделей",
    icon: "window-analytics",
    entries: [
      { id: "arcmux-balance", title: "Баланс Arcmux", description: "Текущий баланс и обновление", keywords: "arcmux balance баланс квота quota" },
      { id: "arcmux-account", title: "Аккаунт Arcmux", description: "Вход и выход через Telegram", keywords: "arcmux login вход telegram аккаунт" },
      { id: "arcmux-interval", title: "Интервал обновления баланса", description: "Частота автоматического обновления", keywords: "arcmux interval интервал refresh обновление" },
      { id: "arcmux-home-visibility", title: "Показывать баланс в интерфейсе", description: "Строка баланса в Desktop и TUI", keywords: "arcmux home visible баланс строка" },
      { id: "arcmux-models", title: "Модели Arcmux", description: "Native discovery провайдеров и image-моделей ArcMux", keywords: "arcmux models модели sync синхронизация discovery image images" },
      { id: "arcmux-discord", title: "Discord Rich Presence", description: "Активность OpenCode в Discord", keywords: "arcmux discord presence" },
    ],
    render: (view, props) => {
      void boot();
      return renderSettings(view);
    },
    renderActions: (view) => view.Memo("arcmux-settings-actions", state.version, () =>
      ui.row({ gap: 8, align: "center" }, [
        currentNode(view, () => void refreshBalance(true, true), {
          text: state.manualRefreshing ? "Обновление…" : "Обновить",
          icon: "refresh",
          variant: "outline",
          size: "small",
          loading: state.manualRefreshing,
          disabled: state.manualRefreshing,
        }),
      ])
    ),
  }));

  void boot();
});

function safeService(ctx, name) {
  try {
    return ctx.GetService(name);
  } catch {
    try {
      return ctx.services && ctx.services[name];
    } catch {
      return null;
    }
  }
}

function dispose() {
  disposed = true;
  loginToken += 1;
  clearLoginState();
  if (timerHandle) {
    clearTimeout(timerHandle);
    timerHandle = null;
  }
  timerIntervalSec = 0;
}
