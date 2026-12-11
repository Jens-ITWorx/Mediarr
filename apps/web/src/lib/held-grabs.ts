/** ST041 — countdown for a grab waiting on its delay-profile window. */

export interface HeldAcquisition {
  id: string;
  resourceRef: string;
  label: string;
  href: string | null;
  slotKey: string | null;
  nextAt: string;
  createdAt: string;
  kind: "delay" | "budget" | "retry";
  holdEndedAt: string | null;
  canGrabNow: boolean;
}

export type HoldCountdown =
  | { state: "waiting"; minutes: number; hours: number; remainderMinutes: number }
  | { state: "due" }
  | { state: "unknown" };

/** Whole minutes left, rounded up so "less than a minute" never reads as zero while still waiting. */
export function holdCountdown(nextAt: string, nowMs: number): HoldCountdown {
  const at = Date.parse(nextAt);
  if (!Number.isFinite(at)) return { state: "unknown" };
  const left = at - nowMs;
  if (left <= 0) return { state: "due" };
  const minutes = Math.ceil(left / 60_000);
  return { state: "waiting", minutes, hours: Math.floor(minutes / 60), remainderMinutes: minutes % 60 };
}

/** Accepts only well-formed rows from a detail response; an older server omits the field. */
export function readHeldAcquisitions(value: unknown): HeldAcquisition[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is HeldAcquisition =>
      !!item &&
      typeof item === "object" &&
      typeof (item as HeldAcquisition).id === "string" &&
      typeof (item as HeldAcquisition).nextAt === "string" &&
      typeof (item as HeldAcquisition).label === "string" &&
      ["delay", "budget", "retry"].includes((item as HeldAcquisition).kind)
  );
}
