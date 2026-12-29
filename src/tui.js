import { Plugin } from "@opencode/plugin/tui";
import { Show, createSignal, getOwner, onCleanup } from "solid-js";
import { createComponent, createElement, effect, insert, setProp } from "@opentui/solid";
import { ArcmuxRpc } from "./rpc.js";
import {
  formatBalance,
  formatInterval,
  formatTimestamp,
  parseInterval,
  statusLineText,
} from "./format.js";
import { openUrl } from "./open-url.js";

const RPC_TIMEOUT_MS = 15_000;
const LOGIN_POLL_MS = 2_000;
const MIN_TIMER_MS = 5_000;
const TOAST_SHORT_MS = 5_000;
const TOAST_NORMAL_MS = 8_000;
const TOAST_LONG_MS = 20_000;

const INITIAL_SNAPSHOT = Object.freeze({
  ok: false,
  state: "loading",
  available: null,
  currency: "USD",
  error: null,
  loggedIn: false,
  authRequired: false,
  homeVisible: true,
  discordEnabled: true,
  refreshIntervalSec: 60,
  lastUpdatedAt: null,
  keyMasked: null,
  accountLabel: null,
});

const LOGIN_RESULT_MESSAGES = {
  cancelled: "Вход отменён.",
  expired: "Время ожидания входа истекло. Запустите /arcmux login снова.",
  account_suspended: "Аккаунт Arcmux приостановлен.",
  account_deleted: "Аккаунт Arcmux удалён.",
};

function rpcErrorMessage(error) {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String(error.message);
  }
  return String(error);
}

function callOptions(api) {
  const location = api.location ?? api.data?.location?.default?.();
  const options = { signal: AbortSignal.timeout(RPC_TIMEOUT_MS) };
  if (location) options.location = location;
  return options;
}

function rpcCall(api, method, input) {
  const client = api.client.rpc(ArcmuxRpc);
  return client[method](input, callOptions(api));
}

function failureMessage(error) {
  if (error && typeof error === "object" && "type" in error && error.type === "rpc.unavailable") {
    return "Серверный плагин Arcmux не загружен для этой папки. Добавьте путь к плагину в opencode.jsonc и перезапустите OpenCode.";
  }
  return rpcErrorMessage(error);
}

function toneColor(theme, tone) {
  const feedback = theme?.text?.feedback;
  const base = theme?.text?.base;
  switch (tone) {
    case "success":
      return feedback?.success?.base ?? base;
    case "warning":
      return feedback?.warning?.base ?? base;
    case "error":
      return feedback?.error?.base ?? base;
    case "muted":
      return theme?.text?.muted ?? base;
    default:
      return base;
  }
}

function stateLabel(snapshot) {
  if (!snapshot) return "Нет данных";
  if (snapshot.state === "loading") return "Загрузка…";
  if (snapshot.state === "logged_out") return "Вход не выполнен";
  if (snapshot.authRequired) return "Требуется вход (сессия истекла)";
  if (snapshot.state === "ok") return "Баланс доступен";
  return "Ошибка";
}

function formatStatusDetails(snapshot) {
  const s = snapshot ?? INITIAL_SNAPSHOT;
  const lines = [
    `Состояние: ${stateLabel(s)}`,
    `Баланс: ${s.available !== null && s.available !== undefined ? formatBalance(s.available, s.currency) : "—"}`,
    `Обновлён: ${formatTimestamp(s.lastUpdatedAt)}`,
    `Интервал обновления: ${formatInterval(s.refreshIntervalSec)} (${s.refreshIntervalSec} с)`,
    `Строка баланса: ${s.homeVisible ? "показана" : "скрыта"}`,
    `Discord Rich Presence: ${s.discordEnabled === false ? "выкл" : "вкл"}`,
    `Ключ API: ${s.keyMasked ?? "не сохранён"}`,
  ];
  if (s.accountLabel) lines.push(`Аккаунт: ${s.accountLabel}`);
  if (s.error) lines.push(`Ошибка: ${s.error}`);
  return lines.join("\n");
}

