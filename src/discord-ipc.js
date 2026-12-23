import net from "node:net";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const OP_HANDSHAKE = 0;
const OP_FRAME = 1;
const OP_CLOSE = 2;
const OP_PING = 3;
const OP_PONG = 4;
const MAX_FRAME_BYTES = 1024 * 1024;
const CONNECT_TIMEOUT_MS = 1_500;

export function discordIpcCandidates({
  platform = process.platform,
  env = process.env,
  uid = typeof process.getuid === "function" ? process.getuid() : null,
} = {}) {
  const paths = [];

  if (platform === "win32") {
    for (let i = 0; i < 10; i += 1) paths.push(`\\\\?\\pipe\\discord-ipc-${i}`);
    return paths;
  }

  const roots = [];
  if (platform === "darwin") {
    if (env.TMPDIR) roots.push(env.TMPDIR);
    roots.push("/tmp");
  } else {
    if (env.XDG_RUNTIME_DIR) roots.push(env.XDG_RUNTIME_DIR);
    if (env.TMPDIR) roots.push(env.TMPDIR);
    if (env.TMP) roots.push(env.TMP);
    if (uid !== null) roots.push(`/run/user/${uid}`);
    roots.push("/tmp");
  }

  const seenRoots = new Set();
  for (const root of roots) {
    if (!root || seenRoots.has(root)) continue;
    seenRoots.add(root);
    for (const sub of ["", "app/com.discordapp.Discord", "app/com.discordapp.DiscordCanary", "snap.discord", "snap.discord-canary"]) {
      const dir = sub ? join(root, sub) : root;
      for (let i = 0; i < 10; i += 1) paths.push(join(dir, `discord-ipc-${i}`));
    }
  }

  return [...new Set(paths)];
}

export function findDiscordIpcPath(candidates = discordIpcCandidates(), exists = existsSync) {
  for (const path of candidates) {
    try {
      if (exists(path)) return path;
    } catch {
    }
  }
  return null;
}

export class DiscordIpcClient {
  constructor({
    appId,
    activity = null,
    candidates = discordIpcCandidates(),
    connect = (path) => net.connect(path),
    retryDelayMs = 15_000,
    maxRetryDelayMs = 60_000,
    logger = null,
  }) {
    this.appId = appId;
    this.activity = activity;
    this.candidates = [...candidates];
    this.connect = connect;
    this.retryDelayMs = retryDelayMs;
    this.maxRetryDelayMs = maxRetryDelayMs;
    this.logger = logger;

    this.socket = null;
    this.ready = false;
    this.stopped = true;
    this.retryTimer = null;
    this.retryAttempt = 0;
    this.buffer = Buffer.alloc(0);
    this.connectionGeneration = 0;
  }

  get connected() {
    return Boolean(this.socket && this.ready && !this.stopped);
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this._connectCandidates(0, ++this.connectionGeneration);
  }

  stop() {
    this.stopped = true;
    this.connectionGeneration += 1;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    this.buffer = Buffer.alloc(0);
    if (socket && !socket.destroyed) {
      try {
        if (this.activity) this._writeActivity(socket, null);
      } catch {
      }
      try {
        socket.end();
      } catch {
        socket.destroy();
      }
    }
  }

  updateActivity(activity) {
    this.activity = activity;
    if (this.ready && this.socket && !this.socket.destroyed) {
      this._sendActivity(this.socket);
    }
  }

  _log(message) {
    if (this.logger && typeof this.logger.warn === "function") this.logger.warn(`[arcmux discord] ${message}`);
  }

