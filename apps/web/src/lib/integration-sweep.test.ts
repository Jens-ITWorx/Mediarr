import { describe, expect, it } from "vitest";
import { integrationRepairStep, sweepLine, sweepSummary } from "./integration-sweep.js";

describe("FE102 test every connection", () => {
  it("classifies each connection and names the repair step", () => {
    const ok = sweepLine({ id: "a", name: "Plex", enabled: true }, { ok: true }, null);
    const auth = sweepLine(
      { id: "b", name: "Jellyfin", enabled: true },
      { ok: false, status: { state: "auth-failed" } },
      null
    );
    const down = sweepLine({ id: "c", name: "Tdarr", enabled: true }, null, "connect ECONNREFUSED");
    const off = sweepLine({ id: "d", name: "Emby", enabled: false }, null, null);
    expect([ok.outcome, auth.outcome, down.outcome, off.outcome]).toEqual(["ok", "failed", "failed", "skipped"]);
    expect(auth.step).toBe(integrationRepairStep({ ok: false, status: { state: "auth-failed" } }, null));
    expect(down.step).not.toBe(auth.step);
    expect(ok.step).toBeNull();
    expect(sweepSummary([ok, auth, down, off])).toMatch(/1.*2.*1/);
  });
});
