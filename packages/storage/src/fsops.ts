import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { TargetContainmentEvidence } from "./target-containment.js";

const execFileAsync = promisify(execFile);

// Node's rename replaces an occupied destination on POSIX. Reviewed moves need a kernel
// no-replace operation; checking for an occupant in JavaScript leaves an overwrite race.
const NO_REPLACE_RENAME = [
  "import ctypes, os, sys",
  "source, target = sys.argv[1:3]",
  "if sys.platform == 'linux':",
  "    libc = ctypes.CDLL(None, use_errno=True)",
  "    rename = libc.renameat2",
  "    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]",
  "    rename.restype = ctypes.c_int",
  "    result = rename(-100, os.fsencode(source), -100, os.fsencode(target), 1)",
  "    if result != 0: raise OSError(ctypes.get_errno(), 'renameat2: ' + os.strerror(ctypes.get_errno()))",
  "elif sys.platform == 'win32':",
  "    kernel = ctypes.WinDLL('kernel32', use_last_error=True)",
  "    rename = kernel.MoveFileExW",
  "    rename.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint]",
  "    rename.restype = ctypes.c_int",
  "    if not rename(source, target, 0): raise ctypes.WinError(ctypes.get_last_error())",
  "else:",
  "    raise RuntimeError('atomic no-replace move is unavailable on this platform')",
].join("\n");

// The rename workflow opts into parent handles and a native source-object fence. Linux still
// requires exclusive ownership of library directories: dirfds cannot prevent hostile reparenting.
const ANCHORED_NO_REPLACE_RENAME = [
  "import ctypes, hashlib, json, os, stat, sys",
  "source, target, raw = sys.argv[1:4]",
  "verify_only = len(sys.argv) > 4 and sys.argv[4] == 'verify-only'",
  "proof = json.loads(raw)",
  "def check(st, expected):",
  "    dev = st.st_dev & 0xffffffff if sys.platform == 'win32' else st.st_dev",
  "    if str(dev) != expected['deviceId'] or str(st.st_ino) != expected['inode']: raise RuntimeError('reviewed object changed')",
  "def verify_source(fd):",
  "    before = os.fstat(fd)",
  "    check(before, proof['source'])",
  "    if not stat.S_ISREG(before.st_mode) or before.st_nlink != proof['source']['linkCount'] or before.st_size != proof['source']['sizeBytes']: raise RuntimeError('source ownership changed')",
  "    digest = hashlib.sha256()",
  "    while True:",
  "        data = os.read(fd, 1048576)",
  "        if not data: break",
  "        digest.update(data)",
  "    after = os.fstat(fd)",
  "    if digest.hexdigest() != proof['sha256'] or before.st_mtime_ns != after.st_mtime_ns or before.st_nlink != after.st_nlink: raise RuntimeError('source bytes changed')",
  "if sys.platform == 'linux':",
  "    def parent(expected):",
  "        fd = os.open('/', os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)",
  "        for part in expected['path'].split('/'):",
  "            if part: fd = os.open(part, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)",
  "        check(os.fstat(fd), expected)",
  "        return fd",
  "    src = parent(proof['sourceParent'])",
  "    dst = parent(proof['targetParent'])",
  "    source_name, target_name = os.path.basename(source), os.path.basename(target)",
  "    fd = os.open(source_name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=src)",
  "    verify_source(fd)",
  "    current = os.stat(source_name, dir_fd=src, follow_symlinks=False)",
  "    check(current, proof['source'])",
  "    if current.st_nlink != proof['source']['linkCount']: raise RuntimeError('source ownership changed')",
  "    if verify_only: sys.exit(0)",
  "    libc = ctypes.CDLL(None, use_errno=True)",
  "    rename = libc.renameat2",
  "    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]",
  "    rename.restype = ctypes.c_int",
  "    if rename(src, os.fsencode(source_name), dst, os.fsencode(target_name), 1) != 0: raise OSError(ctypes.get_errno(), 'renameat2: ' + os.strerror(ctypes.get_errno()))",
  "elif sys.platform == 'win32':",
  "    import msvcrt, ntpath",
  "    kernel = ctypes.WinDLL('kernel32', use_last_error=True)",
  "    create = kernel.CreateFileW",
  "    create.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]",
  "    create.restype = ctypes.c_void_p",
  "    info = kernel.GetFileInformationByHandle",
  "    info.argtypes = [ctypes.c_void_p, ctypes.c_void_p]",
  "    info.restype = ctypes.c_int",
  "    def opened(name, access, share, flags):",
  "        handle = create(name, access, share, None, 3, flags, None)",
  "        if handle == ctypes.c_void_p(-1).value: raise ctypes.WinError(ctypes.get_last_error())",
  "        values = (ctypes.c_uint32 * 13)()",
  "        if not info(handle, ctypes.byref(values)): raise ctypes.WinError(ctypes.get_last_error())",
  "        if values[0] & 0x400: raise RuntimeError('reparse point is not authorized')",
  "        return handle, values",
  "    def parent(expected):",
  "        drive, tail = ntpath.splitdrive(expected['path'])",
  "        current = drive + '\\\\'",
  "        handle, values = opened(current, 0x80, 3, 0x02200000)",
  "        for part in tail.split('\\\\'):",
  "            if part:",
  "                current = ntpath.join(current, part)",
  "                handle, values = opened(current, 0x80, 3, 0x02200000)",
  "        if not values[0] & 0x10 or str(values[7]) != expected['deviceId'] or str((values[11] << 32) | values[12]) != expected['inode']: raise RuntimeError('parent directory changed')",
  "        return handle",
  "    parent(proof['sourceParent'])",
  "    destination = parent(proof['targetParent'])",
  "    source_handle, values = opened(source, 0x80010000, 1, 0x00200000)",
  "    fd = msvcrt.open_osfhandle(source_handle, os.O_RDONLY | os.O_BINARY)",
  "    verify_source(fd)",
  "    if verify_only: sys.exit(0)",
  "    name = target",
  "    class RenameInfo(ctypes.Structure):",
  "        _fields_ = [('Flags', ctypes.c_uint32), ('RootDirectory', ctypes.c_void_p), ('FileNameLength', ctypes.c_uint32), ('FileName', ctypes.c_wchar * (len(name.encode('utf-16-le')) // 2 + 1))]",
  "    value = RenameInfo()",
  "    value.Flags, value.RootDirectory, value.FileNameLength, value.FileName = 0, None, len(name.encode('utf-16-le')), name",
  "    rename = kernel.SetFileInformationByHandle",
  "    rename.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]",
  "    rename.restype = ctypes.c_int",
  "    if not rename(source_handle, 3, ctypes.byref(value), ctypes.sizeof(value)): raise ctypes.WinError(ctypes.get_last_error())",
  "else:",
  "    raise RuntimeError('anchored no-replace move is unavailable on this platform')",
].join("\n");

interface MoveAnchors {
  sourceParent: { path: string; deviceId: string; inode: string };
  targetParent: { path: string; deviceId: string; inode: string };
  source: SourceObjectIdentity;
  sha256: string;
}

/**
 * S3 — test/diagnostic observer for complete-content reads (full SHA-256 snapshots, streaming
 * copies and the native digest-bound rename). Lets tests prove a reviewed rename reads the file a
 * bounded number of times instead of ~10x. Production never installs an observer.
 */
let fullContentReadObserver: ((filePath: string, kind: string) => void) | undefined;
export function observeFullContentReads(observer?: (filePath: string, kind: string) => void): void {
  fullContentReadObserver = observer;
}
function noteFullContentRead(filePath: string, kind: string): void {
  fullContentReadObserver?.(filePath, kind);
}

/**
 * S3 — cheap identity fence: (dev, ino, type, size, nlink, mtimeNs) of the object AT a path
 * (lstat, never following links). A digest proven for one fence is reused while the fence is
 * unchanged instead of re-reading every byte. ctime is deliberately excluded: rename and chmod
 * update it without touching content.
 */
export interface ContentFence {
  deviceId: string;
  inode: string;
  type: FileObjectType;
  sizeBytes: number;
  linkCount: number;
  mtimeNs: string;
}

function fenceOf(stats: fs.BigIntStats): ContentFence {
  return {
    deviceId: String(stats.dev),
    inode: String(stats.ino),
    type: stats.isSymbolicLink()
      ? "symlink"
      : stats.isDirectory()
        ? "dir"
        : stats.isFile()
          ? "file"
          : "other",
    sizeBytes: Number(stats.size),
    linkCount: Number(stats.nlink),
    mtimeNs: String(stats.mtimeNs),
  };
}

export async function lstatFence(filePath: string): Promise<ContentFence> {
  return fenceOf(await fsp.lstat(filePath, { bigint: true }));
}

/** Transfer an owned descriptor without ever releasing the inode between bindings.
 * shfs can cache nlink=2 at the new name until the creator descriptor is released.
 * Only that temporary FUSE observation is tolerated; both final observations must be exclusive.
 * This opens no new ownership: the caller must already retain the reviewed regular object.
 */
export async function handoffOwnedFileHandle(
  previous: FileHandle,
  targetPath: string,
  expected: ContentFence
): Promise<FileHandle> {
  const original = fenceOf(await previous.stat({ bigint: true }));
  if (expected.type !== "file" || expected.linkCount !== 1 || !sameFence(original, expected))
    throw new Error("Owned descriptor changed or is not exclusive");
  const next = await fsp.open(
    targetPath,
    fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  );
  try {
    const opened = fenceOf(await next.stat({ bigint: true }));
    if (
      !sameFence({ ...opened, linkCount: 1 }, expected) ||
      (opened.linkCount !== 1 &&
        (opened.linkCount !== 2 || (await fsp.statfs(targetPath)).type !== 0x65735546)) ||
      !sameFence(fenceOf(await previous.stat({ bigint: true })), expected)
    )
      throw new Error("Replacement descriptor changed or is not exclusive");
    // next pins the same inode before previous is released: no inode-reuse/adoption gap.
    await previous.close();
    if (
      !sameFence(fenceOf(await next.stat({ bigint: true })), expected) ||
      !sameFence(await lstatFence(targetPath), expected)
    )
      throw new Error("Placed descriptor changed or is not exclusive");
    return next;
  } catch (error) {
    await next.close();
    throw error;
  }
}

