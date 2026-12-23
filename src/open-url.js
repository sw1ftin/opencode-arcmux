import { spawn } from "node:child_process";

const ALLOWED_PROTOCOLS = new Set(["https:", "http:"]);

export function isSafeHttpUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value);
    return ALLOWED_PROTOCOLS.has(url.protocol) && Boolean(url.hostname);
  } catch {
    return false;
  }
}

export function openUrl(url, options = {}) {
  if (!isSafeHttpUrl(url)) return false;
  const platform = options.platform ?? process.platform;
  const spawnImpl = options.spawn ?? spawn;
  let command;
  let args;
  if (platform === "darwin") {
    command = "open";
    args = [url];
  } else if (platform === "win32") {
    command = "rundll32";
    args = ["url.dll,FileProtocolHandler", url];
  } else {
    command = "xdg-open";
    args = [url];
  }
  try {
    const child = spawnImpl(command, args, { stdio: "ignore", detached: true, shell: false });
    child?.on?.("error", () => {});
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}