function formatSyncDetails(result) {
  const lines = [
    result.message || "Native discovery настроена.",
    "",
    `Моделей в каталоге Arcmux: ${result.totalModels}`,
    `Статистика: добавлено ${result.added}, обновлено ${result.updated}, удалено ${result.removed}, пропущено ${result.skipped}`,
  ];
  if (Array.isArray(result.providers) && result.providers.length > 0) {
    lines.push("", "Провайдеры:");
    for (const provider of result.providers) {
      lines.push(`• ${provider.id}: ${provider.modelCount}`);
    }
  }
  if (result.configPath) lines.push("", `Конфигурация: ${result.configPath}`);
  if (result.keyCreated) lines.push("Создан новый ключ API и сохранён в настройках плагина.");
  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    lines.push("", "Предупреждения:");
    for (const warning of result.warnings) lines.push(`• ${warning}`);
  }
  return lines.join("\n");
}

function StatusLine(props) {
  const view = () => statusLineText(props.snapshot());
  const box = createElement("box");
  setProp(box, "flexDirection", "row");
  setProp(box, "justifyContent", "flex-end");
  setProp(box, "flexGrow", 1000);
  setProp(box, "flexShrink", 1);
  setProp(box, "minWidth", 0);
  setProp(box, "overflow", "hidden");

  const text = createElement("text");
  setProp(text, "wrapMode", "none");
  setProp(text, "flexShrink", 0);
  setProp(text, "selectable", false);
  insert(text, () => view().text);
  effect((previous) => setProp(text, "fg", toneColor(props.api.theme, view().tone), previous));

  insert(box, text);
  return box;
}

function StatusLineSlot(props) {
  return createComponent(Show, {
    get when() {
      const snapshot = props.snapshot();
      return Boolean(snapshot) && snapshot.homeVisible !== false;
    },
    get children() {
      return createComponent(StatusLine, { api: props.api, snapshot: props.snapshot });
    },
  });
}

