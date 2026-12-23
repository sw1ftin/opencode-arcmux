import { isValidIntervalSec, MAX_INTERVAL_SEC, MIN_INTERVAL_SEC, RPC_ID } from "./format.js";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function issue(message, path) {
  return path ? { message, path: path.split(".") } : { message };
}

function makeSchema(label, validate) {
  return {
    "~standard": {
      version: 1,
      vendor: "opencode-arcmux",
      validate(value) {
        try {
          return validate(value);
        } catch (err) {
          const message = err instanceof Error ? err.message : `${label}: некорректные данные`;
          return { issues: [issue(message)] };
        }
      },
    },
  };
}

function inputSchema(validateInput, label) {
  return makeSchema(label, (value) => {
    if (value === undefined || value === null) return validateInput({});
    if (!isRecord(value)) return { issues: [issue("Ожидается объект параметров.")] };
    return validateInput(value);
  });
}

function outputSchema(validateOutput, label) {
  return makeSchema(label, (value) => {
    const problem = validateOutput(value);
    if (problem) return { issues: [issue(problem)] };
    return { value };
  });
}

function emptyInput() {
  return { value: {} };
}

function validateLoginIdInput(value) {
  if (typeof value.loginId !== "string" || !value.loginId.trim()) {
    return { issues: [issue("Не указан идентификатор входа (loginId).", "loginId")] };
  }
  return { value: { loginId: value.loginId.trim() } };
}

function validateRefreshInput(value) {
  if (value.force !== undefined && typeof value.force !== "boolean") {
    return { issues: [issue("Параметр force должен быть логическим.", "force")] };
  }
  return { value: { force: value.force === true } };
}

function validateSetSettingsInput(value) {
  const out = {};
  if (value.refreshIntervalSec !== undefined) {
    if (!isValidIntervalSec(value.refreshIntervalSec)) {
      return {
        issues: [
          issue(
            `Интервал должен быть целым числом от ${MIN_INTERVAL_SEC} до ${MAX_INTERVAL_SEC} секунд.`,
            "refreshIntervalSec",
          ),
        ],
      };
    }
    out.refreshIntervalSec = value.refreshIntervalSec;
  }
  if (value.homeVisible !== undefined) {
    if (typeof value.homeVisible !== "boolean") {
      return { issues: [issue("Параметр homeVisible должен быть логическим.", "homeVisible")] };
    }
    out.homeVisible = value.homeVisible;
  }
  if (value.discordEnabled !== undefined) {
    if (typeof value.discordEnabled !== "boolean") {
      return { issues: [issue("Параметр discordEnabled должен быть логическим.", "discordEnabled")] };
    }
    out.discordEnabled = value.discordEnabled;
  }
  return { value: out };
}

const STATUS_STATES = new Set(["ok", "logged_out", "error", "loading"]);
const LOGIN_STATUSES = new Set([
  "pending",
  "signed_in",
  "cancelled",
  "expired",
  "account_suspended",
  "account_deleted",
  "error",
]);

function statusProblem(value) {
  if (!isRecord(value)) return "Некорректный статус Arcmux.";
  if (typeof value.ok !== "boolean") return "Некорректный статус Arcmux: ok.";
  if (typeof value.state !== "string" || !STATUS_STATES.has(value.state)) return "Некорректный статус Arcmux: state.";
  if (typeof value.loggedIn !== "boolean") return "Некорректный статус Arcmux: loggedIn.";
  if (typeof value.homeVisible !== "boolean") return "Некорректный статус Arcmux: homeVisible.";
  if (typeof value.discordEnabled !== "boolean") return "Некорректный статус Arcmux: discordEnabled.";
  if (typeof value.refreshIntervalSec !== "number") return "Некорректный статус Arcmux: refreshIntervalSec.";
  if (!(typeof value.available === "string" || value.available === null)) {
    return "Некорректный статус Arcmux: available.";
  }
  if (typeof value.currency !== "string") return "Некорректный статус Arcmux: currency.";
  if (!(typeof value.error === "string" || value.error === null)) return "Некорректный статус Arcmux: error.";
  if (typeof value.authRequired !== "boolean") return "Некорректный статус Arcmux: authRequired.";
  if (!(typeof value.lastUpdatedAt === "number" || value.lastUpdatedAt === null)) {
    return "Некорректный статус Arcmux: lastUpdatedAt.";
  }
  if (!(typeof value.keyMasked === "string" || value.keyMasked === null)) {
    return "Некорректный статус Arcmux: keyMasked.";
  }
  if (!(typeof value.accountLabel === "string" || value.accountLabel === null)) {
    return "Некорректный статус Arcmux: accountLabel.";
  }
  return null;
}

