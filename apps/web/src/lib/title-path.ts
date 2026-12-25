import type { PipelineStationId } from "@mediarr/contracts";
import { activeTransfer, stuckTransfer, type TransferLike } from "./active-transfer.js";

type StuckInput = Parameters<typeof stuckTransfer>[0][number];

export interface TitlePathState {
  /** Where the title stands now; null when nothing is being waited for. */
  at: PipelineStationId | null;
  /** Everything up to and including import is done. */
  arrived: boolean;
  /** It stands still at `at` and needs a person. */
  stuck: boolean;
}

/**
 * Where one title stands on the chain, from the same reads the page already shows. Work under way
 * outranks what is on disk: a title with a file can be on its way again for a better version.
 */
export function titlePathState(input: {
  complete: boolean;
  monitored: boolean;
  held: boolean;
  transfers: readonly (TransferLike & StuckInput)[];
  now?: number;
}): TitlePathState {
  const stuck = stuckTransfer([...input.transfers], input.now);
  if (stuck)
    return { at: stuck.kind === "import" ? "import" : "download", arrived: false, stuck: true };
  const active = activeTransfer(input.transfers);
  if (active)
    return { at: active.status === "completed" ? "import" : "download", arrived: false, stuck: false };
  if (input.held) return { at: "choice", arrived: false, stuck: false };
  if (input.complete) return { at: null, arrived: true, stuck: false };
  return { at: input.monitored ? "wanted" : null, arrived: false, stuck: false };
}
