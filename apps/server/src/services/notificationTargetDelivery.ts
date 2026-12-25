import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { Db } from "@mediarr/database";
import type { HttpRequester } from "@mediarr/networking";
import {
  arrScriptEnvironment,
  deliverNotification,
  type NotificationKind,
  type NotificationMessage,
  type NotifySettings,
} from "@mediarr/integrations";
import { arrNotificationSubject } from "./arrNotificationSubject.js";

/** Target kinds that receive Sonarr/Radarr-shaped facts. */
const ARR_SHAPED = new Set(["arr-webhook", "notifiarr", "custom-script"]);

/** How long one notification script may run before it is stopped. */
export const NOTIFICATION_SCRIPT_TIMEOUT_MS = 30_000;

/** Custom scripts run only from this folder inside the data directory. */
export function notificationScriptsDir(dataDir: string): string {
  return path.join(dataDir, "scripts");
}

/**
 * The script a custom-script target names, resolved inside the scripts folder. A path that leaves
 * the folder (absolute elsewhere, "..", or a link pointing out) is refused, so a target can never
 * run an arbitrary program on the host.
 */
export async function resolveNotificationScript(scriptsDir: string, name: unknown): Promise<string> {
  if (typeof name !== "string" || !name.trim()) throw new Error('notification settings missing "path"');
  let base: string;
  try {
    base = await realpath(scriptsDir);
  } catch {
    throw new Error(`Put the script in ${scriptsDir}; that folder does not exist yet`);
  }
  const candidate = path.isAbsolute(name) ? name : path.join(base, name);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    throw new Error(`The script ${name} does not exist in ${scriptsDir}`);
  }
  if (!real.startsWith(base + path.sep)) throw new Error(`Scripts must be inside ${scriptsDir}`);
  if (!(await stat(real)).isFile()) throw new Error(`The script ${name} is not a file`);
  return real;
}

/**
 * Run a Sonarr/Radarr-style "Custom Script": no shell, no arguments, a bounded run time, and an
 * environment of only PATH plus the event variables, so Mediarr's own secrets never reach it.
 */
export async function runNotificationScript(
  scriptsDir: string,
  settings: NotifySettings,
  message: NotificationMessage
): Promise<void> {
  const script = await resolveNotificationScript(scriptsDir, settings.path);
  const app = settings.app === "sonarr" || settings.app === "radarr" ? settings.app : "auto";
  const env: Record<string, string> = {
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    ...arrScriptEnvironment(message, app),
  };
  await new Promise<void>((resolve, reject) => {
    execFile(
      script,
      [],
      { env, cwd: path.dirname(script), timeout: NOTIFICATION_SCRIPT_TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true },
      (error, _stdout, stderr) => {
        if (!error) return resolve();
        const reason = (error as { killed?: boolean }).killed
          ? `stopped after ${NOTIFICATION_SCRIPT_TIMEOUT_MS / 1000} seconds`
          : typeof error.code === "number"
            ? `exit code ${error.code}`
            : error.message;
        const detail = String(stderr ?? "").trim().split(/\r?\n/)[0]?.slice(0, 200);
        reject(new Error(`The script ${path.basename(script)} failed (${reason})${detail ? `: ${detail}` : ""}`));
      }
    );
  });
}

/**
 * Deliver one message to one target of any kind except Web Push. Sonarr/Radarr-shaped targets get
 * the media facts resolved first; a custom script runs locally; every other kind goes through the
 * HTTP providers unchanged.
 */
export async function deliverToNotificationTarget(
  deps: { db: Db; http: HttpRequester; scriptsDir: string; applicationUrl: string | null },
  kind: string,
  settings: NotifySettings,
  message: NotificationMessage
): Promise<void> {
  const enriched = ARR_SHAPED.has(kind)
    ? { ...message, arr: await arrNotificationSubject(deps.db, message, deps.applicationUrl) }
    : message;
  if (kind === "custom-script") return runNotificationScript(deps.scriptsDir, settings, enriched);
  await deliverNotification(deps.http, kind as NotificationKind, settings, enriched);
}
