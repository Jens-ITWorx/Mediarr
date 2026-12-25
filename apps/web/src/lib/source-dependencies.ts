import { t } from "../i18n/messages.js";
import { api } from "./api.js";

/** ST005: what depends on a download client or indexer (GET .../dependencies). */
export interface SourceDependencies {
  enabled: boolean;
  liveGrabs: number;
  recentGrabs: number;
  lastOfItsKind: boolean | null;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

export function parseSourceDependencies(value: unknown): SourceDependencies {
  const v = value as Record<string, unknown> | null;
  if (
    !v ||
    typeof v !== "object" ||
    typeof v.enabled !== "boolean" ||
    !isCount(v.liveGrabs) ||
    !isCount(v.recentGrabs) ||
    !(v.lastOfItsKind === null || typeof v.lastOfItsKind === "boolean")
  )
    throw new Error(t("sourceDependencies.invalid"));
  return v as unknown as SourceDependencies;
}

/** The dependency lines added to the confirmation; an unreadable answer says so instead of "nothing". */
export function dependencyLines(deps: SourceDependencies | null, kind: "client" | "indexer"): string[] {
  if (!deps) return [t("sourceDependencies.unknown")];
  const lines: string[] = [];
  if (deps.liveGrabs > 0) lines.push(t(`sourceDependencies.live.${kind}`, { count: deps.liveGrabs }));
  if (deps.enabled && deps.lastOfItsKind === true) lines.push(t(`sourceDependencies.last.${kind}`));
  if (deps.enabled && deps.lastOfItsKind === null) lines.push(t("sourceDependencies.replacementUnknown"));
  if (deps.recentGrabs > 0) lines.push(t("sourceDependencies.recent", { count: deps.recentGrabs }));
  if (lines.length === 0) lines.push(t("sourceDependencies.none"));
  return lines;
}

/** Reads the dependencies for the confirmation text; a failed read never blocks, it is named. */
export async function confirmationWithDependencies(base: string, path: string, kind: "client" | "indexer"): Promise<string> {
  let deps: SourceDependencies | null = null;
  try {
    deps = parseSourceDependencies(await api<unknown>(path));
  } catch {
    deps = null;
  }
  return [base, ...dependencyLines(deps, kind)].join(" ");
}
