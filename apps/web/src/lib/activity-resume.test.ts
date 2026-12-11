import { describe, expect, it } from "vitest";
import type { ActivityDetail } from "@mediarr/contracts";
import { AUTOMATIC_IMPORT_ATTEMPTS, journalResumeView } from "./activity-resume.js";
import { t } from "../i18n/messages.js";

type Journal = NonNullable<ActivityDetail["journal"]>;
const journal = (over: Partial<Journal> = {}): Journal => ({
  planId: "p1",
  status: "failed",
  operationCount: 7,
  completedOperations: 3,
  failedOperations: 1,
  result: null,
  ...over,
});
const job = (status: string, type = "import.grab"): ActivityDetail["subjobs"][number] => ({
  id: `${type}-${status}-${Math.random()}`,
  type,
  status,
  phase: null,
  attempt: 1,
  executionGeneration: 1,
  startedAt: null,
  finishedAt: null,
});

describe("journalResumeView (OP016)", () => {
  it("says nothing for a finished, missing or untouched journal", () => {
    expect(journalResumeView(null, [])).toBeNull();
    expect(journalResumeView(journal({ status: "completed", completedOperations: 7, failedOperations: 0 }), [])).toBeNull();
    expect(journalResumeView(journal({ status: "planned", completedOperations: 0, failedOperations: 0 }), [])).toBeNull();
  });

  it("names how far it got", () => {
    expect(journalResumeView(journal(), [])?.headline).toBe(t("activityResume.headline", { done: 3, total: 7 }));
    expect(journalResumeView(journal({ operationCount: null }), [])?.headline).toBe(t("activityResume.headline", { done: 3, total: "?" }));
  });

  it("is automatically retried while the attempt budget lasts", () => {
    expect(journalResumeView(journal(), [job("failed")])?.state).toBe("retrying");
  });

  it("is not resumed after the automatic attempts are spent", () => {
    const failed = Array.from({ length: AUTOMATIC_IMPORT_ATTEMPTS }, () => job("failed"));
    expect(journalResumeView(journal(), failed)?.state).toBe("exhausted");
    // other job types do not count against the import budget
    expect(journalResumeView(journal(), [job("failed", "acquire.search"), job("failed", "acquire.search"), job("failed", "acquire.search")])?.state).toBe("retrying");
  });

  it("follows a queued or running import job", () => {
    expect(journalResumeView(journal({ status: "executing" }), [job("running")])?.state).toBe("running");
    expect(journalResumeView(journal(), [job("failed"), job("queued")])?.state).toBe("running");
  });

  it("explains an interrupted run without a live job", () => {
    expect(journalResumeView(journal({ status: "executing" }), [])?.state).toBe("interrupted");
  });

  it("never offers an automatic resume for review, invalidated or cancelled work", () => {
    const review = journalResumeView(journal({ status: "needs_review" }), [job("queued")]);
    expect(review?.state).toBe("review");
    expect(review?.link).toBe("workbench");
    expect(journalResumeView(journal({ status: "invalidated" }), [])?.state).toBe("replan");
    expect(journalResumeView(journal({ status: "cancelled" }), [])?.state).toBe("operatorCancelled");
    expect(journalResumeView(journal(), [job("cancelled")])?.state).toBe("operatorCancelled");
    expect(journalResumeView(journal({ status: "weird" }), [])?.explanation).toBe(t("activityResume.unknown", { status: "weird", attempts: AUTOMATIC_IMPORT_ATTEMPTS }));
  });
});
