import { readFile, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Unraid-aware scheduling (master TODO 165). Inside a container the array state is only visible
 * through an optional read-only mount:
 *   MEDIARR_UNRAID_STATE_DIR  → the host's /var/local/emhttp (var.ini: parity check/rebuild state)
 *   MEDIARR_UNRAID_MOVER_PID  → the host's mover pid file (present while the mover runs)
 * Without them Unraid is never assumed busy. The probe only reads; it never acts on the array.
 */
export function parseUnraidVarIni(text: string): string | null {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_]+)="?([^"]*)"?$/.exec(line.trim());
    if (match) values.set(match[1]!, match[2]!);
  }
  const position = Number(values.get("mdResyncPos") ?? "0");
  if (Number.isFinite(position) && position > 0) {
    const action = (values.get("mdResyncAction") ?? "").toLowerCase();
    if (action.startsWith("recon")) return "Unraid is rebuilding a disk";
    if (action.startsWith("clear")) return "Unraid is clearing a disk";
    return "Unraid is running a parity check";
  }
  return null;
}

export function unraidPressureProbe(
  env: { stateDir?: string | undefined; moverPid?: string | undefined } = {
    stateDir: process.env.MEDIARR_UNRAID_STATE_DIR,
    moverPid: process.env.MEDIARR_UNRAID_MOVER_PID,
  }
): (() => Promise<string | null>) | null {
  if (!env.stateDir && !env.moverPid) return null;
  return async () => {
    if (env.stateDir) {
      const text = await readFile(path.join(env.stateDir, "var.ini"), "utf8").catch(() => null);
      const reason = text ? parseUnraidVarIni(text) : null;
      if (reason) return reason;
    }
    if (env.moverPid && (await stat(env.moverPid).catch(() => null)))
      return "the Unraid mover is running";
    return null;
  };
}