export function sameFence(a: ContentFence, b: ContentFence): boolean {
  return (
    a.deviceId === b.deviceId &&
    a.inode === b.inode &&
    a.type === b.type &&
    a.sizeBytes === b.sizeBytes &&
    a.linkCount === b.linkCount &&
    a.mtimeNs === b.mtimeNs
  );
}

export function fenceIdentity(fence: ContentFence): SourceObjectIdentity {
  return {
    deviceId: fence.deviceId,
    inode: fence.inode,
    type: fence.type,
    sizeBytes: fence.sizeBytes,
    linkCount: fence.linkCount,
  };
}

const NO_DIRECTORY_FSYNC = new Set([
  "EINVAL",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EISDIR",
  "EBADF",
  "EPERM",
  "EACCES",
]);

/**
 * S5 — make a directory entry change (a placing rename/link, an unlink) durable before the next
 * destructive step relies on it. Best-effort where the platform or filesystem has no directory
 * fsync (Windows; some FUSE/network mounts report EINVAL/ENOTSUP): those are skipped, real I/O
 * errors still surface.
 */
export async function fsyncDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  let handle: FileHandle;
  try {
    handle = await fsp.open(directory, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
  } catch (error) {
    if (NO_DIRECTORY_FSYNC.has((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
  try {
    await handle.sync();
  } catch (error) {
    if (!NO_DIRECTORY_FSYNC.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally {
    await handle.close();
  }
}

async function fsyncParents(...paths: string[]): Promise<void> {
  for (const directory of new Set(paths.map((value) => path.dirname(path.resolve(value)))))
    await fsyncDirectory(directory);
}

/**
 * S7 — the filesystem rejected renameat2(RENAME_NOREPLACE) itself (EINVAL/ENOSYS/EOPNOTSUPP), for
 * example Unraid shfs (FUSE): probed on the real host 2026-10-29, renameat2 returns EINVAL while
 * link(2) refuses an occupied target with EEXIST and keeps (dev, ino). Nothing was moved.
 */
export class NoReplaceRenameUnsupportedError extends Error {
  constructor(readonly code: "EINVAL" | "ENOSYS" | "EOPNOTSUPP") {
    super(`kernel no-replace rename is unsupported on this filesystem (${code})`);
    this.name = "NoReplaceRenameUnsupportedError";
  }
}

/**
 * S7 — the link(2) fallback placed the target but could not remove the source name (or the source
 * name no longer refers to the linked object). Both names may exist; the journaled intent lets a
 * resume finish the move only while both still resolve to the same recorded (dev, ino).
 */
export class LinkedMoveIncompleteError extends Error {
  constructor(sourcePath: string, detail: string) {
    super(`linked no-replace move incomplete for ${sourcePath}: ${detail}`);
    this.name = "LinkedMoveIncompleteError";
  }
}

/** S7 — write-ahead evidence of a link(2)+unlink(2) move, journaled before the link is created. */
export interface LinkedMoveIntent {
  sourcePath: string;
  targetPath: string;
  deviceId: string;
  inode: string;
  /** P3-3 — the source's link count when the move started (source + target = linkCount + 1). */
  linkCount?: number;
}

const UNSUPPORTED_RENAME_ERRNO: Record<string, NoReplaceRenameUnsupportedError["code"]> = {
  "22": "EINVAL",
  "38": "ENOSYS",
  "95": "EOPNOTSUPP",
};

/** Test seams for S7: inject the native rename result and a crash between link and unlink. */
export interface NoReplaceMoveTestHooks {
  /** Replaces the native helper (`mode` "verify-only" = anchored checks without renaming). */
  nativeRename?: (
    sourcePath: string,
    targetPath: string,
    mode: "rename" | "verify-only"
  ) => Promise<void>;
  /** Replaces the link phase's result (e.g. inject LINK_FAILED/EXDEV); undefined = run it. */
  linkPhase?: (sourcePath: string, targetPath: string) => Promise<LinkedPhaseResult | undefined>;
  /** Replaces the cross-device source unlink (inject an unlink that throws after removing). */
  unlinkSource?: (sourcePath: string) => Promise<void>;
  /** Runs after a cross-device move unlinked its source (inject a post-commit fsync failure). */
  afterSourceUnlink?: (sourcePath: string) => Promise<void>;
  /** Runs after the journal intent, before the fallback's link phase (race injection). */
  beforeLink?: (sourcePath: string, targetPath: string) => Promise<void>;
  /** Runs after the fallback's link + identity check + target dir fsync, before the retire phase. */
  afterLink?: (sourcePath: string, targetPath: string) => Promise<void>;
}
let noReplaceMoveTestHooks: NoReplaceMoveTestHooks | undefined;
export function setNoReplaceMoveTestHooks(hooks?: NoReplaceMoveTestHooks): void {
  noReplaceMoveTestHooks = hooks;
}

/**
 * S7 — devices whose filesystem rejected renameat2(RENAME_NOREPLACE). Same lifetime as the S14
 * topology cache (30 min; `clearTopologyCache` clears both): a filesystem capability, so keyed by
 * device id alone (shfs reports one device for every user share and behaves the same in all).
 */
const RENAME_NOREPLACE_CACHE_TTL_MS = 30 * 60 * 1000;
const renameNoReplaceUnsupported = new Map<string, number>();
export function renameNoReplaceKnownUnsupported(deviceId: string): boolean {
  const at = renameNoReplaceUnsupported.get(deviceId);
  if (at === undefined) return false;
  if (Date.now() - at > RENAME_NOREPLACE_CACHE_TTL_MS) {
    renameNoReplaceUnsupported.delete(deviceId);
    return false;
  }
  return true;
}
export function forgetRenameNoReplaceSupport(): void {
  renameNoReplaceUnsupported.clear();
}

async function renameNoReplace(
  sourcePath: string,
  targetPath: string,
  anchors?: MoveAnchors,
  signal?: AbortSignal,
  verifyOnly = false
): Promise<void> {
  const hook = noReplaceMoveTestHooks?.nativeRename;
  if (hook) {
    signal?.throwIfAborted();
    return hook(sourcePath, targetPath, verifyOnly ? "verify-only" : "rename");
  }
  if (process.platform !== "linux" && process.platform !== "win32") {
    throw new Error("atomic no-replace move is unavailable on this platform");
  }
  if (verifyOnly && !anchors) throw new Error("verify-only requires anchored parents");
  const timeout = anchors
    ? Math.min(3_600_000, 30_000 + Math.ceil(anchors.source.sizeBytes / (20 * 1024 * 1024)) * 1000)
    : 30_000;
  try {
    signal?.throwIfAborted();
    if (anchors) noteFullContentRead(sourcePath, "native-rename");
    await execFileAsync(
      process.platform === "win32" ? "python" : "python3",
      anchors
        ? [
            "-I",
            "-c",
            ANCHORED_NO_REPLACE_RENAME,
            sourcePath,
            targetPath,
            JSON.stringify(anchors),
            ...(verifyOnly ? ["verify-only"] : []),
          ]
        : ["-I", "-c", NO_REPLACE_RENAME, sourcePath, targetPath],
      { windowsHide: true, timeout, maxBuffer: 8192, ...(signal ? { signal } : {}) }
    );
  } catch (error) {
    const failure = error as { stderr?: string; killed?: boolean; code?: string | number };
    const unsupported =
      process.platform === "linux" && !signal?.aborted && !failure.killed
        ? /\[Errno (\d+)\] renameat2:/.exec(failure.stderr ?? "")
        : null;
    const code = unsupported ? UNSUPPORTED_RENAME_ERRNO[unsupported[1]!] : undefined;
    if (code) throw new NoReplaceRenameUnsupportedError(code);
    const detail = signal?.aborted
      ? "execution cancelled"
      : failure.killed
        ? "verification timed out"
        : (failure.stderr?.trim().split("\n").at(-1)?.slice(0, 300) ??
          String(failure.code ?? "native operation failed"));
    throw new Error(`Verified no-replace move refused: ${detail}`);
  }
}

/**
 * S7 — the link(2)+unlink(2) fallback, descriptor-anchored on Linux: parents are opened (and, for
 * reviewed moves, walked component by component with O_NOFOLLOW and identity-checked); every
 * operation is relative to those dirfds. Windows (development only) uses pathnames. One phase per
 * invocation so the caller's journal and test seams run between link and retire.
 */
const LINKED_MOVE = [
  "import errno, json, os, stat, sys",
  "spec = json.loads(sys.argv[1])",
  "WIN = sys.platform == 'win32'",
  "def out(status, **extra):",
  "    print(json.dumps(dict(status=status, **extra)))",
  "    sys.exit(0)",
  "def ident(st):",
  "    return (str(st.st_dev & 0xffffffff if WIN else st.st_dev), str(st.st_ino))",
  "want = (spec['deviceId'], spec['inode'])",
  "links = int(spec['linkCount'])",
  "src_path, dst_path = spec['sourcePath'], spec['targetPath']",
  "src_name, dst_name = os.path.basename(src_path), os.path.basename(dst_path)",
  "if not WIN:",
  "    def parent(p, expected):",
  "        if expected:",
  "            fd = os.open('/', os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)",
  "            for part in expected['path'].split('/'):",
  "                if part: fd = os.open(part, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)",
  "            if ident(os.fstat(fd)) != (expected['deviceId'], expected['inode']): out('PARENT_CHANGED')",
  "            return fd",
  "        return os.open(os.path.dirname(p) or '.', os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)",
  "    S, D = parent(src_path, spec.get('sourceParent')), parent(dst_path, spec.get('targetParent'))",
  "    def lst(name, d): return os.stat(name, dir_fd=d, follow_symlinks=False)",
  "    def link(a, da, b, db): os.link(a, b, src_dir_fd=da, dst_dir_fd=db, follow_symlinks=False)",
  "    def unlink(name, d): os.unlink(name, dir_fd=d)",
  "    def rename(a, b, d): os.rename(a, b, src_dir_fd=d, dst_dir_fd=d)",
  "    def sync(d):",
  "        try:",
  "            fd = os.open('.', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=d)",
  "        except OSError as e:",
  "            if e.errno in (errno.EINVAL, errno.EOPNOTSUPP, errno.EACCES, errno.EPERM): return",
  "            raise",
  "        try: os.fsync(fd)",
  "        except OSError as e:",
  "            if e.errno not in (errno.EINVAL, errno.EOPNOTSUPP, errno.EBADF): raise",
  "        finally: os.close(fd)",
  "else:",
  "    def parent(p, expected):",
  "        d = os.path.dirname(p)",
  "        if expected and ident(os.stat(d, follow_symlinks=False)) != (expected['deviceId'], expected['inode']): out('PARENT_CHANGED')",
  "        return d",
  "    S, D = parent(src_path, spec.get('sourceParent')), parent(dst_path, spec.get('targetParent'))",
  "    def lst(name, d): return os.stat(os.path.join(d, name), follow_symlinks=False)",
  "    def link(a, da, b, db): os.link(os.path.join(da, a), os.path.join(db, b))",
  "    def unlink(name, d): os.unlink(os.path.join(d, name))",
  "    def rename(a, b, d): os.rename(os.path.join(d, a), os.path.join(d, b))",
  "    def sync(d): pass",
  "def try_lst(name, d):",
  "    try: return lst(name, d)",
  "    except FileNotFoundError: return None",
  "def reg(st): return stat.S_ISREG(st.st_mode)",
  "def commit_sync(d):",
  "    # the step is committed: an fsync failure only leaves its durability unconfirmed",
  "    try:",
  "        sync(d)",
  "        return {}",
  "    except OSError as e:",
  "        return {'durability': 'unconfirmed', 'errno': errno.errorcode.get(e.errno, str(e.errno))}",
  "if spec['phase'] == 'link':",
  "    before = try_lst(src_name, S)",
  "    if before is None or ident(before) != want or not reg(before): out('SOURCE_REPLACED')",
  "    if before.st_nlink != links: out('LINK_COUNT_CHANGED', nlink=before.st_nlink + 1)",
  "    try: link(src_name, S, dst_name, D)",
  "    except FileExistsError: out('TARGET_OCCUPIED')",
  "    except OSError as e: out('LINK_FAILED', errno=errno.errorcode.get(e.errno, str(e.errno)))",
  "    placed = lst(dst_name, D)",
  "    def drop_own_link():",
  "        # remove only the name this call created: park it under a private name, re-prove that",
  "        # the parked name and the source are the object just linked, then unlink the parked name",
  "        held_name = '.mediarr-unlink-' + spec['token']",
  "        if try_lst(held_name, D) is not None: return",
  "        try: rename(dst_name, held_name, D)",
  "        except OSError: return",
  "        held = lst(held_name, D)",
  "        source_now = try_lst(src_name, S)",
  "        if ident(held) == ident(placed) and source_now is not None and ident(source_now) == ident(placed):",
  "            unlink(held_name, D)",
  "            return",
  "        try: link(held_name, D, dst_name, D)",
  "        except OSError: return",
  "        unlink(held_name, D)",
  "    if ident(placed) != want or not reg(placed):",
  "        drop_own_link()",
  "        out('SOURCE_REPLACED')",
  "    if placed.st_nlink != links + 1:",
  "        drop_own_link()",
  "        out('LINK_COUNT_CHANGED', nlink=placed.st_nlink)",
  "    out('ok', **commit_sync(D))",
  "if spec['phase'] == 'retire':",
  "    import signal",
  "    for sig in ('SIGTERM', 'SIGINT', 'SIGHUP'):",
  "        if hasattr(signal, sig): signal.signal(getattr(signal, sig), signal.SIG_IGN)",
  "    private = '.mediarr-retire-' + spec['token']",
  "    parked_path = os.path.join(os.path.dirname(src_path), private)",
  "    placed = try_lst(dst_name, D)",
  "    target_ok = placed is not None and ident(placed) == want",
  "    parked = try_lst(private, S)",
  "    current = try_lst(src_name, S)",
  "    if parked is not None:",
  "        # an earlier retire of this intent stopped after parking: settle it first, by identity",
  "        if ident(parked) != want:",
  "            if current is not None: out('PARKED_REVIEW', parked=parked_path, nlink=parked.st_nlink)",
  "            # a foreign object was parked and its name is free again: give it back",
  "            try: link(private, S, src_name, S)",
  "            except OSError: out('PARKED_REVIEW', parked=parked_path, nlink=parked.st_nlink)",
  "            unlink(private, S)",
  "            commit_sync(S)",
  "            current = try_lst(src_name, S)",
  "        elif current is None:",
  "            if target_ok and reg(parked) and parked.st_nlink == links + 1:",
  "                unlink(private, S)",
  "                out('ok', **commit_sync(S))",
  "            if not target_ok:",
  "                # the target vanished: the parked name may be the last one; give the source back",
  "                try: link(private, S, src_name, S)",
  "                except OSError: out('PARKED_REVIEW', parked=parked_path, nlink=parked.st_nlink)",
  "                unlink(private, S)",
  "                commit_sync(S)",
  "                out('TARGET_CHANGED')",
  "            out('PARKED_REVIEW', parked=parked_path, nlink=parked.st_nlink)",
  "        elif ident(current) == want and reg(parked) and parked.st_nlink == links + 2:",
  "            # interrupted after linking the name back: the private name is a provable duplicate",
  "            unlink(private, S)",
  "            commit_sync(S)",
  "            current = try_lst(src_name, S)",
  "        else:",
  "            out('PARKED_REVIEW', parked=parked_path, nlink=parked.st_nlink)",
  "    if not target_ok: out('TARGET_CHANGED')",
  "    if current is None: out('SOURCE_GONE')",
  "    if ident(current) != want or not reg(current): out('SOURCE_REPLACED')",
  "    if current.st_nlink != links + 1: out('LINK_COUNT_CHANGED', nlink=current.st_nlink)",
  "    rename(src_name, private, S)",
  "    parked = lst(private, S)",
  "    if ident(parked) == want and reg(parked) and parked.st_nlink == links + 1:",
  "        unlink(private, S)",
  "        out('ok', **commit_sync(S))",
  "    # the name changed between the check and the rename: put it back, never replacing anything",
  "    try: link(private, S, src_name, S)",
  "    except OSError: out('PARKED_REVIEW', parked=parked_path, nlink=parked.st_nlink)",
  "    unlink(private, S)",
  "    commit_sync(S)",
  "    out('SOURCE_REPLACED' if ident(parked) != want else 'LINK_COUNT_CHANGED', nlink=parked.st_nlink)",
  "raise RuntimeError('unknown linked-move phase')",
].join("\n");

const LINKED_PHASE_STATUSES = new Set([
  "ok",
  "SOURCE_REPLACED",
  "TARGET_OCCUPIED",
  "LINK_FAILED",
  "LINK_COUNT_CHANGED",
  "PARENT_CHANGED",
  "TARGET_CHANGED",
  "SOURCE_GONE",
  "PARKED_REVIEW",
]);

export interface LinkedPhaseResult {
  status: string;
  errno?: string;
  /** "unconfirmed": the step committed but its directory fsync failed */
  durability?: string;
  parked?: string;
  nlink?: number;
}

/**
 * P2-1 — the private retire name is derived from the journaled intent (paths + identity), so the
 * intent record IS the journal of the private name: any recovery that holds the intent can find
 * and settle a name parked by an interrupted retire.
 */
export function linkedMoveToken(intent: LinkedMoveIntent): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        path.resolve(intent.sourcePath),
        path.resolve(intent.targetPath),
        intent.deviceId,
        intent.inode,
      ])
    )
    .digest("hex")
    .slice(0, 32);
}

/** Where an interrupted retire of `intent` parks the source name. */
export function linkedMoveParkedPath(intent: LinkedMoveIntent): string {
  return path.join(path.dirname(intent.sourcePath), `.mediarr-retire-${linkedMoveToken(intent)}`);
}

async function runLinkedPhase(
  phase: "link" | "retire",
  intent: LinkedMoveIntent,
  linkCount: number,
  anchors: MoveAnchors | undefined,
  signal?: AbortSignal
): Promise<LinkedPhaseResult> {
  signal?.throwIfAborted();
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      process.platform === "win32" ? "python" : "python3",
      [
        "-I",
        "-c",
        LINKED_MOVE,
        JSON.stringify({
          phase,
          sourcePath: intent.sourcePath,
          targetPath: intent.targetPath,
          deviceId: intent.deviceId,
          inode: intent.inode,
          linkCount,
          token: linkedMoveToken(intent),
          ...(anchors
            ? { sourceParent: anchors.sourceParent, targetParent: anchors.targetParent }
            : {}),
        }),
      ],
      // P2-1 — retire is a short critical section (rename → prove → unlink or link back): it is
      // never aborted by the caller's signal or a short timeout, and the helper ignores SIGTERM.
      phase === "retire"
        ? { windowsHide: true, timeout: 600_000, maxBuffer: 8192 }
        : { windowsHide: true, timeout: 30_000, maxBuffer: 8192, ...(signal ? { signal } : {}) }
    ));
  } catch (error) {
    const failure = error as { stderr?: string; killed?: boolean };
    const detail = signal?.aborted
      ? "execution cancelled"
      : failure.killed
        ? "linked move timed out"
        : (failure.stderr?.trim().split("\n").at(-1)?.slice(0, 300) ?? "linked move failed");
    throw new Error(`Verified no-replace move refused: ${detail}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    value = null;
  }
  if (
    !value ||
    typeof value !== "object" ||
    typeof (value as LinkedPhaseResult).status !== "string" ||
    !LINKED_PHASE_STATUSES.has((value as LinkedPhaseResult).status)
  )
    throw new Error("Verified no-replace move refused: invalid linked-move result");
  return value as LinkedPhaseResult;
}

/**
 * S7 / P3-3 — link(2) refused the placement with EXDEV (e.g. two Unraid user shares: one shfs
 * device id, but no links between shares). Nothing was placed; a caller that allows it continues
 * with the verified cross-device copy, a same-device-only caller refuses with this reason code.
 */
export class LinkFallbackCrossDeviceError extends Error {
  constructor() {
    super(`Verified no-replace move refused: ${linkFallbackFailure("EXDEV")}`);
    this.name = "LinkFallbackCrossDeviceError";
  }
}

/** S7 / P3-3 — the reason code for a link(2) the fallback could not perform. */
export function linkFallbackFailure(errnoName: string | undefined): string {
  return errnoName === "EXDEV"
    ? "LINK_FALLBACK_EXDEV: renameat2(RENAME_NOREPLACE) is unsupported and link(2) refuses this cross-directory placement (EXDEV) — on Unraid keep source and target inside one share"
    : `LINK_FALLBACK_UNSUPPORTED: renameat2(RENAME_NOREPLACE) is unsupported and link(2) failed (${errnoName ?? "unknown"})`;
}

/**
 * S7 — retire the source NAME of a linked move. Only the recorded regular file with exactly
 * `linkCount + 1` names (source + target) is touched: its name is parked under the intent's
 * private name and that parked name is unlinked after a re-proof; a name that changed in between is
 * linked back without replacing anything. Anything else at the source name is never parked.
 * Idempotent: a name parked by an interrupted retire of the same intent is settled first. Not
 * abortable (P2-1). Exported for every journaled recovery (executor, recycle, quarantine).
 *
 * - "ok": the source name is gone, the object lives on under the target name
 * - "source-gone": no source name and nothing parked (an earlier retire completed)
 * - "foreign": the source name holds a different object, left untouched — the move is complete
 * - { review }: hardlinks changed, the target changed, or a parked name needs an operator
 */
export async function retireLinkedSource(
  intent: LinkedMoveIntent,
  linkCount: number,
  options: { anchors?: MoveAnchors; onDurabilityUnconfirmed?: (error: unknown) => void } = {}
): Promise<"ok" | "source-gone" | "foreign" | { review: string }> {
  const result = await runLinkedPhase("retire", intent, linkCount, options.anchors);
  if (result.durability === "unconfirmed")
    options.onDurabilityUnconfirmed?.(new Error(`directory fsync failed (${result.errno ?? "?"})`));
  if (result.status === "ok") return "ok";
  if (result.status === "SOURCE_GONE") return "source-gone";
  if (result.status === "SOURCE_REPLACED") return "foreign";
  const reasons: Record<string, string> = {
    LINK_COUNT_CHANGED: `LINK_COUNT_CHANGED: the moved file has ${result.nlink ?? "?"} names, expected ${linkCount + 1} (source + target) — another hardlink appeared; the source name was kept`,
    TARGET_CHANGED:
      "TARGET_CHANGED: the placed target is no longer the linked object; the source name was kept",
    PARENT_CHANGED: "PARENT_CHANGED: a move parent directory changed; nothing was touched",
    PARKED_REVIEW: `PARKED_REVIEW: a source name is parked at ${result.parked ?? "a private name"} and cannot be settled automatically (the source path was re-created or the file has ${result.nlink ?? "?"} names); nothing was deleted`,
  };
  return { review: reasons[result.status] ?? result.status };
}

/**
 * S7 — same-device no-replace move where renameat2(RENAME_NOREPLACE) is unsupported. Journaled
 * write-ahead (`onLinkedMoveIntent`, required — P3-1), then link (EEXIST = the NOREPLACE refusal;
 * dst must be the reviewed (dev, ino) with linkCount + 1 names; dst dir fsynced), then the source
 * name is retired by `retireLinkedSource`. Never falls back to rename(2) over an occupant.
 */
async function linkedNoReplaceMove(
  sourcePath: string,
  targetPath: string,
  expected: { deviceId: string; inode: string; linkCount?: number },
  anchors: MoveAnchors | undefined,
  options: VerifiedMoveOptions
): Promise<void> {
  if (!options.onLinkedMoveIntent)
    throw new Error(
      "Verified no-replace move refused: LINK_FALLBACK_UNJOURNALED: renameat2(RENAME_NOREPLACE) is unsupported and this caller keeps no journal for a link+unlink move"
    );
  const linkCount = expected.linkCount ?? 1;
  const intent: LinkedMoveIntent = {
    sourcePath,
    targetPath,
    deviceId: expected.deviceId,
    inode: expected.inode,
    linkCount,
  };
  options.signal?.throwIfAborted();
  await options.onLinkedMoveIntent(intent);
  await noReplaceMoveTestHooks?.beforeLink?.(sourcePath, targetPath);
  const linked =
    (await noReplaceMoveTestHooks?.linkPhase?.(sourcePath, targetPath)) ??
    (await runLinkedPhase("link", intent, linkCount, anchors, options.signal));
  switch (linked.status) {
    case "ok":
      if (linked.durability === "unconfirmed")
        options.onDurabilityUnconfirmed?.(
          new Error(`target directory fsync failed (${linked.errno ?? "?"})`)
        );
      break;
    case "TARGET_OCCUPIED":
      throw new PlacementTargetOccupiedError(targetPath);
    case "SOURCE_REPLACED":
      throw new LinkedSourceReplacedError(
        sourcePath,
        "the source name no longer holds the reviewed object"
      );
    case "LINK_COUNT_CHANGED":
      throw new LinkedSourceReplacedError(
        sourcePath,
        `source hardlink ownership changed (${(linked.nlink ?? 1) - 1} names, expected ${linkCount})`
      );
    case "PARENT_CHANGED":
      throw new MoveSourceChangedAtRenameError(
        sourcePath,
        `move parent directory changed before linked placement: ${sourcePath}`
      );
    case "LINK_FAILED":
      if (linked.errno === "EXDEV") throw new LinkFallbackCrossDeviceError();
      throw new Error(`Verified no-replace move refused: ${linkFallbackFailure(linked.errno)}`);
    default:
      throw new Error(`Verified no-replace move refused: ${linked.status}`);
  }
  await noReplaceMoveTestHooks?.afterLink?.(sourcePath, targetPath);
  // Linking preserved both names; retirement still requires current source-consuming authority.
  await (options.beforeSourceUnlink ?? options.beforeRename)?.();
  const retired = await retireLinkedSource(intent, linkCount, {
    ...(anchors ? { anchors } : {}),
    ...(options.onDurabilityUnconfirmed
      ? { onDurabilityUnconfirmed: options.onDurabilityUnconfirmed }
      : {}),
  });
  if (retired === "foreign")
    throw new LinkedMoveIncompleteError(
      sourcePath,
      "SOURCE_REPLACED: a different object took the source name after the link; it was left untouched (the reviewed file is at the target)"
    );
  if (typeof retired === "object") throw new LinkedMoveIncompleteError(sourcePath, retired.review);
}

/**
 * S7 — the same-device no-replace move: kernel renameat2(RENAME_NOREPLACE) (MoveFileExW on
 * Windows), or the journaled link+unlink fallback on filesystems that reject it (cached per device).
 */
async function moveNoReplace(
  sourcePath: string,
  targetPath: string,
  expected: { deviceId: string; inode: string; linkCount?: number },
  anchors: MoveAnchors | undefined,
  options: VerifiedMoveOptions
): Promise<void> {
  if (renameNoReplaceKnownUnsupported(expected.deviceId)) {
    // Anchored moves still run the native descriptor-bound source verification, without renaming.
    if (anchors && options.onLinkedMoveIntent)
      await renameNoReplace(sourcePath, targetPath, anchors, options.signal, true);
    return linkedNoReplaceMove(sourcePath, targetPath, expected, anchors, options);
  }
  try {
    await renameNoReplace(sourcePath, targetPath, anchors, options.signal);
  } catch (error) {
    if (!(error instanceof NoReplaceRenameUnsupportedError)) throw error;
    renameNoReplaceUnsupported.set(expected.deviceId, Date.now());
    // The anchored helper verified the source digest before its renameat2 call failed.
    return linkedNoReplaceMove(sourcePath, targetPath, expected, anchors, options);
  }
}

/**
 * Low-level filesystem primitives for the journal executor. Each primitive is small, explicit
 * and verifiable — no compound "moveFile that sometimes copies" (the donor anti-pattern).
 */

/** Cheap content fingerprint: sha256 over (size ‖ first 64KiB ‖ last 64KiB). Catches
 * truncation/header corruption at O(1) cost on multi-GB media; full-hash verification is a
 * policy upgrade, not the default. */
export async function quickHash(filePath: string): Promise<string> {
  const stat = await fsp.stat(filePath);
  const hash = createHash("sha256");
  hash.update(String(stat.size));
  const fh = await fsp.open(filePath, "r");
  try {
    const head = Buffer.alloc(Math.min(65536, stat.size));
    await fh.read(head, 0, head.length, 0);
    hash.update(head);
    if (stat.size > 65536) {
      const tail = Buffer.alloc(Math.min(65536, stat.size - 65536));
      await fh.read(tail, 0, tail.length, stat.size - tail.length);
      hash.update(tail);
    }
  } finally {
    await fh.close();
  }
  return hash.digest("hex");
}

export interface StatIdentity {
  sizeBytes: number;
  deviceId: string;
  inode: string;
  linkCount: number;
  mtime: string;
}

export async function statIdentity(filePath: string): Promise<StatIdentity> {
  const s = await fsp.stat(filePath, { bigint: true });
  return {
    sizeBytes: Number(s.size),
    deviceId: String(s.dev),
    inode: String(s.ino),
    linkCount: Number(s.nlink),
    mtime: new Date(Number(s.mtimeMs)).toISOString(),
  };
}

export type FileObjectType = "file" | "dir" | "symlink" | "other";

export interface SourceObjectIdentity {
  deviceId: string;
  inode: string;
  type: FileObjectType;
  sizeBytes: number;
  /**
   * Optional hardlink-count fence. Legacy stored identities may omit it; fresh filesystem
   * observations include it so destructive source-consuming operations can reject link-count drift.
   */
  linkCount?: number;
}

/**
 * V3-H8 — the identity of the object AT a path, via `lstat` (does NOT follow symlinks). This is the
 * (dev, ino, type, size) the plan records and the executor re-checks immediately before a
 * source-consuming syscall, so a path swapped to a different inode/type since planning is refused.
 */
export async function lstatSourceIdentity(filePath: string): Promise<SourceObjectIdentity> {
  const s = await fsp.lstat(filePath, { bigint: true });
  const type: FileObjectType = s.isSymbolicLink()
    ? "symlink"
    : s.isDirectory()
      ? "dir"
      : s.isFile()
        ? "file"
        : "other";
  return {
    deviceId: String(s.dev),
    inode: String(s.ino),
    type,
    sizeBytes: Number(s.size),
    linkCount: Number(s.nlink),
  };
}

export function sameSourceObject(a: SourceObjectIdentity, b: SourceObjectIdentity): boolean {
  return (
    a.deviceId === b.deviceId &&
    a.inode === b.inode &&
    a.type === b.type &&
    a.sizeBytes === b.sizeBytes &&
    (a.linkCount === undefined || b.linkCount === undefined || a.linkCount === b.linkCount)
  );
}

/**
 * S8 — what a (dev, ino) identity fence observed at a path. `drift-reverified` / `drift-unproven`
 * mean the identity changed while the path, type, size, link count (and mtime when recorded) still
 * match — e.g. the Unraid mover rewriting a file from cache to array. Neither authorizes a
 * destructive step: the recorded identity evidence is stale and the work becomes review/re-plan.
 */
export type IdentityFenceObservation =
  | { status: "same" }
  | { status: "missing" }
  | { status: "replaced"; current: SourceObjectIdentity }
  | {
      status: "drift-reverified";
      current: SourceObjectIdentity;
      sha256: string;
      mtimeNs: string;
    }
  | { status: "drift-unproven"; current: SourceObjectIdentity; reason: string };

export interface RecordedIdentityEvidence extends SourceObjectIdentity {
  /** Recorded mtime (ns since epoch); compared at millisecond precision when present. */
  mtimeNs?: string;
  /** The stored complete-content proof the drift must be re-verified against. */
  sha256?: string;
}

/**
 * S8 — re-verify a path whose (dev, ino) no longer matches recorded evidence. Pure observation:
 * reads (lstat + at most one full SHA-256), never writes. Callers keep refusing the destructive step
 * for every status except `same`; a re-proven hash only lets them refresh the identity evidence
 * (re-plan / re-observe) instead of treating the file as a foreign replacement.
 */
export async function observeIdentityFence(
  filePath: string,
  recorded: RecordedIdentityEvidence,
  signal?: AbortSignal
): Promise<IdentityFenceObservation> {
  const current = await lstatSourceIdentity(filePath).catch(() => null);
  if (!current) return { status: "missing" };
  if (current.deviceId === recorded.deviceId && current.inode === recorded.inode)
    return { status: "same" };
  const mtimeMs = (ns: string) => BigInt(ns) / 1_000_000n;
  const fileStats = await fsp.lstat(filePath, { bigint: true }).catch(() => null);
  if (
    current.type !== "file" ||
    recorded.type !== "file" ||
    current.sizeBytes !== recorded.sizeBytes ||
    (recorded.linkCount !== undefined && current.linkCount !== recorded.linkCount) ||
    !fileStats ||
    (recorded.mtimeNs !== undefined &&
      mtimeMs(String(fileStats.mtimeNs)) !== mtimeMs(recorded.mtimeNs))
  )
    return { status: "replaced", current };
  if (!recorded.sha256)
    return {
      status: "drift-unproven",
      current,
      reason: "no stored full SHA-256 to re-verify the drifted identity against",
    };
  const snapshot = await sourceContentSnapshot(filePath, current, signal).catch(() => null);
  signal?.throwIfAborted();
  if (!snapshot)
    return {
      status: "drift-unproven",
      current,
      reason: "content changed while the drifted identity was being re-verified",
    };
  if (snapshot.sha256 !== recorded.sha256) return { status: "replaced", current };
  return {
    status: "drift-reverified",
    current: snapshot.identity,
    sha256: snapshot.sha256,
    mtimeNs: snapshot.mtimeNs,
  };
}

export interface VerifiedMoveOptions {
  /** Owned producers may transfer a retained handle after retirement, before normal postchecks. */
  afterSourceRetired?: (
    sourcePath: string,
    targetPath: string,
    expected: ContentFence
  ) => Promise<void>;
  signal?: AbortSignal;
  /** Bind reviewed rename parents to native handles rather than re-resolving pathnames. */
  anchorParents?: boolean;
  expectedSource?: SourceObjectIdentity;
  expectedSourceSha256?: string;
  expectedSourceMtime?: string;
  /** Reviewed destructive flows must not use the copy-then-unlink path. */
  requireSameDevice?: boolean;
  /** Test seam for a destination created after the first occupancy check. */
  beforeReserve?: () => Promise<void>;
  /** Test seam immediately before the atomic same-device no-replace move. */
  beforeRename?: () => Promise<void>;
  /**
   * Fresh application authority immediately before the cross-device source identity recheck/unlink.
   * This is not an atomic DB/filesystem transaction: the existing pathname-to-kernel limitation
   * remains; complete-byte verification and the following source identity fence are preserved.
   */
  beforeSourceUnlink?: () => Promise<void>;
  /** Test/diagnostic seam after placement and before the destructive source verification. */
  afterPlace?: () => Promise<void>;
  /** S3 — receives the placed object's fence; the bound digest stays valid while it is unchanged. */
  onPlaced?: (fence: ContentFence) => void;
  /** S3 — a digest the caller proved for the source's current fence (skips a re-read). */
  sourceProof?: { fence: ContentFence; sha256: string };
  /**
   * S7 — journal hook awaited before the link(2)+unlink(2) fallback creates the target name (only
   * when the filesystem rejects renameat2(RENAME_NOREPLACE)). A failure here aborts before any link.
   */
  onLinkedMoveIntent?: (intent: LinkedMoveIntent) => Promise<void>;
  /**
   * P1 — a committed move (source removed) whose directory fsync failed afterwards: the move is
   * complete, only its durability is unconfirmed. Never a reason to roll back.
   */
  onDurabilityUnconfirmed?: (error: unknown) => void;
}

export class MoveSourceChangedAtRenameError extends Error {
  constructor(sourcePath: string, message = `move source changed at rename: ${sourcePath}`) {
    super(message);
    this.name = "MoveSourceChangedAtRenameError";
  }
}

/** S7 / P3-4 — the link picked up a different object than the reviewed source. */
export class LinkedSourceReplacedError extends MoveSourceChangedAtRenameError {
  constructor(sourcePath: string, detail: string) {
    super(sourcePath, `SOURCE_REPLACED: ${detail}: ${sourcePath}`);
    this.name = "LinkedSourceReplacedError";
  }
}

/**
 * Move one exact regular-file object. Cross-device moves use full SHA-256 verification of the
 * reviewed source, the still-current source and the placed destination before the source is unlinked.
 */
export async function verifiedMove(
  sourcePath: string,
  targetPath: string,
  options: VerifiedMoveOptions = {}
): Promise<SourceObjectIdentity> {
  const reviewed = await lstatSourceIdentity(sourcePath);
  if (
    reviewed.type !== "file" ||
    (options.expectedSource && !sameSourceObject(reviewed, options.expectedSource))
  ) {
    throw new Error(`move source no longer matches the reviewed regular file: ${sourcePath}`);
  }
  if (await fsp.lstat(targetPath).catch(() => null)) {
    throw new Error(`move target is occupied: ${targetPath}`);
  }

  if (await sameDevice(sourcePath, path.dirname(targetPath))) {
    const parent = async (filePath: string) => {
      // Keep the authorized lexical path: native traversal rejects every redirected ancestor.
      const directory = path.resolve(path.dirname(filePath));
      const identity = await statIdentity(directory);
      return { path: directory, deviceId: identity.deviceId, inode: identity.inode };
    };
    const anchors = options.anchorParents
      ? {
          sourceParent: await parent(sourcePath),
          targetParent: await parent(targetPath),
          // The caller's optional identity fields were checked above; native admission also needs
          // the complete current link count even when an older plan did not persist that field.
          source: reviewed,
          sha256:
            options.expectedSourceSha256 ??
            (await sourceContentSnapshot(sourcePath, reviewed, options.signal)).sha256,
        }
      : undefined;
    const finalIdentity = await lstatSourceIdentity(sourcePath);
    if (!sameSourceObject(reviewed, finalIdentity)) {
      throw new Error(`move source changed before rename: ${sourcePath}`);
    }
    // S3 — the pre-rename content check reuses a caller's still-fenced digest proof instead of
    // reading the file again; the anchored native step hashes the fd it renames itself.
    let pre = await lstatFence(sourcePath);
    if (options.expectedSourceSha256 && !anchors) {
      const proof = options.sourceProof;
      const proven =
        proof && proof.sha256 === options.expectedSourceSha256 && sameFence(proof.fence, pre);
      if (!proven) {
        const snapshot = await sourceContentSnapshot(sourcePath, reviewed, options.signal);
        if (snapshot.sha256 !== options.expectedSourceSha256)
          throw new Error(`move source content changed before placement: ${sourcePath}`);
      }
    }
    if (
      options.expectedSourceMtime &&
      (await statIdentity(sourcePath)).mtime !== options.expectedSourceMtime
    ) {
      throw new Error(`move source timestamp changed before placement: ${sourcePath}`);
    }
    // The kernel must reject an occupied destination at the move itself. A pathname
    // reservation followed by rename would still overwrite a replacement reservation.
    await options.beforeReserve?.();
    await options.beforeRename?.();
    if (anchors) pre = await lstatFence(sourcePath).catch(() => pre);
    try {
      await moveNoReplace(
        anchors ? path.join(anchors.sourceParent.path, path.basename(sourcePath)) : sourcePath,
        anchors ? path.join(anchors.targetParent.path, path.basename(targetPath)) : targetPath,
        reviewed,
        anchors,
        options
      );
    } catch (error) {
      // S7 — one device id but no links between these directories (Unraid user shares): treat as
      // cross-device when the caller allows the verified copy; nothing was placed yet.
      if (error instanceof LinkFallbackCrossDeviceError && !options.requireSameDevice)
        return verifiedCrossDeviceMove(sourcePath, targetPath, {
          ...options,
          expectedSource: reviewed,
        });
      throw error;
    }
    let moved: ContentFence;
    try {
      await options.afterSourceRetired?.(sourcePath, targetPath, pre);
      moved = await lstatFence(targetPath);
      if (
        moved.type !== "file" ||
        !sameSourceObject(reviewed, fenceIdentity(moved)) ||
        // anchored: the native step hashed this fd right before renaming it; the fence proves
        // nothing wrote to it since (rename updates ctime only, so ctime is not compared)
        (anchors && !sameFence(pre, moved)) ||
        (options.expectedSourceMtime &&
          (await statIdentity(targetPath)).mtime !== options.expectedSourceMtime)
      ) {
        throw new MoveSourceChangedAtRenameError(sourcePath);
      }
      if (options.expectedSourceSha256 && !anchors) {
        // Without a native digest-bound rename, the ONE binding read is of the moved object.
        const placed = await sourceContentSnapshot(targetPath, moved, options.signal);
        if (placed.sha256 !== options.expectedSourceSha256)
          throw new MoveSourceChangedAtRenameError(sourcePath);
        moved = {
          ...placed.identity,
          linkCount: placed.identity.linkCount ?? moved.linkCount,
          mtimeNs: placed.mtimeNs,
        };
      }
    } catch {
      // Another object or content state was moved. Leave the destination untouched for review.
      // A pathname check followed by rollback rename could overwrite a new source entry.
      throw new MoveSourceChangedAtRenameError(sourcePath);
    }
    // S5 — the new name (and the vanished source name) are durable before callers record success.
    // P3-4 — the move is committed: an fsync failure only leaves its durability unconfirmed.
    try {
      await fsyncParents(targetPath, sourcePath);
    } catch (error) {
      options.onDurabilityUnconfirmed?.(error);
    }
    options.onPlaced?.(moved);
    return reviewed;
  }

  if (options.requireSameDevice) {
    throw new Error(`reviewed recycle requires a same-device atomic move: ${sourcePath}`);
  }

  return verifiedCrossDeviceMove(sourcePath, targetPath, {
    ...options,
    expectedSource: reviewed,
  });
}

/**
 * P1/P2-1 — a cross-device move stopped while its source was no longer the reviewed object (gone,
 * replaced, or unlinked by this move): the placed copy and any partial are KEPT, never rolled back
 * — they may be the only copy. Review work.
 */
export class CrossDeviceMoveKeptTargetError extends Error {
  constructor(sourcePath: string, targetPath: string, unlinkAttempted: boolean, cause: unknown) {
    super(
      `cross-device move stopped ${unlinkAttempted ? "while unlinking" : "before unlinking"} its source and the source is no longer the reviewed file; the copy at ${targetPath} was kept for review (${sourcePath})`
    );
    this.name = "CrossDeviceMoveKeptTargetError";
    this.cause = cause;
  }
}

/** Exported for direct cross-device regression coverage without requiring a second test volume. */
export async function verifiedCrossDeviceMove(
  sourcePath: string,
  targetPath: string,
  options: VerifiedMoveOptions = {}
): Promise<SourceObjectIdentity> {
  if (options.requireSameDevice) {
    throw new Error(`reviewed recycle requires a same-device atomic move: ${sourcePath}`);
  }
  const reviewed = await lstatSourceIdentity(sourcePath);
  if (
    reviewed.type !== "file" ||
    (options.expectedSource && !sameSourceObject(reviewed, options.expectedSource))
  ) {
    throw new Error(`move source no longer matches the reviewed regular file: ${sourcePath}`);
  }
  if (await fsp.lstat(targetPath).catch(() => null)) {
    throw new Error(`move target is occupied: ${targetPath}`);
  }

  const before = await lstatFence(sourcePath);
  if (before.type !== "file" || !sameSourceObject(reviewed, fenceIdentity(before))) {
    throw new Error(`move source no longer matches the reviewed regular file: ${sourcePath}`);
  }
  if (
    options.expectedSourceMtime &&
    (await statIdentity(sourcePath)).mtime !== options.expectedSourceMtime
  ) {
    throw new Error(`move source timestamp changed before placement: ${sourcePath}`);
  }
  let placedIdentity: SourceObjectIdentity | null = null;
  let sourceUnlinkAttempted = false;
  let sourceRemoved = false;
  try {
    // S3/S6 — the copy streams a SHA-256 of every byte it reads (replacing the separate pre-copy
    // hash); the placed object is read back in full and must match that digest.
    let receipt: CopyReceipt | undefined;
    // A move across filesystems keeps owner, group, permissions and times like a rename would.
    await copyToPartial(sourcePath, targetPath, {
      preserveMetadata: true,
      ...(options.signal ? { signal: options.signal } : {}),
      onComplete: (value) => {
        receipt = value;
      },
    });
    if (!receipt || !sameFence(receipt.source, before))
      throw new Error(`move source changed before placement: ${sourcePath}`);
    if (options.expectedSourceSha256 && receipt.sha256 !== options.expectedSourceSha256) {
      throw new Error(`move source content changed before placement: ${sourcePath}`);
    }
    await options.beforeReserve?.();
    // S1 — kernel-atomic no-replace placement: an occupant created after the occupancy check above
    // is never replaced (PlacementTargetOccupiedError) and the rollback below leaves it untouched.
    await placePartial(targetPath);
    placedIdentity = await lstatSourceIdentity(targetPath);
    await options.afterPlace?.();

    // The source is destroyed next: re-read it completely (a same-inode rewrite can keep a coarse
    // mtime) and read the placed object back; both must equal the digest the copy streamed.
    const [currentSource, destination] = await Promise.all([
      sourceContentSnapshot(sourcePath, reviewed, options.signal),
      sourceContentSnapshot(targetPath, placedIdentity, options.signal),
    ]);
    if (currentSource.sha256 !== receipt.sha256 || destination.sha256 !== receipt.sha256) {
      throw new Error(`cross-device move verification failed for ${sourcePath}`);
    }
    if (
      options.expectedSourceMtime &&
      (await statIdentity(sourcePath)).mtime !== options.expectedSourceMtime
    ) {
      throw new Error(`move source timestamp changed before unlink: ${sourcePath}`);
    }

    await options.beforeSourceUnlink?.();
    const finalIdentity = await lstatSourceIdentity(sourcePath);
    if (!sameSourceObject(reviewed, finalIdentity)) {
      throw new Error(`move source changed before unlink: ${sourcePath}`);
    }
    sourceUnlinkAttempted = true;
    await (noReplaceMoveTestHooks?.unlinkSource ?? fsp.unlink)(sourcePath);
    sourceRemoved = true;
    // P1 — the move is committed: the target is now the ONLY copy. A failure from here on (fsync
    // EIO/EROFS/ENOSPC on FUSE) never rolls anything back; it is reported as complete with
    // unconfirmed durability.
    try {
      await noReplaceMoveTestHooks?.afterSourceUnlink?.(sourcePath);
      // S5 — the source name removal is durable (the placement was fsynced by placePartial).
      await fsyncParents(sourcePath);
    } catch (error) {
      options.onDurabilityUnconfirmed?.(error);
    }
    return reviewed;
  } catch (error) {
    // P1 — never remove the target once the source may be gone: an unlink that reported failure
    // after removing the name (FUSE) must not cost the only copy. Roll back only while the source
    // provably still holds the reviewed object.
    // P2-1 — also before the unlink: the source may have been deleted externally mid-verify, and
    // then the verified target is the last copy. Always prove the source first.
    const sourceStill =
      !sourceRemoved &&
      (await lstatSourceIdentity(sourcePath)
        .then((current) => current.type === "file" && sameSourceObject(current, reviewed))
        .catch(() => false));
    if (!sourceStill)
      throw new CrossDeviceMoveKeptTargetError(
        sourcePath,
        targetPath,
        sourceUnlinkAttempted,
        error
      );
    await fsp.rm(partialPathFor(targetPath), { force: true }).catch(() => undefined);
    if (placedIdentity) {
      const currentTarget = await lstatSourceIdentity(targetPath).catch(() => null);
      if (currentTarget && sameSourceObject(currentTarget, placedIdentity)) {
        await fsp.rm(targetPath, { force: true }).catch(() => undefined);
      }
    }
    throw error;
  }
}

/**
 * Full SHA-256 snapshot of one exact regular-file object.
 *
 * `lstat` fences the path before open, the opened handle is compared before any bytes are read, and
 * identity/timestamps are checked again after hashing. Callers may supply the object identity they
 * reviewed; a path swap or in-place rewrite during the read then fails instead of producing evidence
 * for a different object/content state.
 */
export async function sourceContentSnapshot(
  filePath: string,
  expected?: SourceObjectIdentity,
  signal?: AbortSignal
): Promise<{ identity: SourceObjectIdentity; sha256: string; mtimeNs: string; ctimeNs: string }> {
  signal?.throwIfAborted();
  const pathIdentity = await lstatSourceIdentity(filePath);
  if (pathIdentity.type !== "file" || (expected && !sameSourceObject(pathIdentity, expected))) {
    throw new Error(`source object no longer matches the reviewed regular file: ${filePath}`);
  }
  noteFullContentRead(filePath, "snapshot");

  signal?.throwIfAborted();
  const handle = await fsp.open(filePath, "r");
  try {
    signal?.throwIfAborted();
    const before = await handle.stat({ bigint: true });
    const openedIdentity: SourceObjectIdentity = {
      deviceId: String(before.dev),
      inode: String(before.ino),
      type: before.isFile() ? "file" : before.isDirectory() ? "dir" : "other",
      sizeBytes: Number(before.size),
      linkCount: Number(before.nlink),
    };
    if (
      openedIdentity.type !== "file" ||
      !sameSourceObject(pathIdentity, openedIdentity) ||
      (expected && !sameSourceObject(openedIdentity, expected))
    ) {
      throw new Error(`source object changed while its content was being captured: ${filePath}`);
    }

    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    while (true) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      signal?.throwIfAborted();
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }

    const after = await handle.stat({ bigint: true });
    const afterIdentity: SourceObjectIdentity = {
      deviceId: String(after.dev),
      inode: String(after.ino),
      type: after.isFile() ? "file" : after.isDirectory() ? "dir" : "other",
      sizeBytes: Number(after.size),
      linkCount: Number(after.nlink),
    };
    if (
      !sameSourceObject(openedIdentity, afterIdentity) ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    ) {
      throw new Error(`source content changed while its digest was being calculated: ${filePath}`);
    }

    const finalPathIdentity = await lstatSourceIdentity(filePath);
    if (!sameSourceObject(openedIdentity, finalPathIdentity)) {
      throw new Error(`source path changed while its content was being captured: ${filePath}`);
    }
    signal?.throwIfAborted();
    return {
      identity: openedIdentity,
      sha256: hash.digest("hex"),
      mtimeNs: String(after.mtimeNs),
      ctimeNs: String(after.ctimeNs),
    };
  } finally {
    await handle.close();
  }
}

export function partialPathFor(targetPath: string): string {
  return path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.mediarr-partial`);
}

