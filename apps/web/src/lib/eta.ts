/**
 * VI010: when a transfer will be done, as a clock time ("ready around 21:40", "tomorrow 00:35").
 * Days beyond tomorrow are named by date; an unknown or absurd ETA says nothing.
 */
export function readyAround(
  etaSeconds: number | null | undefined,
  now: Date = new Date()
): { kind: "today" | "tomorrow" | "later"; at: Date } | null {
  if (typeof etaSeconds !== "number" || !Number.isFinite(etaSeconds) || etaSeconds < 0 || etaSeconds > 30 * 86_400) return null;
  const at = new Date(now.getTime() + etaSeconds * 1000);
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(at) - day(now)) / 86_400_000);
  return { kind: days <= 0 ? "today" : days === 1 ? "tomorrow" : "later", at };
}
