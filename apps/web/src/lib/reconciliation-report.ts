import type { EventDto } from "@mediarr/contracts";

/** Concurrent donor scans must never display each other's report. */
export function reconciliationReportId(events: EventDto[], jobId: string | null): string | null {
  if (!jobId) return null;
  for (const event of events) {
    if (event.type !== "library.reconciled" || event.jobId !== jobId) continue;
    const payload = event.payload;
    if (
      payload &&
      typeof payload === "object" &&
      "reportId" in payload &&
      typeof payload.reportId === "string" &&
      payload.reportId.length > 0
    ) {
      return payload.reportId;
    }
  }
  return null;
}
