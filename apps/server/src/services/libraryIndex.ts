import { spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import path from "node:path";
import { walkDecoder, UnstableWalk, errorName } from "./libraryWalk.js";
import type { LibraryPresence, ScanIssue } from "./libraryScan.js";

export type Prior = {
  path: string;
  device_id: string;
  inode: string;
  size_bytes: number | string | bigint;
  link_count: number | string | bigint;
};
type Pending = {
  file: string;
  op: string;
  resolve: (value: string) => void;
  reject: (error: Error) => void;
};
const status = channel("mediarr.scan.index");

// One child per integrity job. Before the final Z no evidence escapes; after
// publication a lost child fails the job rather than replaying database writes.
export async function nativeIndex(roots: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  if (
    !roots.length ||
    roots.some((r) => !r.isWellFormed() || r.includes("\0") || Buffer.byteLength(r) > 4095)
  )
    throw new Error("Invalid index roots");
  const devices = new Map<string, number>();
  const collisions: { a: string; b: string }[] = [];
  const unavailable: ScanIssue[] = [];
  const issues = new Set<string>();
  const issue = (file: string, reason: string) => {
    const key = file + "\0" + reason;
    if (!issues.has(key)) {
      issues.add(key);
      unavailable.push({ path: file, reason });
    }
  };
  const decoder = walkDecoder(roots, {
    directory() {},
    offline: issue,
    issue,
    fold: (name) => name.normalize("NFC").toLowerCase(),
    collision(a, b) {
      collisions.push({ a, b });
    },
    file() {
      throw new Error("Unexpected full metadata");
    },
    device(file, dev) {
      devices.set(file, dev);
    },
  });
  const child = spawn("/usr/local/bin/mediarr-groups", ["--index"], {
    env: {},
    stdio: ["pipe", "pipe", "ignore"],
    signal,
    killSignal: "SIGKILL",
  });
  const pending: Pending[] = [];
  let ready = false;
  let failure: Error | undefined;
  let tail: Buffer = Buffer.alloc(0);
  let start!: () => void;
  let rejectStart!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => {
    start = resolve;
    rejectStart = reject;
  });
  const closed = new Promise<void>((resolve) =>
    child.once("close", (code) => {
      fail(
        code === 3
          ? new UnstableWalk("Directory changed during Rust scan")
          : new Error("Index closed")
      );
      resolve();
    })
  );
  let timer: NodeJS.Timeout | undefined;
  function fail(error: Error) {
    if (failure) return;
    failure = error;
    clearTimeout(timer);
    if (!ready) rejectStart(error);
    for (const p of pending.splice(0)) p.reject(error);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  function arm() {
    clearTimeout(timer);
    timer = setTimeout(() => fail(new Error("Index response timeout")), 30000);
  }
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stdout.on("data", (chunk: Buffer) => {
    try {
      if (!ready) {
        decoder.consume(chunk);
        if (!decoder.complete()) {
          arm();
          return;
        }
        decoder.finish();
        clearTimeout(timer);
        ready = true;
        start();
        return;
      }
      const bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      let i = 0;
      while (i + 5 <= bytes.length) {
        const item = pending[0];
        const kind = String.fromCharCode(bytes[i]!);
        const length = bytes.readUInt16LE(i + 1),
          code = bytes.readUInt16LE(i + 3);
        if (!item || !(item.op === "Q" ? "PMUODCE" : "=!").includes(kind))
          throw new Error("Invalid index reply");
        if ("DCE".includes(kind)) {
          const name = Buffer.from(item.file).subarray(0, length).toString();
          if (
            !length ||
            Buffer.byteLength(name) !== length ||
            !(name === "/" || item.file === name || item.file.startsWith(name + "/"))
          )
            throw new Error("Invalid issue");
          issue(
            name,
            kind === "D"
              ? "expected-storage-device-unavailable"
              : kind === "C"
                ? "directory-changed-after-scan"
                : errorName(code)
          );
        } else if (length || code) throw new Error("Invalid index fields");
        pending.shift();
        item.resolve(kind);
        i += 5;
      }
      tail = bytes.subarray(i);
      if (pending.length) arm();
      else {
        clearTimeout(timer);
        if (tail.length) throw new Error("Trailing reply");
      }
    } catch (e) {
      fail(e as Error);
    }
  });
  async function close() {
    clearTimeout(timer);
    if (!failure) child.stdin.end();
    const kill = setTimeout(() => fail(new Error("Index close timeout")), 1000);
    await closed;
    clearTimeout(kill);
  }
  // Coalesce the current turn into one bounded write. The helper answers in order.
  const frames: Buffer[] = [];
  function flush() {
    if (failure) return;
    const header = Buffer.alloc(2);
    header.writeUInt16LE(frames.length);
    child.stdin.cork();
    try {
      child.stdin.write(header);
      for (const frame of frames) child.stdin.write(frame);
    } finally {
      frames.length = 0;
      child.stdin.uncork();
    }
  }
  function request(op: string, file: string, suffix: Buffer) {
    signal.throwIfAborted();
    if (failure) throw failure;
    if (
      pending.length >= 512 ||
      !file.isWellFormed() ||
      file.includes("\0") ||
      Buffer.byteLength(file) > 4095
    )
      throw new Error("Invalid index request");
    const frame = Buffer.concat([Buffer.from(op + file + "\0"), suffix]);
    return new Promise<string>((resolve, reject) => {
      if (!pending.length) arm();
      pending.push({ file, op, resolve, reject });
      if (!frames.length) queueMicrotask(flush);
      frames.push(frame);
    });
  }
  try {
    arm();
    child.stdin.write(roots.join("\0") + "\0\0");
    await started;
    signal.throwIfAborted();
  } catch (e) {
    await close();
    signal.throwIfAborted();
    throw e;
  }
  const cache = new Map<string, LibraryPresence>();
  async function classify(file: string, device?: string | null): Promise<LibraryPresence> {
    signal.throwIfAborted();
    if (failure) throw failure;
    file = path.resolve(file);
    const key = file + "\0" + (device ?? "");
    const hit = cache.get(key);
    if (hit) return hit;
    if (
      device !== null &&
      device !== undefined &&
      (!/^[0-9]+$/.test(device) || device.length > 120)
    )
      device = "invalid";
    const result = await request("Q", file, Buffer.from((device ?? "") + "\0"));
    signal.throwIfAborted();
    if (result === "M") return devices.has(file) ? "unknown" : "missing";
    if (result === "P" && !devices.has(file)) throw new Error("Unindexed file");
    const value = result === "P" ? "present" : result === "O" ? "outside" : "unknown";
    cache.set(key, value);
    return value;
  }
  async function unchanged(prior: Prior) {
    const bytes = Buffer.alloc(32);
    let offset = 0;
    for (const field of [prior.device_id, prior.inode, prior.size_bytes, prior.link_count]) {
      if (!/^(0|[1-9]\d{0,19})$/.test(String(field))) return false;
      const value = BigInt(field);
      if (value > 0xffffffffffffffffn) return false;
      bytes.writeBigUInt64LE(value, offset);
      offset += 8;
    }
    return (await request("K", path.resolve(prior.path), bytes)) === "=";
  }
  status.publish("rust");
  return {
    collisions,
    unavailable,
    classify,
    unchanged,
    close,
    device: (name: string) => devices.get(name),
    onDisk: {
      size: devices.size,
      has: (name: string) => devices.has(name),
      [Symbol.iterator]: () => devices.keys(),
    },
  };
}
