export const PLUGIN_ID = "opencode-arcmux";
export const RPC_ID = "opencode-arcmux";

export const DEFAULT_INTERVAL_SEC = 60;
export const MIN_INTERVAL_SEC = 10;
export const MAX_INTERVAL_SEC = 3600;
export const DEFAULT_CURRENCY = "USD";

const INTERVAL_RANGE_ERROR = "Интервал должен быть от 10 до 3600 секунд (от 10s до 1h). Для примера: 60, 30s, 5m, 1h.";
const INTERVAL_FORMAT_ERROR = "Укажите интервал целым числом секунд (10–3600) или в формате 30s, 5m, 1h.";

export function parseInterval(input) {
  if (typeof input === "number") {
    if (!Number.isInteger(input) || input < MIN_INTERVAL_SEC || input > MAX_INTERVAL_SEC) {
      throw new Error(INTERVAL_RANGE_ERROR);
    }
    return input;
  }
  if (typeof input !== "string") throw new Error(INTERVAL_FORMAT_ERROR);
  const match = /^\s*(\d+)\s*([smh])?\s*$/i.exec(input);
  if (!match) throw new Error(INTERVAL_FORMAT_ERROR);
  const amount = Number.parseInt(match[1], 10);
  const unit = (match[2] ?? "s").toLowerCase();
  const multiplier = unit === "h" ? 3600 : unit === "m" ? 60 : 1;
  const seconds = amount * multiplier;
  if (!Number.isInteger(seconds) || seconds < MIN_INTERVAL_SEC || seconds > MAX_INTERVAL_SEC) {
    throw new Error(INTERVAL_RANGE_ERROR);
  }
  return seconds;
}

export function isValidIntervalSec(value) {
  return Number.isInteger(value) && value >= MIN_INTERVAL_SEC && value <= MAX_INTERVAL_SEC;
}

export function formatInterval(seconds) {
  if (!isValidIntervalSec(seconds)) return `${DEFAULT_INTERVAL_SEC} с`;
  if (seconds % 3600 === 0) return `${seconds / 3600} ч`;
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60} мин`;
  return `${seconds} с`;
}

function numericValue(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function formatBalance(value, currency = DEFAULT_CURRENCY) {
  const n = numericValue(value);
  if (n === null) return "—";
  const code = typeof currency === "string" && currency.trim() ? currency.trim().toUpperCase() : DEFAULT_CURRENCY;
  const tiny = n !== 0 && Math.abs(n) < 0.01;
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: tiny ? 5 : 2,
    }).format(n);
  } catch {
    return `$${tiny ? n.toFixed(5) : n.toFixed(2)}`;
  }
}

export function statusLineText(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return { text: "ArcMux: …", tone: "muted" };
  if (snapshot.authRequired) return { text: "ArcMux: войти", tone: "warning" };
  if (snapshot.state === "loading") return { text: "ArcMux: …", tone: "muted" };
  if (snapshot.state === "logged_out") return { text: "ArcMux: войти /arcmux login", tone: "warning" };
  if (!snapshot.loggedIn) {
    if (snapshot.state === "error") return { text: "ArcMux: ошибка", tone: "error" };
    return { text: "ArcMux: войти /arcmux login", tone: "warning" };
  }
  const hasBalance = snapshot.available !== null && snapshot.available !== undefined && snapshot.available !== "";
  if (snapshot.state === "ok" && !snapshot.error && hasBalance) {
    return { text: `ArcMux: ${formatBalance(snapshot.available, snapshot.currency)}`, tone: "success" };
  }
  if (hasBalance) {
    return {
      text: `ArcMux: ${formatBalance(snapshot.available, snapshot.currency)} !`,
      tone: "warning",
    };
  }
  if (snapshot.state === "error" || snapshot.error) return { text: "ArcMux: ошибка", tone: "error" };
  return { text: "ArcMux: …", tone: "muted" };
}

export function maskApiKey(key) {
  if (typeof key !== "string") return null;
  const trimmed = key.trim();
  if (!trimmed) return null;
  if (trimmed.length < 8) return "••••";
  return `${trimmed.slice(0, 3)}…${trimmed.slice(-4)}`;
}

export function formatTimestamp(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  try {
    return new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "medium" }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}