export interface CopyToPartialOptions {
  /**
   * Keep the source's owner, group, permissions and times on the exclusive output descriptor, so a
   * copy across filesystems looks like a rename. Owner and group follow what the process may set;
   * the receipt says what was kept.
   */
  preserveMetadata?: boolean;
  /** Root-bound creation is Linux-only; never follow mutable parents after the caller's guard. */
  targetContainment?: TargetContainmentEvidence;
  /** The journal executor performs its own guarded cleanup immediately before this helper. */
  cleanupExisting?: boolean;
  /** Caller admission; targetContainment separately binds exclusive creation to its directory FDs. */
  beforeOpen?: () => Promise<void>;
  /** Await durable ownership of the exclusive descriptor before copying any source bytes. */
  onCreated?: (identity: SourceObjectIdentity, handle: FileHandle) => void | Promise<void>;
  /** The successful caller owns this descriptor; failed copies always close it. */
  retainCreatedHandle?: boolean;
  /** S6 — receives the streamed digest of every copied byte plus source/partial fences. */
  onComplete?: (receipt: CopyReceipt) => void | Promise<void>;
  signal?: AbortSignal;
}

/** S6 — evidence of one completed copy: the SHA-256 streamed over exactly the bytes copied. */
export interface CopyReceipt {
  sha256: string;
  /** the source object (fd-captured) whose bytes were copied; its mtime was stable throughout */
  source: ContentFence;
  /** the synced partial as created by the exclusive open */
  partial: ContentFence;
  /**
   * With preserveMetadata: whether the source's owner and group were kept. "group-only" and
   * "not-permitted" mean the process lacked the right to set them (not root, not a member); the
   * copy then carries the process's own owner. Absent without preserveMetadata and on Windows.
   */
  owner?: OwnerPreservation;
}

