/**
 * VI091: a long job as a checklist. The durable job reports only its current phase, so the steps
 * are the phases seen so far, in order: earlier ones are done, the current one is running, and on
 * success every step is done. A failed job marks its last step failed — never done.
 */
export interface JobStep {
  phase: string;
  state: "done" | "current" | "failed";
}

export function recordJobPhase(seen: readonly string[], phase: string | null | undefined): string[] {
  const value = typeof phase === "string" ? phase.trim() : "";
  if (!value || seen[seen.length - 1] === value) return [...seen];
  return [...seen.filter((item) => item !== value), value].slice(-12);
}

export function jobSteps(seen: readonly string[], status: string | null | undefined): JobStep[] {
  return seen.map((phase, index) => {
    const last = index === seen.length - 1;
    if (!last || status === "succeeded") return { phase, state: "done" };
    if (status === "failed" || status === "cancelled") return { phase, state: "failed" };
    return { phase, state: "current" };
  });
}
