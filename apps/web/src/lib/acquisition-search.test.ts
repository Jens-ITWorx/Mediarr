import { describe, expect, it } from "vitest";
import {
  acquisitionSearchSlotEvidence,
  classifyAcquisitionResponse,
  hasAcquisitionRepeatFence,
} from "./acquisition-search.js";

function slot(key = "hd", result: Record<string, unknown> = {}) {
  return {
    slot: key,
    result: {
      grabbed: false,
      reason: "no acceptable candidate",
      attemptId: `attempt-${key}`,
      snapshotId: `decision-${key}`,
      grabId: null,
      ...result,
    },
  };
}
const pendingUntil = "2026-10-09T10:00:00.000Z";
const sent = () => slot("sd", { grabbed: true, reason: null, grabId: "grab-sd" });

describe("canonical acquisition response classification", () => {
  it("retains uncertain and sent outcomes across remounts while allowing a proven no-match retry", () => {
    expect(hasAcquisitionRepeatFence([{ status: "error" }])).toBe(true);
    expect(hasAcquisitionRepeatFence([{ status: "success", data: { grabbed: true, perSlot: [sent()] } }])).toBe(true);
    expect(hasAcquisitionRepeatFence([{ status: "success", data: {} }])).toBe(true);
    expect(hasAcquisitionRepeatFence([{ status: "success", data: { grabbed: false, perSlot: [slot()] } }])).toBe(false);
    expect(hasAcquisitionRepeatFence([{ status: "pending" }])).toBe(false);
  });
  it("requires durable no-match evidence", () => {
    expect(classifyAcquisitionResponse({ grabbed: false, perSlot: [slot()] })).toEqual({
      status: "no_match",
    });
  });

  it("requires durable sent evidence", () => {
    expect(classifyAcquisitionResponse({ grabbed: true, perSlot: [sent()] })).toEqual({
      status: "grabbed",
    });
  });

  it.each([undefined, null, {}, { grabbed: false }, { grabbed: false, perSlot: [] }])(
    "reports empty or malformed evidence: %j",
    (response) => {
      expect(classifyAcquisitionResponse(response)).toEqual({
        status: "failed",
        message: "Automatic search returned incomplete result evidence",
      });
    }
  );

  it.each(["unknown resource", "grab failed", "acquisition blocked: Observe mode"])(
    "preserves refusal without invented identities: %s",
    (reason) => {
      expect(
        classifyAcquisitionResponse({
          grabbed: false,
          perSlot: [slot("hd", { reason, attemptId: null, snapshotId: null })],
        })
      ).toEqual({ status: "failed", message: `hd: ${reason}` });
    }
  );

  it.each(["attemptId", "snapshotId", "grabId"])(
    "does not claim sent with missing %s",
    (identity) => {
      expect(
        classifyAcquisitionResponse({
          grabbed: true,
          perSlot: [
            slot("hd", { grabbed: true, reason: null, grabId: "grab-hd", [identity]: null }),
          ],
        })
      ).toEqual({
        status: "failed",
        message: "hd: Automatic search returned incomplete result evidence",
      });
    }
  );

  it.each(["attemptId", "snapshotId"])("does not claim no-match with missing %s", (identity) => {
    expect(
      classifyAcquisitionResponse({ grabbed: false, perSlot: [slot("hd", { [identity]: " " })] })
    ).toMatchObject({ status: "failed" });
  });

  it("retains a proved sent fact despite a contradictory aggregate", () => {
    expect(classifyAcquisitionResponse({ grabbed: false, perSlot: [sent()] })).toEqual({
      status: "failed",
      message: "Automatic search returned incomplete result evidence",
      grabbed: true,
    });
  });

  it("does not claim a sent release from the aggregate alone", () => {
    expect(classifyAcquisitionResponse({ grabbed: true, perSlot: [slot()] })).toEqual({
      status: "failed",
      message: "Automatic search returned incomplete result evidence",
    });
  });

  it.each([null, "", "not-a-date"])("rejects invalid scheduled evidence: %j", (invalid) => {
    expect(
      classifyAcquisitionResponse({
        grabbed: false,
        perSlot: [slot("hd", { pendingUntil: invalid })],
      })
    ).toEqual({
      status: "failed",
      message: "hd: Automatic search returned incomplete result evidence",
    });
  });

  it("retains sent and earliest scheduled work alongside failure", () => {
    expect(
      classifyAcquisitionResponse({
        grabbed: true,
        perSlot: [
          slot("hd", { pendingUntil }),
          slot("uhd", { reason: "grab failed" }),
          sent(),
          slot("later", { pendingUntil: "2026-10-10T10:00:00.000Z" }),
        ],
      })
    ).toEqual({ status: "failed", message: "uhd: grab failed", grabbed: true, pendingUntil });
  });

  it.each([true, false])("retains independent facts with malformed slot first: %s", (first) => {
    const valid = [sent(), slot("hd", { pendingUntil }), slot("uhd", { reason: "grab failed" })];
    const outcome = classifyAcquisitionResponse({
      grabbed: true,
      perSlot: first ? [null, ...valid] : [...valid, null],
    });
    expect(outcome).toMatchObject({ status: "failed", grabbed: true, pendingUntil });
    if (outcome.status === "failed") {
      expect(outcome.message).toContain("uhd: grab failed");
      expect(outcome.message).toContain("incomplete result evidence");
    }
  });

  it("retains independently proved facts with a malformed aggregate flag", () => {
    expect(
      classifyAcquisitionResponse({ perSlot: [sent(), slot("hd", { pendingUntil })] })
    ).toEqual({
      status: "failed",
      message: "Automatic search returned incomplete result evidence",
      grabbed: true,
      pendingUntil,
    });
  });
});