export type OwnerPreservation = "kept" | "group-only" | "not-permitted";

/**
 * Sets the source's owner and group on the copy before its permissions (chown clears set-id bits).
 * A process that may not give a file away still keeps the group when it belongs to it.
 */
export async function preserveOwnerOnHandle(
  output: Pick<FileHandle, "chown">,
  source: { uid: bigint | number; gid: bigint | number }
): Promise<OwnerPreservation> {
  const uid = Number(source.uid);
  const gid = Number(source.gid);
  const denied = (error: unknown) =>
    ["EPERM", "EACCES", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "");
  try {
    await output.chown(uid, gid);
    return "kept";
  } catch (error) {
    if (!denied(error)) throw error;
  }
  try {
    await output.chown(-1, gid);
    return "group-only";
  } catch (error) {
    if (!denied(error)) throw error;
    return "not-permitted";
  }
}

/**
 * Streams source → temp partial in the target directory, fsyncing before close. S4 — a failed or
 * aborted copy removes the partial it created (only that exact (dev, ino), never an unknown object),
 * unless an external owner took durable ownership of the retained descriptor.
 */
export async function copyToPartial(
  sourcePath: string,
  targetPath: string,
  options: CopyToPartialOptions = {}
): Promise<string> {
  options.signal?.throwIfAborted();
  if (
    options.targetContainment &&
    (process.platform !== "linux" || options.cleanupExisting !== false)
  )
    throw new Error("Root-bound exclusive copy requires Linux and no unowned cleanup");
  if (options.retainCreatedHandle && !options.onCreated)
    throw new Error("Retaining a copy descriptor requires an exclusive ownership callback");
  const partial = partialPathFor(targetPath);
  if (options.cleanupExisting !== false) await fsp.rm(partial, { force: true });
  const describe = (stats: fs.BigIntStats): SourceObjectIdentity => ({
    deviceId: String(stats.dev),
    inode: String(stats.ino),
    type: stats.isFile() ? "file" : "other",
    sizeBytes: Number(stats.size),
    linkCount: Number(stats.nlink),
  });
  const initial = await lstatSourceIdentity(sourcePath);
  if (initial.type !== "file") throw new Error("Copy source must be a regular file");
  const source = await fsp.open(sourcePath, "r");
  let output: FileHandle | undefined;
  let outputClosed = false;
  let outputPath = partial;
  let created: SourceObjectIdentity | undefined;
  const directories: FileHandle[] = [];
  let copied = false;
  try {
    const before = await source.stat({ bigint: true });
    const input = describe(before);
    if (!Number.isSafeInteger(input.sizeBytes) || !sameSourceObject(initial, input))
      throw new Error("Copy source changed before its descriptor was captured");
    const anchor = options.targetContainment;
    if (anchor) {
      if (
        path.resolve(anchor.targetPath) !== path.resolve(targetPath) ||
        !path.isAbsolute(anchor.rootRealPath) ||
        !path.isAbsolute(anchor.rootPath) ||
        !/^\d{1,64}$/.test(anchor.rootDeviceId) ||
        !/^\d{1,64}$/.test(anchor.rootInode) ||
        anchor.relativePath.length > 8192 ||
        path.isAbsolute(anchor.relativePath) ||
        anchor.relativePath.includes("\\") ||
        anchor.relativePath.split("/").some((part) => !part || part === "." || part === "..") ||
        (!anchor.relativePath.endsWith("/" + path.basename(targetPath)) &&
          anchor.relativePath !== path.basename(targetPath))
      )
        throw new Error("Invalid reviewed copy-root binding");
      const components = anchor.relativePath.split("/");
      if (
        ![
          path.resolve(anchor.rootRealPath, ...components),
          path.resolve(anchor.rootPath, ...components),
        ].includes(path.resolve(targetPath))
      )
        throw new Error("Reviewed copy-root relative destination changed");
      const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
      const root = await fsp.open(anchor.rootRealPath, flags);
      directories.push(root);
      const identity = await root.stat({ bigint: true });
      if (
        !identity.isDirectory() ||
        String(identity.dev) !== anchor.rootDeviceId ||
        String(identity.ino) !== anchor.rootInode
      )
        throw new Error("Reviewed copy-root identity changed");
      let directory = root;
      for (const component of components.slice(0, -1)) {
        options.signal?.throwIfAborted();
        directory = await fsp.open(`/proc/${process.pid}/fd/${directory.fd}/${component}`, flags);
        directories.push(directory);
      }
      outputPath = `/proc/${process.pid}/fd/${directory.fd}/${path.basename(partial)}`;
    }
    options.signal?.throwIfAborted();
    await options.beforeOpen?.();
    options.signal?.throwIfAborted();
    output = await fsp.open(outputPath, "wx+");
    const createdIdentity = describe(await output.stat({ bigint: true }));
    await options.onCreated?.(createdIdentity, output);
    // An ownership callback that failed leaves ownership ambiguous: that output is retained.
    created = createdIdentity;
    options.signal?.throwIfAborted();
    noteFullContentRead(sourcePath, "copy");
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    while (position < input.sizeBytes) {
      options.signal?.throwIfAborted();
      const { bytesRead } = await source.read(
        buffer,
        0,
        Math.min(buffer.length, input.sizeBytes - position),
        position
      );
      options.signal?.throwIfAborted();
      if (!bytesRead) throw new Error("Copy source ended before its captured size");
      digest.update(buffer.subarray(0, bytesRead));
      let offset = 0;
      while (offset < bytesRead) {
        options.signal?.throwIfAborted();
        const { bytesWritten } = await output.write(
          buffer,
          offset,
          bytesRead - offset,
          position + offset
        );
        if (!bytesWritten) throw new Error("Copy output stopped accepting bytes");
        offset += bytesWritten;
      }
      position += bytesRead;
    }
    const after = await source.stat({ bigint: true });
    if (
      !sameSourceObject(input, describe(after)) ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      !sameSourceObject(input, await lstatSourceIdentity(sourcePath))
    )
      throw new Error("Copy source changed during descriptor reads");
    options.signal?.throwIfAborted();
    let owner: OwnerPreservation | undefined;
    if (options.preserveMetadata) {
      if (process.platform !== "win32") owner = await preserveOwnerOnHandle(output, before);
      await output.chmod(Number(before.mode & 0o7777n));
      await output.utimes(Number(before.atimeNs) / 1e9, Number(before.mtimeNs) / 1e9);
    }
    await output.sync();
    const completeStats = await output.stat({ bigint: true });
    const complete = describe(completeStats);
    if (
      !sameSourceObject({ ...createdIdentity, sizeBytes: input.sizeBytes }, complete) ||
      !sameSourceObject(complete, await lstatSourceIdentity(partial))
    )
      throw new Error("Exclusive copy output changed during creation");
    options.signal?.throwIfAborted();
    await options.onComplete?.({
      sha256: digest.digest("hex"),
      source: fenceOf(before),
      partial: { ...fenceOf(completeStats), type: "file" },
      ...(owner ? { owner } : {}),
    });
    copied = true;
    return partial;
  } catch (error) {
    // S4 — never leave our own partial behind on failure/abort. Close first (Windows), then remove
    // the name only while it still refers to the object this exclusive open created.
    if (created && !options.retainCreatedHandle) {
      try {
        await output?.close();
      } finally {
        outputClosed = true;
      }
      const current = await lstatSourceIdentity(outputPath).catch(() => null);
      if (current && current.deviceId === created.deviceId && current.inode === created.inode)
        await fsp.unlink(outputPath).catch(() => undefined);
    }
    throw error;
  } finally {
    let sourceClosed = false;
    try {
      await source.close();
      sourceClosed = true;
    } finally {
      let directoryCloseError: unknown;
      for (const directory of directories.reverse()) {
        try {
          await directory.close();
        } catch (error) {
          directoryCloseError ??= error;
        }
      }
      if (
        !outputClosed &&
        (!copied || !sourceClosed || directoryCloseError || !options.retainCreatedHandle)
      )
        await output?.close();
      if (directoryCloseError) throw directoryCloseError;
    }
  }
}

