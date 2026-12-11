import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import type { SourceObjectIdentity } from "./fsops.js";
import type { TargetContainmentEvidence } from "./target-containment.js";

export interface CopiedSourceRetirement {
  sourcePath: string;
  targetPath: string;
  source: SourceObjectIdentity;
  target: SourceObjectIdentity;
  sha256: string;
  targetSha256?: string;
  sourceContainment: TargetContainmentEvidence;
  targetContainment: TargetContainmentEvidence;
  token: string;
}

export function copiedSourceRetirementToken(
  planId: string,
  source: string,
  target: string
): string {
  return createHash("sha256")
    .update(JSON.stringify([planId, source, target]))
    .digest("hex")
    .slice(0, 32);
}

export function copiedSourceParkedPath(intent: CopiedSourceRetirement): string {
  return path.join(path.dirname(intent.sourcePath), `.mediarr-xmove-${intent.token}`);
}

// Private executor primitive: intent must be durable BEFORE this native critical section starts.
// Parking without replacement closes the pathname-unlink race. A changed object is returned or
// retained for review; the destination is never rolled back once source retirement has started.
export const COPIED_SOURCE_RETIREMENT_PROGRAM = [
  "import os, sys, json, stat, hashlib, ctypes, signal",
  "s=json.loads(sys.argv[1])",
  "for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP): signal.signal(sig, signal.SIG_IGN)",
  "def out(value): print(json.dumps({'status':value})); sys.exit(0)",
  "def ident(st): return (str(st.st_dev),str(st.st_ino))",
  "def parent(anchor, full):",
  "    fd=os.open('/',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)",
  "    for part in anchor['rootRealPath'].split('/'):",
  "        if part:",
  "            old=fd; fd=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=old); os.close(old)",
  "    if ident(os.fstat(fd)) != (anchor['rootDeviceId'],anchor['rootInode']): out('ROOT_CHANGED')",
  "    relative=anchor['relativePath'].split('/')",
  "    if not relative or any(p in ('','..','.') for p in relative): out('SCOPE_CHANGED')",
  "    if os.path.normpath(full) not in [os.path.normpath(os.path.join(anchor[key],*relative)) for key in ('rootRealPath','rootPath')]: out('SCOPE_CHANGED')",
  "    for part in relative[:-1]:",
  "        old=fd; fd=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=old); os.close(old)",
  "    return fd",
  "S=parent(s['sourceContainment'],s['sourcePath']); D=parent(s['targetContainment'],s['targetPath'])",
  "src=os.path.basename(s['sourcePath']); dst=os.path.basename(s['targetPath']); parked='.mediarr-xmove-'+s['token']",
  "libc=ctypes.CDLL(None,use_errno=True)",
  "rename=libc.renameat2; rename.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint]",
  "def move(a,b):",
  "    if rename(S,os.fsencode(a),S,os.fsencode(b),1) != 0: raise OSError(ctypes.get_errno(),'no-replace source parking refused')",
  "def lst(name):",
  "    try: return os.stat(name,dir_fd=S,follow_symlinks=False)",
  "    except FileNotFoundError: return None",
  "def proof(fd,expected,digest):",
  "    before=os.fstat(fd)",
  "    if not stat.S_ISREG(before.st_mode) or ident(before)!=(expected['deviceId'],expected['inode']) or before.st_size!=expected['sizeBytes'] or before.st_nlink!=1: return False",
  "    h=hashlib.sha256()",
  "    while True:",
  "        b=os.read(fd,1048576)",
  "        if not b: break",
  "        h.update(b)",
  "    after=os.fstat(fd)",
  "    return (before.st_size,before.st_mtime_ns,before.st_ctime_ns)==(after.st_size,after.st_mtime_ns,after.st_ctime_ns) and h.hexdigest()==digest",
  "target=os.open(dst,os.O_RDONLY|os.O_NOFOLLOW,dir_fd=D)",
  "if not proof(target,s['target'],s.get('targetSha256',s['sha256'])): out('TARGET_CHANGED')",
  "target_verified=os.fstat(target)",
  "held=lst(parked); current=lst(src)",
  "if held is None:",
  "    if current is None: out('gone')",
  "    if ident(current)!=(s['source']['deviceId'],s['source']['inode']) or not stat.S_ISREG(current.st_mode) or current.st_nlink!=1: out('SOURCE_CHANGED')",
  "    move(src,parked); os.fsync(S)",
  "    if s.get('failAfterPark'): out('parked')",
  "elif current is not None: out('PARKED_REVIEW')",
  "heldfd=os.open(parked,os.O_RDONLY|os.O_NOFOLLOW,dir_fd=S)",
  "if not proof(heldfd,s['source'],s['sha256']):",
  "    # A private name is not ownership proof. Never relocate an unverified occupant.",
  "    out('PARKED_REVIEW')",
  "source_verified=os.fstat(heldfd)",
  "# Re-prove both names after descriptor reads; never unlink a replacement parked name.",
  "held=lst(parked); placed=os.stat(dst,dir_fd=D,follow_symlinks=False)",
  "if held is None or ident(held)!=ident(os.fstat(heldfd)) or ident(placed)!=ident(os.fstat(target)): out('PARKED_REVIEW')",
  "def unchanged(a,b): return (a.st_size,a.st_nlink,a.st_mtime_ns,a.st_ctime_ns)==(b.st_size,b.st_nlink,b.st_mtime_ns,b.st_ctime_ns)",
  "if not unchanged(placed,target_verified) or not unchanged(held,source_verified): out('PARKED_REVIEW')",
  "os.unlink(parked,dir_fd=S)",
  "try: os.fsync(S)",
  "except OSError: out('done-durability-unconfirmed')",
  "out('done')",
].join("\n");

export async function retireCopiedSource(
  intent: CopiedSourceRetirement,
  failAfterPark = false
): Promise<string> {
  if (process.platform !== "linux")
    throw new Error("Reviewed cross-device retirement requires Linux");
  if (!/^[a-f0-9]{32}$/.test(intent.token) || !/^[a-f0-9]{64}$/.test(intent.sha256))
    throw new Error("Invalid copied-source retirement intent");
  const { stdout } = await promisify(execFile)(
    "python3",
    ["-I", "-c", COPIED_SOURCE_RETIREMENT_PROGRAM, JSON.stringify({ ...intent, failAfterPark })],
    { windowsHide: true, timeout: 600_000, maxBuffer: 8192 }
  );
  const result = JSON.parse(stdout) as { status?: unknown };
  if (typeof result.status !== "string") throw new Error("Invalid copied-source retirement result");
  return result.status;
}
