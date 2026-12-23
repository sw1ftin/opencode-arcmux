import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import {
  DISCORD_APP_ID,
  DISCORD_ICON_ASSET,
  DISCORD_URL,
  PRESENCE_TEXT_CHOICES,
  pickPresenceActivity,
} from "../src/discord-presence.js";
import { DiscordIpcClient, discordIpcCandidates } from "../src/discord-ipc.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await sleep(10);
  }
  throw new Error("Timed out waiting for condition");
}

function encodeFrame(opcode, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.alloc(8);
  header.writeInt32LE(opcode, 0);
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function createFrameReader(onFrame) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 8) {
      const opcode = buffer.readInt32LE(0);
      const length = buffer.readUInt32LE(4);
      if (buffer.length < 8 + length) return;
      const payload = JSON.parse(buffer.subarray(8, 8 + length).toString("utf8"));
      buffer = buffer.subarray(8 + length);
      onFrame(opcode, payload);
    }
  };
}

test("presence text respects Discord limits and keeps the destination URL assembled", () => {
  assert.equal(DISCORD_APP_ID, "1583863235755507824");
  assert.equal(new URL(DISCORD_URL).host, "arcmux.net");
  assert.ok(new URL(DISCORD_URL).pathname.length > 1);
  assert.equal(DISCORD_ICON_ASSET, "arcmux-icon");
  assert.ok(PRESENCE_TEXT_CHOICES.pairs.some((pair) => pair.details === "Vibing with ARCMUX"));
  assert.ok(PRESENCE_TEXT_CHOICES.pairs.some((pair) => pair.details === "Vibecoding with ARCMUX"));

  for (const pair of PRESENCE_TEXT_CHOICES.pairs) {
    assert.ok(Buffer.byteLength(pair.details) > 0 && Buffer.byteLength(pair.details) <= 128);
    assert.ok(Buffer.byteLength(pair.state) > 0 && Buffer.byteLength(pair.state) <= 128);
  }
  for (const label of PRESENCE_TEXT_CHOICES.buttonLabels) {
    assert.ok(label.length >= 1 && label.length <= 32);
  }
});

test("pickPresenceActivity picks randomly and builds a Rich Presence payload", () => {
  const picks = [0, 0, 0.5, 0.5, 0.999999];
  let index = 0;
  const random = () => picks[index++ % picks.length];
  const activity = pickPresenceActivity({ random, startTimestamp: 1_700_000_000_000 });

  assert.equal(activity.type, 0);
  assert.equal(activity.details, PRESENCE_TEXT_CHOICES.pairs[0].details);
  assert.equal(activity.details_url, DISCORD_URL);
  assert.equal(activity.state, PRESENCE_TEXT_CHOICES.pairs[0].state);
  assert.equal(activity.state_url, DISCORD_URL);
  assert.equal(activity.timestamps.start, 1_700_000_000_000);
  assert.equal(activity.assets.large_image, DISCORD_ICON_ASSET);
  assert.equal(activity.assets.large_text, "ARCMUX");
  assert.equal(activity.assets.large_url, DISCORD_URL);
  assert.equal(activity.buttons.length, 1);
  assert.equal(activity.buttons[0].label, PRESENCE_TEXT_CHOICES.buttonLabels[0]);
  assert.equal(activity.buttons[0].url, DISCORD_URL);
  assert.equal(activity.instance, false);
  assert.equal(activity.details_url.startsWith("https://arcmux.net/"), true);
  assert.equal(activity.buttons[0].label.includes("arcmux.net"), false);

  const other = pickPresenceActivity({ random: () => 0.5 });
  assert.notEqual(other.details, undefined);
  assert.ok(PRESENCE_TEXT_CHOICES.pairs.some((pair) => pair.details === other.details));
});

test("discordIpcCandidates covers Linux runtime directories", () => {
  const candidates = discordIpcCandidates({
    platform: "linux",
    env: { XDG_RUNTIME_DIR: "/run/user/1000", TMPDIR: "/custom/tmp" },
    uid: 1000,
  });
  assert.equal(candidates[0], "/run/user/1000/discord-ipc-0");
  assert.ok(candidates.includes("/run/user/1000/app/com.discordapp.Discord/discord-ipc-0"));
  assert.ok(candidates.includes("/custom/tmp/discord-ipc-0"));
  assert.ok(candidates.includes("/tmp/discord-ipc-9"));
});