export async function hardlink(sourcePath: string, targetPath: string): Promise<void> {
  await fsp.link(sourcePath, targetPath);
}

export class ReflinkUnsupportedError extends Error {
  constructor(cause: unknown) {
    super("Filesystem does not support reflink/clone");
    this.name = "ReflinkUnsupportedError";
    this.cause = cause;
  }
}

// The returned identity must come from the exclusive destination descriptor, never its pathname.
// Linux FICLONE operates on both FDs: https://man7.org/linux/man-pages/man2/FICLONE.2const.html
const EXCLUSIVE_REFLINK = [
  "import fcntl, json, os, stat, sys",
  "source_fd = target_fd = None",
  "try:",
  "    source_fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW)",
  "    source = os.fstat(source_fd)",
  "    if not stat.S_ISREG(source.st_mode): raise RuntimeError('source is not a regular file')",
  "    target_fd = os.open(sys.argv[2], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, stat.S_IMODE(source.st_mode))",
  "    fcntl.ioctl(target_fd, 0x40049409, source_fd)",
  "    os.fsync(target_fd)",
  "    target = os.fstat(target_fd)",
  "    if not stat.S_ISREG(target.st_mode): raise RuntimeError('target is not a regular file')",
  "    print(json.dumps({'deviceId': str(target.st_dev), 'inode': str(target.st_ino), 'type': 'file', 'sizeBytes': target.st_size, 'linkCount': target.st_nlink}, separators=(',', ':')))",
  "finally:",
  "    try:",
  "        if target_fd is not None: os.close(target_fd)",
  "    finally:",
  "        if source_fd is not None: os.close(source_fd)",
].join("\n");

