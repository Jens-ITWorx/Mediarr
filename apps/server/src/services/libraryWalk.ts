import { spawn } from "node:child_process";
import { Stats } from "node:fs";
import { getSystemErrorName } from "node:util";
import path from "node:path";
import { isMediarrInternalEntryName } from "@mediarr/storage";

interface Sink {
  directory(path: string, stat: Stats, children: Set<string>, root: boolean): void;
  offline(path: string, reason: string): void;
  device?(path: string, dev: number): void;
  file(path: string, stat: Stats): void;
  collision(a: string, b: string): void;
  issue(path: string, reason: string): void;
  fold(name: string): string;
}

const fields = [
  "dev",
  "mode",
  "nlink",
  "uid",
  "gid",
  "rdev",
  "blksize",
  "ino",
  "size",
  "blocks",
  "atimeMs",
  "mtimeMs",
  "ctimeMs",
  "birthtimeMs",
] as const;
const statBytes = fields.length * 8;
function invalid(): never {
  throw new Error("Invalid scanner stream");
}
export function errorName(code: number) {
  if (!code || code > 4095) invalid();
  // Wire codes are Linux errno, even when replaying captured frames on Windows.
  if (code === 2) return "ENOENT";
  if (code === 13) return "EACCES";
  return getSystemErrorName(-code);
}
function metadata(data: Buffer, offset: number): Stats {
  const stat = Object.create(Stats.prototype);
  for (const key of fields) {
    const value = data.readDoubleLE(offset);
    if (!Number.isFinite(value)) invalid();
    stat[key] = value;
    offset += 8;
  }
  return stat;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function basename(bytes: Buffer): string {
  const name = utf8.decode(bytes);
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0"))
    invalid();
  return name;
}

// A and U start a directory. Only validated basenames can extend the local
// stack. No complete result or unbounded partial frame is buffered here.
export function walkDecoder(roots: string[], sink: Sink) {
  let root = 0;
  const pending: string[] = [];
  let directory = "";
  let children = new Set<string>();
  let folded: Map<string, string> | undefined;
  let remaining = 0;
  let done = false;
  let tail: Buffer = Buffer.alloc(0);
  function consume(chunk: Buffer) {
    const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    let pos = 0;
    while (pos < data.length) {
      if (done) invalid();
      const kind = String.fromCharCode(data[pos]!);
      if (!remaining) {
        if (kind === "Z") {
          if (root !== roots.length || pending.length) invalid();
          done = true;
          pos++;
          continue;
        }
        if (kind === "R") {
          if (pending.length || root >= roots.length) invalid();
          if (data.length - pos < 3) break;
          const code = data.readUInt16LE(pos + 1);
          sink.offline(roots[root++]!, code ? errorName(code) : "root-is-not-a-real-directory");
          pos += 3;
          continue;
        }
        if (kind !== "A" && kind !== "U") invalid();
        if (data.length - pos < 5 + statBytes) break;
        const isRoot = pending.length === 0;
        directory = (isRoot ? roots[root++] : pending.pop()) ?? invalid();
        remaining = data.readUInt32LE(pos + 1);
        const stat = metadata(data, pos + 5);
        if (!stat.isDirectory()) invalid();
        children = new Set();
        folded = kind === "U" ? new Map() : undefined;
        sink.directory(directory, stat, children, isRoot);
        pos += 5 + statBytes;
        continue;
      }
      if (!(kind === "V" && sink.device) && !"IDSFXE".includes(kind)) invalid();
      if (data.length - pos < 5) break;
      const len = data.readUInt16LE(pos + 1);
      const prior = data.readUInt16LE(pos + 3);
      if (!len || len > 4095 || prior > 4095) invalid();
      const start = pos + 5;
      const end = start + len + prior;
      const next = end + (kind === "V" ? 8 : kind === "F" ? statBytes : kind === "E" ? 2 : 0);
      if (next > data.length) break;
      const name = basename(data.subarray(start, start + len));
      if (children.has(name) || isMediarrInternalEntryName(name) !== (kind === "I")) invalid();
      if (prior && (folded || kind === "I")) invalid();
      if (kind !== "I") {
        const full = path.join(directory, name);
        let previous: string | undefined;
        if (folded) {
          const key = sink.fold(name);
          previous = folded.get(key);
          folded.set(key, name);
        } else if (prior) {
          previous = basename(data.subarray(start + len, end));
          if (
            !children.has(previous) ||
            isMediarrInternalEntryName(previous) ||
            sink.fold(previous) !== sink.fold(name)
          )
            invalid();
        }
        if (previous) sink.collision(path.join(directory, previous), full);
        if (kind === "D") pending.push(full);
        else if (kind === "E") sink.issue(full, errorName(data.readUInt16LE(end)));
        else if (kind === "V") sink.device!(full, Number(data.readBigUInt64LE(end)));
        else if (kind === "F") {
          const stat = metadata(data, end);
          if (!stat.isFile()) invalid();
          sink.file(full, stat);
        } else
          sink.issue(full, kind === "S" ? "symlink-not-traversed" : "unsupported-filesystem-entry");
      }
      children.add(name);
      remaining--;
      pos = next;
    }
    tail = pos === data.length ? Buffer.alloc(0) : data.subarray(pos);
  }
  return {
    consume,
    complete: () => done,
    finish() {
      if (!done || tail.length || remaining) invalid();
    },
  };
}

export class UnstableWalk extends Error {}

export async function nativeWalk(roots: string[], sink: Sink, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (roots.some((r) => !r.isWellFormed() || r.includes("\0") || Buffer.byteLength(r) > 4095))
    return false;
  const decoder = walkDecoder(roots, sink);
  const child = spawn("/usr/local/bin/mediarr-groups", ["--walk"], {
    env: {},
    stdio: ["pipe", "pipe", "ignore"],
    signal,
    killSignal: "SIGKILL",
  });
  const closed = new Promise<number | null>((resolve) => {
    child.on("error", () => {
      /* close also fires on failed spawn and abort */
    });
    child.once("close", resolve);
  });
  const stop = () => child.kill("SIGKILL");
  const timer = setTimeout(stop, 30000);
  try {
    child.stdin.on("error", stop);
    child.stdin.end(roots.join("\0") + "\0");
    for await (const chunk of child.stdout) {
      signal?.throwIfAborted();
      timer.refresh();
      decoder.consume(chunk);
    }
    const code = await closed;
    signal?.throwIfAborted();
    if (code === 3) throw new UnstableWalk("Directory changed during Rust scan");
    if (code !== 0) return false;
    decoder.finish();
    return true;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) stop();
    await closed;
  }
}
