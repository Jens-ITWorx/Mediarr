import { statSync, type Stats } from "node:fs";
import path from "node:path";

/**
 * OP106: "permission denied" is the most frustrating import failure on Unraid. This turns the raw
 * error into who owns the path, its mode, which user Mediarr runs as, and a command that fixes it.
 * Read-only: it stats the path named in the error and never changes anything.
 */
export interface PermissionDetail {
  path: string;
  ownerUid: number | null;
  ownerGid: number | null;
  /** Octal permission bits, e.g. "0755"; null when the path could not be read either. */
  mode: string | null;
  processUid: number | null;
  processGid: number | null;
  /** A command for the server's shell; the operator runs it, Mediarr never does. */
  fixCommand: string;
}

const PERMISSION = /\b(EACCES|EPERM)\b|permission denied|operation not permitted/i;
const QUOTED_PATH = /'((?:\/|[A-Za-z]:[\\/])[^']+)'|"((?:\/|[A-Za-z]:[\\/])[^"]+)"/;

export function isPermissionError(text: string): boolean {
  return PERMISSION.test(text);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function permissionDetail(
  text: string,
  options: {
    stat?: (target: string) => Pick<Stats, "uid" | "gid" | "mode">;
    uid?: number | null;
    gid?: number | null;
  } = {}
): PermissionDetail | null {
  if (!isPermissionError(text)) return null;
  const match = QUOTED_PATH.exec(text);
  const target = match?.[1] ?? match?.[2];
  if (!target) return null;
  const stat = options.stat ?? ((p: string) => statSync(p));
  const uid = options.uid !== undefined ? options.uid : (process.getuid?.() ?? null);
  const gid = options.gid !== undefined ? options.gid : (process.getgid?.() ?? null);
  let info: Pick<Stats, "uid" | "gid" | "mode"> | null = null;
  let targetIsFolder = false;
  // A file that cannot be created has no stats; its folder is what needs the rights then.
  for (const candidate of [target, path.posix.dirname(target)]) {
    try {
      info = stat(candidate);
      targetIsFolder = candidate === target && (info.mode & 0o170000) === 0o040000;
      break;
    } catch {
      /* not readable either; try the parent */
    }
  }
  const owner = uid != null && gid != null ? `${uid}:${gid}` : "99:100";
  const folder = targetIsFolder ? target : path.posix.dirname(target);
  return {
    path: target,
    ownerUid: info?.uid ?? null,
    ownerGid: info?.gid ?? null,
    mode: info ? `0${(info.mode & 0o777).toString(8)}` : null,
    processUid: uid,
    processGid: gid,
    fixCommand: `chown -R ${owner} ${shellQuote(folder)} && chmod -R u+rwX,g+rwX ${shellQuote(folder)}`,
  };
}