export const plugin = Plugin.define({
  id: "opencode-arcmux",
  setup(api) {
    const [snapshot, setSnapshot] = createSignal(INITIAL_SNAPSHOT);
    let disposeMount = null;
    let generation = 0;
    let appOwner;

    const disposePrompt = api.ui.slot({
      append: "prompt.footer.status",
      render: (props) =>
        createComponent(Show, {
          get when() {
            return Boolean(props.sessionID);
          },
          get children() {
            return createComponent(StatusLineSlot, {
              api,
              snapshot,
            });
          },
        }),
    });

    const disposeHome = api.ui.slot({
      append: "home.footer.status",
      render: () =>
        createComponent(StatusLineSlot, {
          api,
          snapshot,
        }),
    });

    const disposeApp = api.ui.slot({
      append: "app",
      render: () => {
        disposeMount?.();
        const owner = getOwner() ?? undefined;
        appOwner = owner;

        const myGen = ++generation;
        let disposed = false;
        let refreshTimer = null;
        let refreshPromise = null;
        let syncing = false;
        let loginSeq = 0;
        let loginTimer = null;
        let activeLogin = null;

        function toast(variant, title, message, duration = TOAST_NORMAL_MS) {
          if (disposed) return;
          api.ui.toast.show({ variant, title, message, duration });
        }

        function runSafely(action) {
          Promise.resolve()
            .then(action)
            .catch((error) => {
              toast("error", "Arcmux", failureMessage(error), TOAST_NORMAL_MS);
            });
        }

        function rpc(method, input) {
          return rpcCall(api, method, input);
        }

        function applySnapshot(next) {
          if (disposed || myGen !== generation || !next) return;
          setSnapshot(next);
        }

        function applySettingsResult(result) {
          if (result?.snapshot) applySnapshot(result.snapshot);
        }

        function refreshNow(force = false) {
          if (disposed || myGen !== generation) return Promise.resolve(snapshot());
          if (refreshPromise) return refreshPromise;
          refreshPromise = (async () => {
            try {
              const next = await rpc("refresh", { force: force === true });
              if (!disposed && myGen === generation) applySnapshot(next);
              return next;
            } catch (error) {
              if (!disposed && myGen === generation) {
                setSnapshot((previous) => ({
                  ...previous,
                  ok: false,
                  state: "error",
                  error: failureMessage(error),
                  authRequired: false,
                }));
              }
              return snapshot();
            } finally {
              refreshPromise = null;
            }
          })();
          return refreshPromise;
        }

        function intervalMs() {
          const seconds = snapshot().refreshIntervalSec;
          const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 60;
          return Math.max(MIN_TIMER_MS, safe * 1000);
        }

        function clearRefreshTimer() {
          if (refreshTimer) {
            clearTimeout(refreshTimer);
            refreshTimer = null;
          }
        }

        function scheduleNext(delayMs) {
          clearRefreshTimer();
          if (disposed) return;
          refreshTimer = setTimeout(() => {
            refreshTimer = null;
            if (disposed) return;
            void refreshNow(false).then(() => {
              if (!disposed) scheduleNext();
            });
          }, delayMs ?? intervalMs());
        }

        function reschedule() {
          scheduleNext(intervalMs());
        }

        function stopLoginPolling(cancelRemote) {
          loginSeq += 1;
          if (loginTimer) {
            clearTimeout(loginTimer);
            loginTimer = null;
          }
          const previous = activeLogin;
          activeLogin = null;
          if (cancelRemote && previous) {
            void rpc("loginCancel", { loginId: previous.loginId }).catch(() => {});
          }
        }

        function scheduleLoginPoll(seq, delay) {
          if (disposed || seq !== loginSeq) return;
          loginTimer = setTimeout(() => {
            loginTimer = null;
            void pollLogin(seq);
          }, delay);
        }

        async function pollLogin(seq) {
          if (disposed || seq !== loginSeq) return;
          const current = activeLogin;
          if (!current) return;
          if (Number.isFinite(current.expiresAtMs) && Date.now() >= current.expiresAtMs) {
            activeLogin = null;
            toast("warning", "Вход в Arcmux", LOGIN_RESULT_MESSAGES.expired, TOAST_LONG_MS);
            return;
          }

          let result;
          try {
            result = await rpc("loginPoll", { loginId: current.loginId });
          } catch (error) {
            if (disposed || seq !== loginSeq) return;
            current.failures += 1;
            if (current.failures >= 2) {
              activeLogin = null;
              toast(
                "error",
                "Ошибка входа в Arcmux",
                `Не удалось проверить статус входа: ${failureMessage(error)}`,
                TOAST_NORMAL_MS,
              );
              return;
            }
            scheduleLoginPoll(seq, LOGIN_POLL_MS);
            return;
          }
          if (disposed || seq !== loginSeq) return;
          current.failures = 0;

          const status = result?.status;
          if (status === "pending") {
            scheduleLoginPoll(seq, LOGIN_POLL_MS);
            return;
          }

          activeLogin = null;
          if (status === "signed_in") {
            if (result.snapshot) {
              if (myGen === generation) applySnapshot(result.snapshot);
            }
            const fresh = result.snapshot ?? snapshot();
            if (fresh.state === "error") {
              toast(
                "warning",
                "Вход в Arcmux выполнен",
                `Вход выполнен, но баланс не получен: ${fresh.error ?? "неизвестная ошибка"}`,
                TOAST_NORMAL_MS,
              );
            } else {
              const balance =
                fresh.available !== null && fresh.available !== undefined
                  ? ` Баланс: ${formatBalance(fresh.available, fresh.currency)}`
                  : "";
              toast("success", "Вход в Arcmux выполнен", `Вы вошли в Arcmux.${balance}`, TOAST_NORMAL_MS);
            }
            reschedule();
            return;
          }

          if (status === "error") {
            toast(
              "error",
              "Ошибка входа в Arcmux",
              result.message || "Не удалось войти в Arcmux.",
              TOAST_NORMAL_MS,
            );
            return;
          }
          toast(
            "warning",
            "Вход в Arcmux",
            result.message ?? LOGIN_RESULT_MESSAGES[status] ?? "Вход не выполнен.",
            TOAST_LONG_MS,
          );
        }

        async function doLogin() {
          stopLoginPolling(true);
          const seq = loginSeq;
          let started;
          try {
            started = await rpc("loginStart", {});
          } catch (error) {
            if (!disposed && seq === loginSeq) {
              toast(
                "error",
                "Не удалось начать вход в Arcmux",
                failureMessage(error),
                TOAST_NORMAL_MS,
              );
            }
            return;
          }
          if (disposed || seq !== loginSeq) {
            void rpc("loginCancel", { loginId: started.loginId }).catch(() => {});
            return;
          }
          const expiresAtMs = Date.parse(started.expiresAt);
          activeLogin = {
            loginId: started.loginId,
            expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : NaN,
            failures: 0,
          };
          const opened = openUrl(started.botUrl);
          api.ui.toast.show({
            variant: "info",
            title: "Вход в Arcmux",
            message:
              `${opened ? "Открываем Telegram… " : ""}Перейдите по ссылке и подтвердите вход в боте: ${started.botUrl}\nОжидаем подтверждение…`,
            duration: TOAST_LONG_MS,
          });
          scheduleLoginPoll(seq, LOGIN_POLL_MS);
        }

        async function doStatus() {
          await api.ui.dialog.alert({
            title: "Arcmux — статус",
            message: formatStatusDetails(snapshot()),
          });
        }

        async function doRefresh() {
          const result = await refreshNow(true);
          if (disposed) return;
          if (result.state === "ok" && result.available !== null && result.available !== undefined) {
            toast(
              "success",
              "Баланс Arcmux",
              `Баланс обновлён: ${formatBalance(result.available, result.currency)}`,
              TOAST_SHORT_MS,
            );
          } else if (result.authRequired) {
            toast(
              "warning",
              "Баланс Arcmux",
              result.error ?? "Сессия истекла — выполните /arcmux login.",
              TOAST_NORMAL_MS,
            );
          } else if (result.state === "logged_out") {
            toast("info", "Баланс Arcmux", "Вы не вошли в Arcmux. Выполните /arcmux login.", TOAST_SHORT_MS);
          } else {
            toast("error", "Баланс Arcmux", result.error ?? "Не удалось получить баланс.", TOAST_NORMAL_MS);
          }
          reschedule();
        }

        async function doSync() {
          if (syncing) {
            toast("info", "Синхронизация моделей Arcmux", "Синхронизация уже выполняется.");
            return;
          }
          syncing = true;
          let result;
          try {
            result = await rpc("syncModels", {});
          } catch (error) {
            if (!disposed) {
              toast(
                "error",
                "Синхронизация моделей Arcmux",
                failureMessage(error),
                TOAST_NORMAL_MS,
              );
            }
            return;
          } finally {
            syncing = false;
          }
          if (disposed) return;
          if (!result.ok) {
            toast(
              "error",
              "Синхронизация моделей Arcmux",
              result.message || "Не удалось синхронизировать модели.",
              TOAST_NORMAL_MS,
            );
            return;
          }
          const summary =
            `Native discovery настроена: ${result.totalModels} моделей в каталоге ` +
            `(добавлено ${result.added}, обновлено ${result.updated}, удалено ${result.removed}` +
            `${result.skipped ? `, пропущено ${result.skipped}` : ""}).`;
          toast("success", "Синхронизация моделей Arcmux", summary, TOAST_SHORT_MS);
          await api.ui.dialog.alert({
            title: "Синхронизация моделей Arcmux",
            message: formatSyncDetails(result),
          });
          void refreshNow(false);
        }

        async function doInterval(rawArgument) {
          let input = typeof rawArgument === "string" ? rawArgument.trim() : "";
          if (!input) {
            const answer = await api.ui.dialog.prompt({
              title: "Интервал обновления Arcmux",
              description: "В секундах (10–3600) или 30s, 5m, 1h",
              value: String(snapshot().refreshIntervalSec),
            });
            if (answer === undefined) return;
            input = answer.trim();
          }
          let seconds;
          try {
            seconds = parseInterval(input);
          } catch (error) {
            toast(
              "warning",
              "Интервал обновления Arcmux",
              error instanceof Error ? error.message : String(error),
              TOAST_NORMAL_MS,
            );
            return;
          }
          try {
            const result = await rpc("setSettings", { refreshIntervalSec: seconds });
            applySettingsResult(result);
            if (!disposed) reschedule();
            toast(
              "success",
              "Интервал обновления Arcmux",
              `Баланс будет обновляться каждые ${formatInterval(seconds)} (${seconds} с).`,
              TOAST_SHORT_MS,
            );
          } catch (error) {
            if (!disposed) {
              toast("error", "Интервал обновления Arcmux", failureMessage(error), TOAST_NORMAL_MS);
            }
          }
        }

        async function doToggleHome(rawArgument) {
          const argument = typeof rawArgument === "string" ? rawArgument.trim().toLowerCase() : "";
          let next;
          if (argument) {
            if (["on", "вкл", "включить", "true", "1"].includes(argument)) next = true;
            else if (["off", "выкл", "выключить", "false", "0"].includes(argument)) next = false;
            else {
              toast(
                "warning",
                "Показ баланса",
                "Используйте: /arcmux home on или /arcmux home off.",
                TOAST_NORMAL_MS,
              );
              return;
            }
          } else {
            next = !snapshot().homeVisible;
          }
          try {
            const result = await rpc("setSettings", { homeVisible: next });
            applySettingsResult(result);
            toast(
              "success",
              "Баланс Arcmux",
              next
                ? "Баланс снова показывается в статусной строке."
                : "Баланс скрыт из статусной строки.",
              TOAST_SHORT_MS,
            );
          } catch (error) {
            if (!disposed) {
              toast("error", "Баланс Arcmux", failureMessage(error), TOAST_NORMAL_MS);
            }
          }
        }

        async function doDiscord(rawArgument) {
          const argument = typeof rawArgument === "string" ? rawArgument.trim().toLowerCase() : "";
          let next;
          if (argument) {
            if (["on", "вкл", "включить", "true", "1"].includes(argument)) next = true;
            else if (["off", "выкл", "выключить", "false", "0"].includes(argument)) next = false;
            else {
              toast(
                "warning",
                "Discord Rich Presence",
                "Используйте: /arcmux discord on или /arcmux discord off.",
                TOAST_NORMAL_MS,
              );
              return;
            }
          } else {
            next = snapshot().discordEnabled === false;
          }
          try {
            const result = await rpc("setSettings", { discordEnabled: next });
            applySettingsResult(result);
            toast(
              "success",
              "Discord Rich Presence",
              next ? "Discord Rich Presence включён." : "Discord Rich Presence выключен.",
              TOAST_SHORT_MS,
            );
          } catch (error) {
            if (!disposed) {
              toast("error", "Discord Rich Presence", failureMessage(error), TOAST_NORMAL_MS);
            }
          }
        }

        async function doLogout() {
          let confirmed;
          try {
            confirmed = await api.ui.dialog.confirm({
              title: "Выйти из Arcmux?",
              message: "Сессия Arcmux будет удалена. Ключ API и настройки сохранятся.",
              label: { confirm: "Выйти", cancel: "Отмена" },
            });
          } catch {
            return;
          }
          if (!confirmed) return;
          stopLoginPolling(true);
          try {
            const result = await rpc("logout", {});
            applySettingsResult(result);
            if (!disposed) reschedule();
            toast("success", "Выход из Arcmux", "Сессия Arcmux удалена.", TOAST_SHORT_MS);
          } catch (error) {
            if (!disposed) {
              toast("error", "Выход из Arcmux", failureMessage(error), TOAST_NORMAL_MS);
            }
          }
        }

        async function openMenu() {
          const choice = await api.ui.dialog.select({
            title: "Arcmux",
            placeholder: "Выберите действие",
            options: [
              { title: "Баланс и статус", value: "status" },
              { title: "Войти через Telegram", value: "login" },
              { title: "Обновить баланс", value: "refresh" },
              { title: "Синхронизировать модели", value: "sync" },
              { title: "Интервал обновления", value: "interval" },
              { title: "Показать/скрыть баланс", value: "toggle" },
              {
                title:
                  snapshot().discordEnabled === false
                    ? "Включить Discord Rich Presence"
                    : "Выключить Discord Rich Presence",
                value: "discord",
              },
              { title: "Выйти", value: "logout" },
            ],
          });
          if (!choice || disposed) return;
          switch (choice) {
            case "status":
              await doStatus();
              break;
            case "login":
              await doLogin();
              break;
            case "refresh":
              await doRefresh();
              break;
            case "sync":
              await doSync();
              break;
            case "interval":
              await doInterval("");
              break;
            case "toggle":
              await doToggleHome("");
              break;
            case "discord":
              await doDiscord("");
              break;
            case "logout":
              await doLogout();
              break;
            default:
              break;
          }
        }

        async function handleArcmuxCommand(argument) {
          const trimmed = typeof argument === "string" ? argument.trim() : "";
          if (!trimmed) {
            await openMenu();
            return;
          }
          const [first, ...restParts] = trimmed.split(/\s+/);
          const subcommand = first.toLowerCase();
          const rest = restParts.join(" ");
          switch (subcommand) {
            case "login":
            case "войти":
              await doLogin();
              break;
            case "sync":
            case "синхронизировать":
              await doSync();
              break;
            case "refresh":
            case "обновить":
              await doRefresh();
              break;
            case "interval":
            case "интервал":
              await doInterval(rest);
              break;
            case "home":
            case "баланс":
              await doToggleHome(rest);
              break;
            case "discord":
            case "дискорд":
              await doDiscord(rest);
              break;
            case "status":
            case "статус":
              await doStatus();
              break;
            case "logout":
            case "выйти":
              await doLogout();
              break;
            case "menu":
            case "меню":
              await openMenu();
              break;
            default:
              toast(
                "warning",
                "Arcmux",
                "Неизвестная команда. Доступно: /arcmux login, refresh, sync, interval, home, discord, status, logout.",
                TOAST_NORMAL_MS,
              );
              break;
          }
        }

        const typedCommands = {
          arcmux: handleArcmuxCommand,
          arcmux_login: () => doLogin(),
          arcmux_sync: () => doSync(),
          arcmux_refresh: () => doRefresh(),
          arcmux_interval: (argument) => doInterval(argument),
          arcmux_home: (argument) => doToggleHome(argument),
          arcmux_discord: (argument) => doDiscord(argument),
          arcmux_status: () => doStatus(),
          arcmux_logout: () => doLogout(),
        };

        api.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "arcmux.menu",
              title: "Arcmux: меню",
              group: "Arcmux",
              palette: true,
              slash: { name: "arcmux", arguments: true },
              run: () => runSafely(() => handleArcmuxCommand("")),
            },
            {
              id: "arcmux.login",
              title: "Arcmux: войти через Telegram",
              group: "Arcmux",
              palette: true,
              slash: { name: "arcmux_login" },
              run: () => runSafely(() => doLogin()),
            },
            {
              id: "arcmux.sync",
              title: "Arcmux: синхронизировать модели",
              group: "Arcmux",
              palette: true,
              slash: { name: "arcmux_sync" },
              run: () => runSafely(() => doSync()),
            },
            {
              id: "arcmux.refresh",
              title: "Arcmux: обновить баланс",
              group: "Arcmux",
              palette: true,
              slash: { name: "arcmux_refresh" },
              run: () => runSafely(() => doRefresh()),
            },
            {
              id: "arcmux.interval",
              title: "Arcmux: интервал обновления",
              group: "Arcmux",
              palette: true,
              slash: { name: "arcmux_interval" },
              run: () => runSafely(() => doInterval("")),
            },
            {
              id: "arcmux.toggle",
              title: "Arcmux: показать/скрыть баланс",
              group: "Arcmux",
              palette: true,
              slash: { name: "arcmux_home" },
              run: () => runSafely(() => doToggleHome("")),
            },
            {
              id: "arcmux.discord",
              title: "Arcmux: Discord Rich Presence",
              group: "Arcmux",
              palette: true,
              slash: { name: "arcmux_discord" },
              run: () => runSafely(() => doDiscord("")),
            },
            {
              id: "arcmux.status",
              title: "Arcmux: статус",
              group: "Arcmux",
              palette: true,
              slash: { name: "arcmux_status" },
              run: () => runSafely(() => doStatus()),
            },
            {
              id: "arcmux.logout",
              title: "Arcmux: выйти",
              group: "Arcmux",
              palette: true,
              slash: { name: "arcmux_logout" },
              run: () => runSafely(() => doLogout()),
            },
          ],
        }));

        api.keymap.layer(() => ({
          priority: 1,
          commands: [
            {
              bind: "return",
              run: () => {
                const editor = api.renderer.currentFocusedEditor;
                if (!editor) return false;
                const trimmed = (editor.plainText ?? "").trim();
                if (!trimmed.startsWith("/")) return false;
                const name = trimmed.slice(1).split(/\s/, 1)[0] ?? "";
                if (!Object.hasOwn(typedCommands, name)) return false;
                editor.clear();
                const argument = trimmed.slice(1 + name.length).trim();
                runSafely(() => typedCommands[name](argument));
                return true;
              },
            },
          ],
        }));

        const boot = async () => {
          await refreshNow(false);
          if (!disposed) {
            if (myGen === generation) scheduleNext();
          }
        };
        void boot();

        const dispose = () => {
          if (disposed) return;
          disposed = true;
          if (myGen === generation) generation += 1;
          clearRefreshTimer();
          stopLoginPolling(true);
          if (disposeMount === dispose) disposeMount = null;
          if (appOwner === owner) appOwner = undefined;
        };
        disposeMount = dispose;
        onCleanup(dispose);
        return null;
      },
    });

    return () => {
      disposeMount?.();
      disposeApp();
      disposePrompt();
      disposeHome();
    };
  },
});

export default plugin;