  _scheduleRetry(generation) {
    if (this.stopped || generation !== this.connectionGeneration || this.retryTimer) return;
    const delay = Math.min(this.retryDelayMs * 2 ** this.retryAttempt, this.maxRetryDelayMs);
    this.retryAttempt = Math.min(this.retryAttempt + 1, 4);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this._connectCandidates(0, generation);
    }, delay);
    this.retryTimer.unref?.();
  }

  _connectCandidates(index, generation) {
    if (this.stopped || generation !== this.connectionGeneration) return;
    if (index >= this.candidates.length) {
      this._scheduleRetry(generation);
      return;
    }

    const path = this.candidates[index];
    let settled = false;
    let socket;
    try {
      socket = this.connect(path);
    } catch {
      this._connectCandidates(index + 1, generation);
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      this._connectCandidates(index + 1, generation);
    }, CONNECT_TIMEOUT_MS);
    timer.unref?.();

    socket.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (this.stopped || generation !== this.connectionGeneration) {
        socket.destroy();
        return;
      }
      this._attachSocket(socket, generation);
    });

    socket.once("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      this._connectCandidates(index + 1, generation);
    });
  }

  _attachSocket(socket, generation) {
    this.socket = socket;
    this.ready = false;
    this.buffer = Buffer.alloc(0);

    socket.on("data", (chunk) => {
      if (this.socket !== socket || generation !== this.connectionGeneration) return;
      this._handleData(socket, chunk);
    });

    const drop = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.ready = false;
      this.buffer = Buffer.alloc(0);
      this._scheduleRetry(generation);
    };
    socket.on("error", drop);
    socket.on("close", drop);
    socket.on("end", () => socket.destroy());

    this._sendFrame(socket, OP_HANDSHAKE, {
      v: 1,
      client_id: String(this.appId),
    });
  }

  _handleData(socket, chunk) {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 8) {
      const opcode = this.buffer.readInt32LE(0);
      const length = this.buffer.readUInt32LE(4);
      if (length > MAX_FRAME_BYTES) {
        this._log("frame too large, reconnecting");
        socket.destroy();
        return;
      }
      if (this.buffer.length < 8 + length) return;

      const payloadBuffer = this.buffer.subarray(8, 8 + length);
      this.buffer = this.buffer.subarray(8 + length);
      let payload = null;
      if (length > 0) {
        try {
          payload = JSON.parse(payloadBuffer.toString("utf8"));
        } catch {
          payload = null;
        }
      }
      this._handleFrame(socket, opcode, payload);
    }
  }

  _handleFrame(socket, opcode, payload) {
    if (opcode === OP_PING) {
      this._sendFrame(socket, OP_PONG, payload ?? {});
      return;
    }
    if (opcode === OP_CLOSE) {
      socket.destroy();
      return;
    }
    if (opcode !== OP_FRAME || !payload || typeof payload !== "object") return;

    if (!this.ready) {
      if (payload.cmd === "DISPATCH" && payload.evt === "READY") {
        this.ready = true;
        this.retryAttempt = 0;
        if (this.activity) this._sendActivity(socket);
      } else if (payload.evt === "ERROR" || payload.cmd === "DISPATCH" && payload.data?.code) {
        this._log(`Discord rejected the connection: ${payload.data?.message ?? payload.evt ?? "unknown error"}`);
        socket.destroy();
      }
      return;
    }

    if (payload.evt === "ERROR" || payload.cmd === "SET_ACTIVITY" && payload.evt === "ERROR") {
      this._log(`Discord rejected the activity: ${payload.data?.message ?? "unknown error"}`);
    }
  }

  _sendFrame(socket, opcode, payload) {
    if (!socket || socket.destroyed) return;
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const header = Buffer.alloc(8);
    header.writeInt32LE(opcode, 0);
    header.writeUInt32LE(body.length, 4);
    try {
      socket.write(Buffer.concat([header, body]));
    } catch {
    }
  }

  _writeActivity(socket, activity) {
    this._sendFrame(socket, OP_FRAME, {
      cmd: "SET_ACTIVITY",
      args: {
        pid: process.pid,
        activity,
      },
      nonce: randomUUID(),
    });
  }

  _sendActivity(socket) {
    this._writeActivity(socket, this.activity);
  }
}
