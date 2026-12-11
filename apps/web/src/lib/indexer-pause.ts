/** FE071: the pause/retest state the server derives from the indexer's failure streak. */
export interface IndexerPause {
  streak: number;
  pausedUntil: string | null;
  lastFailureAt: string;
  lastRetestAt: string | null;
  lastRetestOk: boolean | null;
  retestDueAt: string | null;
}

export type IndexerPausePhase =
  /** skipped by searches until `until`; then an automatic retest follows */
  | { phase: "paused"; until: string; streak: number }
  /** the window ended; the scheduled retest runs at (or shortly after) `dueAt` */
  | { phase: "retest-pending"; dueAt: string | null; streak: number }
  /** the last automatic retest failed; the next one is at `dueAt` */
  | { phase: "retest-failed"; at: string; dueAt: string | null; streak: number }
  /** the connection works again; the next real search confirms recovery */
  | { phase: "retest-passed"; at: string; streak: number };

/** Pure: which sentence describes the pause right now. */
export function indexerPausePhase(pause: IndexerPause | null | undefined, now: Date): IndexerPausePhase | null {
  if (!pause) return null;
  if (pause.pausedUntil && Date.parse(pause.pausedUntil) > now.getTime())
    return { phase: "paused", until: pause.pausedUntil, streak: pause.streak };
  if (pause.lastRetestAt && pause.lastRetestOk === true)
    return { phase: "retest-passed", at: pause.lastRetestAt, streak: pause.streak };
  if (pause.lastRetestAt && pause.lastRetestOk === false)
    return { phase: "retest-failed", at: pause.lastRetestAt, dueAt: pause.retestDueAt, streak: pause.streak };
  return { phase: "retest-pending", dueAt: pause.retestDueAt, streak: pause.streak };
}