async function exclusiveReflink(
  sourcePath: string,
  targetPath: string,
  signal?: AbortSignal
): Promise<SourceObjectIdentity> {
  if (process.platform !== "linux")
    throw new Error("descriptor-bound reflink is unavailable on this platform");
  signal?.throwIfAborted();
  const { stdout } = await execFileAsync(
    "python3",
    ["-I", "-c", EXCLUSIVE_REFLINK, sourcePath, targetPath],
    {
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 2048,
      ...(signal ? { signal } : {}),
    }
  );
  if (stdout.length > 1024) throw new Error("Invalid reflink identity proof");
  const value: unknown = JSON.parse(stdout);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid reflink identity proof");
  const proof = value as Record<string, unknown>;
  if (
    Object.keys(proof).length !== 5 ||
    typeof proof.deviceId !== "string" ||
    !/^(0|[1-9][0-9]{0,19})$/.test(proof.deviceId) ||
    typeof proof.inode !== "string" ||
    !/^[1-9][0-9]{0,19}$/.test(proof.inode) ||
    proof.type !== "file" ||
    typeof proof.sizeBytes !== "number" ||
    !Number.isSafeInteger(proof.sizeBytes) ||
    proof.sizeBytes < 0 ||
    typeof proof.linkCount !== "number" ||
    !Number.isSafeInteger(proof.linkCount) ||
    proof.linkCount < 1
  )
    throw new Error("Invalid reflink identity proof");
  return {
    deviceId: proof.deviceId,
    inode: proof.inode,
    type: "file",
    sizeBytes: proof.sizeBytes,
    linkCount: proof.linkCount,
  };
}

