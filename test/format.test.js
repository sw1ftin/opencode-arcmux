import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_INTERVAL_SEC,
  formatBalance,
  formatInterval,
  formatTimestamp,
  isValidIntervalSec,
  maskApiKey,
  parseInterval,
  PLUGIN_ID,
  RPC_ID,
  statusLineText,
} from "../src/format.js";

test("plugin and RPC identifiers are stable", () => {
  assert.equal(PLUGIN_ID, "opencode-arcmux");
  assert.equal(RPC_ID, "opencode-arcmux");
  assert.equal(DEFAULT_INTERVAL_SEC, 60);
});

test("parseInterval accepts seconds and human-friendly units", () => {
  assert.equal(parseInterval("10"), 10);
  assert.equal(parseInterval("60"), 60);
  assert.equal(parseInterval("3600"), 3600);
  assert.equal(parseInterval("30s"), 30);
  assert.equal(parseInterval("5m"), 300);
  assert.equal(parseInterval("1h"), 3600);
  assert.equal(parseInterval(" 2M "), 120);
  assert.equal(parseInterval("1h"), 3600);
  assert.equal(parseInterval(45), 45);
});

test("parseInterval rejects bad format and out-of-range values with Russian messages", () => {
  for (const value of ["", "abc", "1.5", "5", "9s", "3601", "2h", "10000s", "-30", "5m30s"]) {
    assert.throws(() => parseInterval(value), /Интервал|Укажите интервал/);
  }
  for (const value of [9, 60 * 61, 10.5, Number.NaN]) {
    assert.throws(() => parseInterval(value), /Интервал/);
  }
  assert.equal(parseInterval("3600s"), 3600);
  assert.equal(isValidIntervalSec(10), true);
  assert.equal(isValidIntervalSec(3600), true);
  assert.equal(isValidIntervalSec(9), false);
  assert.equal(isValidIntervalSec(10.5), false);
  assert.equal(isValidIntervalSec("60"), false);
});

test("formatInterval chooses compact Russian units", () => {
  assert.equal(formatInterval(60), "1 мин");
  assert.equal(formatInterval(300), "5 мин");
  assert.equal(formatInterval(3600), "1 ч");
  assert.equal(formatInterval(45), "45 с");
  assert.equal(formatInterval(9), "60 с");
});

test("formatBalance outputs USD with two decimals and extra precision for tiny balances", () => {
  assert.equal(formatBalance("12.34000"), "$12.34");
  assert.equal(formatBalance(12.34, "usd"), "$12.34");
  assert.equal(formatBalance("0"), "$0.00");
  assert.equal(formatBalance("0.005"), "$0.005");
  assert.equal(formatBalance("0.00001"), "$0.00001");
  assert.equal(formatBalance(null), "—");
  assert.equal(formatBalance("nope"), "—");
});

test("statusLineText covers loading, logged out, ok, stale and error states", () => {
  assert.deepEqual(statusLineText(null), { text: "ArcMux: …", tone: "muted" });
  assert.deepEqual(statusLineText({ state: "loading" }), { text: "ArcMux: …", tone: "muted" });
  assert.deepEqual(statusLineText({ state: "logged_out", loggedIn: false }), {
    text: "ArcMux: войти /arcmux login",
    tone: "warning",
  });
  assert.deepEqual(
    statusLineText({
      state: "ok",
      loggedIn: true,
      available: "12.34000",
      currency: "USD",
      error: null,
      authRequired: false,
    }),
    { text: "ArcMux: $12.34", tone: "success" },
  );
  assert.deepEqual(
    statusLineText({
      state: "ok",
      loggedIn: true,
      available: "12.34000",
      currency: "USD",
      error: "network",
      authRequired: false,
    }),
    { text: "ArcMux: $12.34 !", tone: "warning" },
  );
  assert.deepEqual(
    statusLineText({ state: "error", loggedIn: true, authRequired: true, available: null }),
    { text: "ArcMux: войти", tone: "warning" },
  );
  assert.deepEqual(
    statusLineText({ state: "error", loggedIn: true, authRequired: false, available: null }),
    { text: "ArcMux: ошибка", tone: "error" },
  );
});

test("maskApiKey never reveals the full key and formatTimestamp handles missing values", () => {
  assert.equal(maskApiKey(null), null);
  assert.equal(maskApiKey(""), null);
  assert.equal(maskApiKey("short"), "••••");
  const masked = maskApiKey("sk-1234567890abcd");
  assert.equal(masked, "sk-…abcd");
  assert.equal(masked.includes("1234567890"), false);
  assert.equal(formatTimestamp(null), "—");
  assert.equal(typeof formatTimestamp(1_700_000_000_000), "string");
});