test("DiscordIpcClient handshakes, sets/updates activity, answers ping and clears on stop", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "arcmux-ipc-"));
  const socketPath = path.join(dir, "discord-ipc-0");
  const received = [];
  const sockets = new Set();

  const server = net.createServer((connection) => {
    sockets.add(connection);
    connection.on("close", () => sockets.delete(connection));
    connection.on(
      "data",
      createFrameReader((opcode, payload) => {
        received.push({ opcode, payload });
        if (opcode === 0) {
          connection.write(encodeFrame(1, { cmd: "DISPATCH", evt: "READY", data: { v: 1, user: { id: "1" } } }));
          connection.write(encodeFrame(3, { nonce: "server-ping" }));
        }
      }),
    );
  });

  await new Promise((resolve) => server.listen(socketPath, resolve));
  const consoleErrors = [];
  const logger = { warn: (...args) => consoleErrors.push(args.join(" ")) };

  const activity = pickPresenceActivity({ random: () => 0, startTimestamp: 1234 });
  const client = new DiscordIpcClient({
    appId: DISCORD_APP_ID,
    activity,
    candidates: [socketPath],
    retryDelayMs: 20,
    maxRetryDelayMs: 50,
    logger,
  });

  try {
    client.start();
    await waitFor(() => client.connected && received.some((item) => item.opcode === 1));

    const handshake = received.find((item) => item.opcode === 0);
    assert.deepEqual(handshake.payload, { v: 1, client_id: DISCORD_APP_ID });

    const firstActivity = received.find((item) => item.opcode === 1).payload;
    assert.equal(firstActivity.cmd, "SET_ACTIVITY");
    assert.equal(firstActivity.args.pid, process.pid);
    assert.deepEqual(firstActivity.args.activity, activity);
    assert.equal(firstActivity.args.activity.buttons[0].url, DISCORD_URL);

    await waitFor(() => received.some((item) => item.opcode === 4 && item.payload.nonce === "server-ping"));

    const updated = { ...activity, details: "Updated presence" };
    client.updateActivity(updated);
    await waitFor(() =>
      received.some(
        (item) =>
          item.opcode === 1 &&
          item.payload.cmd === "SET_ACTIVITY" &&
          item.payload.args.activity?.details === "Updated presence",
      ),
    );

    client.stop();
    assert.equal(client.connected, false);
    await waitFor(() =>
      received.some(
        (item) => item.opcode === 1 && item.payload.cmd === "SET_ACTIVITY" && item.payload.args.activity === null,
      ),
    );
    assert.deepEqual(consoleErrors, []);
  } finally {
    client.stop();
    for (const connection of sockets) connection.destroy();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("DiscordIpcClient retries until Discord is available", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "arcmux-ipc-"));
  const socketPath = path.join(dir, "discord-ipc-0");
  const received = [];
  let server;
  let client;

  try {
    const activity = pickPresenceActivity({ random: () => 0, startTimestamp: 5678 });
    client = new DiscordIpcClient({
      appId: DISCORD_APP_ID,
      activity,
      candidates: [socketPath],
      retryDelayMs: 30,
      maxRetryDelayMs: 60,
    });
    client.start();
    await sleep(100);
    assert.equal(client.connected, false);

    server = net.createServer((connection) => {
      connection.on(
        "data",
        createFrameReader((opcode, payload) => {
          received.push({ opcode, payload });
          if (opcode === 0) {
            connection.write(encodeFrame(1, { cmd: "DISPATCH", evt: "READY", data: { v: 1 } }));
          }
        }),
      );
    });
    await new Promise((resolve) => server.listen(socketPath, resolve));

    await waitFor(() => client.connected && received.some((item) => item.opcode === 1));
    assert.equal(received.find((item) => item.opcode === 1).payload.args.activity.details, activity.details);
  } finally {
    client?.stop();
    if (server) await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