describe("validated per-slot presentation evidence", () => {
  it("retains each independently scheduled slot and its deadline", () => {
    const later = "2026-10-10T10:00:00.000Z";
    expect(
      acquisitionSearchSlotEvidence({
        grabbed: false,
        perSlot: [slot("hd", { pendingUntil }), slot("uhd", { pendingUntil: later })],
      })
    ).toEqual([
      { slot: "hd", outcome: { status: "deferred", pendingUntil } },
      { slot: "uhd", outcome: { status: "deferred", pendingUntil: later } },
    ]);
  });

  it("retains failed, deferred, sent and no-match slot attribution", () => {
    expect(
      acquisitionSearchSlotEvidence({
        grabbed: true,
        perSlot: [
          slot("hd", { pendingUntil }),
          slot("uhd", { reason: "grab failed" }),
          sent(),
          slot("default"),
        ],
      })
    ).toEqual([
      { slot: "hd", outcome: { status: "deferred", pendingUntil } },
      { slot: "uhd", outcome: { status: "failed", message: "uhd: grab failed" } },
      { slot: "sd", outcome: { status: "grabbed" } },
      { slot: "default", outcome: { status: "no_match" } },
    ]);
  });

  it("skips unreadable slots without losing validated sibling evidence", () => {
    expect(
      acquisitionSearchSlotEvidence({
        grabbed: true,
        perSlot: [
          null,
          { slot: {}, result: { grabbed: false } },
          { slot: "broken", result: null },
          { slot: "broken", result: { grabbed: "false" } },
          slot("hd", { pendingUntil }),
          sent(),
        ],
      })
    ).toEqual([
      { slot: "hd", outcome: { status: "deferred", pendingUntil } },
      { slot: "sd", outcome: { status: "grabbed" } },
    ]);
  });

  it("never exposes an invalid date or unproved sent result as presentation success", () => {
    expect(
      acquisitionSearchSlotEvidence({
        grabbed: true,
        perSlot: [
          slot("hd", { pendingUntil: "not-a-date" }),
          slot("uhd", { grabbed: true, reason: null, grabId: null }),
        ],
      })
    ).toEqual([
      {
        slot: "hd",
        outcome: {
          status: "failed",
          message: "hd: Automatic search returned incomplete result evidence",
        },
      },
      {
        slot: "uhd",
        outcome: {
          status: "failed",
          message: "uhd: Automatic search returned incomplete result evidence",
        },
      },
    ]);
  });

  it.each([undefined, null, {}, { perSlot: null }])(
    "has no invented rows for malformed response: %j",
    (response) => {
      expect(acquisitionSearchSlotEvidence(response)).toEqual([]);
    }
  );
});
