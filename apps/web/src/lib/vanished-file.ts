import type { MessageKey } from "../i18n/messages.js";

/** FE080: the server's read-only explanation of a vanished file. */
export type VanishedCause =
  | "still-present"
  | "recycled"
  | "purged"
  | "renamed-by-mediarr"
  | "replaced-by-tdarr"
  | "moved-in-library"
  | "root-unreachable"
  | "folder-missing"
  | "removed-outside";

export type RecoveryStep =
  | "restore-from-recycle"
  | "reconnect-storage"
  | "open-new-file"
  | "rescan-library"
  | "search-again";

export interface VanishedExplanation {
  cause: VanishedCause;
  missingSince: string | null;
  at: string | null;
  recovery: RecoveryStep[];
}

const CAUSE_KEY: Record<VanishedCause, MessageKey> = {
  "still-present": "uxHealth.vanished.cause.stillPresent",
  recycled: "uxHealth.vanished.cause.recycled",
  purged: "uxHealth.vanished.cause.purged",
  "renamed-by-mediarr": "uxHealth.vanished.cause.renamed",
  "replaced-by-tdarr": "uxHealth.vanished.cause.tdarr",
  "moved-in-library": "uxHealth.vanished.cause.moved",
  "root-unreachable": "uxHealth.vanished.cause.rootUnreachable",
  "folder-missing": "uxHealth.vanished.cause.folderMissing",
  "removed-outside": "uxHealth.vanished.cause.removedOutside",
};

const STEP_KEY: Record<RecoveryStep, MessageKey> = {
  "restore-from-recycle": "uxHealth.vanished.step.restore",
  "reconnect-storage": "uxHealth.vanished.step.reconnect",
  "open-new-file": "uxHealth.vanished.step.openNew",
  "rescan-library": "uxHealth.vanished.step.rescan",
  "search-again": "uxHealth.vanished.step.search",
};

/** Pure: catalog keys for the cause and recovery steps; unknown values from a newer server are dropped. */
export function vanishedMessages(explanation: VanishedExplanation): { cause: MessageKey | null; steps: MessageKey[] } {
  return {
    cause: CAUSE_KEY[explanation.cause] ?? null,
    steps: explanation.recovery.map((step) => STEP_KEY[step]).filter((key): key is MessageKey => Boolean(key)),
  };
}
