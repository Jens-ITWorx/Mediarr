import { describe, expect, it } from "vitest";
import type { EventDto } from "@mediarr/contracts";
import { reconciliationReportId } from "./reconciliation-report.js";

const event = (jobId: string, payload: unknown): EventDto => ({
  id: jobId,
  type: "library.reconciled",
  jobId,
  payload,
  occurredAt: "2026-09-08T00:00:00Z",
  correlationId: "request",
  resourceRef: null,
});

describe("file reconciliation report binding", () => {
  it("selects the completed job rather than a newer concurrent donor report", () => {
    expect(
      reconciliationReportId(
        [
          event("sonarr-job", { reportId: "sonarr-report" }),
          event("radarr-job", { reportId: "radarr-report" }),
        ],
        "radarr-job"
      )
    ).toBe("radarr-report");
  });
  it("does not fall back to another report for missing or malformed completion evidence", () => {
    expect(
      reconciliationReportId([event("other", { reportId: "other-report" })], "wanted")
    ).toBeNull();
    expect(reconciliationReportId([event("wanted", { reportId: 7 })], "wanted")).toBeNull();
    expect(reconciliationReportId([event("wanted", null)], null)).toBeNull();
  });
});