export async function reflink(
  sourcePath: string,
  targetPath: string,
  exclusive = false,
  signal?: AbortSignal
): Promise<SourceObjectIdentity | void> {
  try {
    if (exclusive) return await exclusiveReflink(sourcePath, targetPath, signal);
    // S1 — EXCL: a destination that appeared after planning must never be replaced by the clone.
    await fsp.copyFile(
      sourcePath,
      targetPath,
      fs.constants.COPYFILE_FICLONE_FORCE | fs.constants.COPYFILE_EXCL
    );
  } catch (err) {
    const failure = err as { code?: string; stderr?: string };
    if (failure.code === "EEXIST" || failure.stderr?.includes("FileExistsError"))
      throw new PlacementTargetOccupiedError(targetPath);
    throw new ReflinkUnsupportedError(err);
  }
}

/**
 * S1 — a placement refused because another object occupies the destination. Callers must turn this
 * into review work: the occupant appeared after planning and is never replaced or removed.
 */
export class PlacementTargetOccupiedError extends Error {
  constructor(targetPath: string) {
    super(`placement target is occupied: ${targetPath}`);
    this.name = "PlacementTargetOccupiedError";
  }
}

// EXDEV: some FUSE/overlay/union filesystems (e.g. pooled shares) refuse link(2) between
// directories even on one mount; the kernel no-replace rename is still atomic there.
const NO_LINK_SUPPORT = new Set([
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EMLINK",
  "EINVAL",
  "EXDEV",
]);

