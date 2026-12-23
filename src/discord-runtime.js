import { DiscordIpcClient } from "./discord-ipc.js";
import { DISCORD_APP_ID, pickPresenceActivity } from "./discord-presence.js";

const SHARED_KEY = Symbol.for("opencode-arcmux.discord-runtime");

function defaultAppId() {
  const envAppId =
    typeof process !== "undefined" && typeof process.env?.ARCMUX_DISCORD_APP_ID === "string"
      ? process.env.ARCMUX_DISCORD_APP_ID.trim()
      : "";
  return envAppId || DISCORD_APP_ID;
}

export function createDiscordClient(options = {}) {
  return new DiscordIpcClient({
    appId: options.appId ?? defaultAppId(),
    activity: pickPresenceActivity(),
    logger: options.logger ?? console,
    ...(options.clientOptions ?? {}),
  });
}

export function acquireDiscordRuntime(options = {}) {
  const store = options.store ?? globalThis;
  let shared = store[SHARED_KEY];
  if (!shared) {
    let client = null;
    try {
      client = (options.createClient ?? (() => createDiscordClient(options)))();
    } catch {
    }
    shared = { refs: 0, client };
    store[SHARED_KEY] = shared;
  }
  shared.refs += 1;

  let released = false;
  return {
    apply(enabled) {
      if (released || !shared.client) return;
      try {
        if (enabled !== false) shared.client.start();
        else shared.client.stop();
      } catch {
      }
    },
    release() {
      if (released) return;
      released = true;
      shared.refs -= 1;
      if (shared.refs > 0) return;
      try {
        shared.client?.stop();
      } catch {
      }
      if (store[SHARED_KEY] === shared) delete store[SHARED_KEY];
    },
  };
}
