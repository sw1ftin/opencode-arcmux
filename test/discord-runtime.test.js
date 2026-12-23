import test from "node:test";
import assert from "node:assert/strict";
import { acquireDiscordRuntime, createDiscordClient } from "../src/discord-runtime.js";
import { DiscordIpcClient } from "../src/discord-ipc.js";

function fakeClient() {
  const calls = [];
  return {
    calls,
    start() {
      calls.push("start");
    },
    stop() {
      calls.push("stop");
    },
  };
}

test("Discord runtime shares one client per process store and ref-counts release", () => {
  const store = {};
  const client = fakeClient();
  let created = 0;
  const createClient = () => {
    created += 1;
    return client;
  };

  const first = acquireDiscordRuntime({ store, createClient });
  const second = acquireDiscordRuntime({ store, createClient });
  assert.equal(created, 1);

  first.apply(true);
  second.apply(false);
  first.apply(true);
  assert.deepEqual(client.calls, ["start", "stop", "start"]);

  first.release();
  first.release();
  assert.equal(client.calls.at(-1), "start");
  assert.ok(Object.getOwnPropertySymbols(store).length > 0);

  second.release();
  second.release();
  assert.equal(client.calls.at(-1), "stop");
  assert.equal(Object.getOwnPropertySymbols(store).length, 0);
});

test("Discord runtime coerces only explicit false to disabled and ignores apply after release", () => {
  const store = {};
  const client = fakeClient();
  const runtime = acquireDiscordRuntime({ store, createClient: () => client });
  runtime.apply(undefined);
  runtime.apply(false);
  runtime.release();
  runtime.apply(true);
  assert.deepEqual(client.calls, ["start", "stop", "stop"]);
});

test("Discord runtime survives a client creation failure", () => {
  const store = {};
  const runtime = acquireDiscordRuntime({
    store,
    createClient: () => {
      throw new Error("no ipc");
    },
  });
  runtime.apply(true);
  runtime.release();
  assert.equal(Object.getOwnPropertySymbols(store).length, 0);
});

test("createDiscordClient builds the real IPC client", () => {
  const client = createDiscordClient({ logger: null });
  assert.ok(client instanceof DiscordIpcClient);
});