/**
 * Topology probe: can `dir` place a partial WITHOUT replacing an occupant? True when either
 * link(2) or the kernel no-replace rename works there. Uses throwaway names in `dir` only.
 */
export async function probeNoReplacePlacement(dir: string, token: string): Promise<boolean> {
  const source = path.join(dir, `${token}.nr-a`);
  const target = path.join(dir, `${token}.nr-b`);
  try {
    await fsp.writeFile(source, "probe", { flag: "wx" });
    try {
      await fsp.link(source, target);
      return true;
    } catch {
      await renameNoReplace(source, target);
      return true;
    }
  } catch {
    return false;
  } finally {
    await fsp.unlink(source).catch(() => undefined);
    await fsp.unlink(target).catch(() => undefined);
  }
}

/**
 * Atomic same-directory, NO-REPLACE placement of a verified partial.
 *
 * `rename(2)` silently replaces an occupied destination on POSIX, so a file that appeared at the
 * target after planning would be destroyed. `link(2)` fails with EEXIST atomically instead; the
 * partial name is removed only after the destination is proven to be the same object. Filesystems
 * without hardlink support fall back to the kernel no-replace rename (renameat2/MoveFileExW).
 */
export async function placePartial(targetPath: string): Promise<void> {
  const partial = partialPathFor(targetPath);
  const before = await lstatSourceIdentity(partial);
  if (before.type !== "file") throw new Error(`partial is not a regular file: ${partial}`);
  try {
    await fsp.link(partial, targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new PlacementTargetOccupiedError(targetPath);
    if (!code || !NO_LINK_SUPPORT.has(code)) throw error;
    try {
      await renameNoReplace(partial, targetPath);
    } catch (renameError) {
      if (await fsp.lstat(targetPath).catch(() => null)) {
        const placed = await lstatSourceIdentity(targetPath).catch(() => null);
        if (!placed || placed.deviceId !== before.deviceId || placed.inode !== before.inode)
          throw new PlacementTargetOccupiedError(targetPath);
      }
      throw renameError;
    }
    await fsyncParents(targetPath); // S5
    return;
  }
  const [placed, remaining] = await Promise.all([
    lstatSourceIdentity(targetPath),
    lstatSourceIdentity(partial).catch(() => null),
  ]);
  if (placed.deviceId !== before.deviceId || placed.inode !== before.inode) {
    throw new PlacementTargetOccupiedError(targetPath);
  }
  // Only drop the partial NAME when it still refers to the placed object.
  if (remaining && remaining.deviceId === placed.deviceId && remaining.inode === placed.inode) {
    await fsp.unlink(partial);
  }
  // S5 — the placed name is durable before any caller marks the step done or unlinks a source.
  await fsyncParents(targetPath);
}

export async function sameDevice(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([
    fsp.stat(a, { bigint: true }),
    fsp.stat(b, { bigint: true }),
  ]);
  return sa.dev === sb.dev;
}

/** Deepest existing ancestor of a path (for device/space checks on not-yet-created targets). */
export async function existingAncestor(p: string): Promise<string> {
  let current = path.resolve(p);
  for (;;) {
    try {
      await fsp.stat(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

/** Aggregate statfs availability, used for reservations; on shfs this is NOT a single-file fit proof. */
export async function freeBytes(dir: string): Promise<number | null> {
  try {
    const sfs = await fsp.statfs(dir);
    return Number(sfs.bavail) * Number(sfs.bsize);
  } catch {
    return null;
  }
}

/** Case-insensitive sibling lookup: returns an existing directory entry that case-folds to the
 * same name (used for case-collision detection on case-sensitive filesystems too, since the
 * library may later be served over SMB). */
export async function caseFoldSibling(targetPath: string): Promise<string | null> {
  const dir = path.dirname(targetPath);
  // S18 — NFC first: a decomposed "é" and a precomposed "é" collide on macOS/SMB clients.
  const fold = (name: string) => name.normalize("NFC").toLowerCase();
  const base = fold(path.basename(targetPath));
  let entries: string[];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (fold(entry) === base && entry !== path.basename(targetPath)) {
      return path.join(dir, entry);
    }
  }
  return null;
}