function validateSettingsOutput(value) {
  if (!isRecord(value)) return "Некорректный ответ настроек Arcmux.";
  if (!isRecord(value.settings)) return "Некорректные настройки Arcmux.";
  if (!isValidIntervalSec(value.settings.refreshIntervalSec)) return "Некорректный интервал обновления.";
  if (typeof value.settings.homeVisible !== "boolean") return "Некорректная настройка homeVisible.";
  if (typeof value.settings.discordEnabled !== "boolean") return "Некорректная настройка discordEnabled.";
  const problem = statusProblem(value.snapshot);
  if (problem) return problem;
  return null;
}

function validateLoginPollOutput(value) {
  if (!isRecord(value)) return "Некорректный ответ проверки входа.";
  if (typeof value.status !== "string" || !LOGIN_STATUSES.has(value.status)) {
    return "Некорректный статус проверки входа.";
  }
  if (value.message !== undefined && typeof value.message !== "string") {
    return "Некорректное сообщение проверки входа.";
  }
  if (value.snapshot !== undefined) {
    const problem = statusProblem(value.snapshot);
    if (problem) return problem;
  }
  return null;
}

function validateSyncOutput(value) {
  if (!isRecord(value)) return "Некорректный ответ синхронизации.";
  if (typeof value.ok !== "boolean") return "Некорректный ответ синхронизации: ok.";
  if (typeof value.message !== "string") return "Некорректный ответ синхронизации: message.";
  for (const key of ["totalModels", "added", "updated", "removed", "skipped"]) {
    if (typeof value[key] !== "number") return `Некорректный ответ синхронизации: ${key}.`;
  }
  if (!Array.isArray(value.warnings) || value.warnings.some((item) => typeof item !== "string")) {
    return "Некорректный ответ синхронизации: warnings.";
  }
  if (value.providers !== undefined) {
    if (!Array.isArray(value.providers)) return "Некорректный ответ синхронизации: providers.";
    for (const provider of value.providers) {
      if (!isRecord(provider) || typeof provider.id !== "string" || typeof provider.modelCount !== "number") {
        return "Некорректный ответ синхронизации: providers.";
      }
    }
  }
  if (value.keyCreated !== undefined && typeof value.keyCreated !== "boolean") {
    return "Некорректный ответ синхронизации: keyCreated.";
  }
  if (value.configPath !== undefined && typeof value.configPath !== "string") {
    return "Некорректный ответ синхронизации: configPath.";
  }
  return null;
}

export const ArcmuxRpc = {
  id: RPC_ID,
  methods: {
    status: {
      input: inputSchema(emptyInput, "status input"),
      output: outputSchema(statusProblem, "status output"),
    },
    refresh: {
      input: inputSchema(validateRefreshInput, "refresh input"),
      output: outputSchema(statusProblem, "refresh output"),
    },
    loginStart: {
      input: inputSchema(emptyInput, "loginStart input"),
      output: outputSchema((value) => {
        if (!isRecord(value)) return "Некорректный ответ начала входа.";
        if (typeof value.loginId !== "string" || !value.loginId) return "Некорректный ответ начала входа: loginId.";
        if (typeof value.botUrl !== "string" || !value.botUrl) return "Некорректный ответ начала входа: botUrl.";
        if (typeof value.expiresAt !== "string" || !value.expiresAt) return "Некорректный ответ начала входа: expiresAt.";
        return null;
      }, "loginStart output"),
    },
    loginPoll: {
      input: inputSchema(validateLoginIdInput, "loginPoll input"),
      output: outputSchema(validateLoginPollOutput, "loginPoll output"),
    },
    loginCancel: {
      input: inputSchema(validateLoginIdInput, "loginCancel input"),
      output: outputSchema((value) => {
        if (!isRecord(value) || value.ok !== true) return "Некорректный ответ отмены входа.";
        return null;
      }, "loginCancel output"),
    },
    logout: {
      input: inputSchema(emptyInput, "logout input"),
      output: outputSchema((value) => {
        if (!isRecord(value) || value.ok !== true) return "Некорректный ответ выхода.";
        return statusProblem(value.snapshot) ?? null;
      }, "logout output"),
    },
    syncModels: {
      input: inputSchema(emptyInput, "syncModels input"),
      output: outputSchema(validateSyncOutput, "syncModels output"),
    },
    getSettings: {
      input: inputSchema(emptyInput, "getSettings input"),
      output: outputSchema(validateSettingsOutput, "getSettings output"),
    },
    setSettings: {
      input: inputSchema(validateSetSettingsInput, "setSettings input"),
      output: outputSchema(validateSettingsOutput, "setSettings output"),
    },
  },
  events: {},
};

export default ArcmuxRpc;
