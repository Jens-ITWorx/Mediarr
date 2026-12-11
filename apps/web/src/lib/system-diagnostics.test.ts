import { describe, expect, it } from "vitest";
import { checkSentence, historySummary, readHealthHistory, readSelfTest, sortConnections } from "./system-diagnostics.js";

describe("system diagnostics (FE075/FE077)", () => {
  it("reads a self-test report and refuses unknown statuses", () => {
    const report = readSelfTest({
      version: 1,
      startedAt: "a",
      finishedAt: "b",
      trigger: "startup",
      status: "warning",
      checks: [{ id: "dns", status: "warning", facts: { hosts: 2, failing: 1 }, items: [] }],
    });
    expect(checkSentence(report.checks[0]!)).toMatch(/1/);
    expect(() => readSelfTest({ version: 1, status: "great", checks: [] })).toThrow();
    expect(() => readSelfTest({ version: 1, status: "ok", checks: [{ id: "x", status: "ok" }] })).toThrow();
  });

  it("words a clock that cannot be measured honestly", () => {
    const sentence = checkSentence({ id: "clock", status: "unknown", facts: { skewSeconds: null }, items: [] });
    expect(sentence).toMatch(/PostgreSQL/);
  });

  it("summarizes a strip and puts troubled connections first", () => {
    const day = (state: "ok" | "mixed" | "failed" | "none") => ({ day: "2026-11-10", okHours: 0, failedHours: 0, state });
    const history = readHealthHistory({
      version: 1,
      days: 3,
      connections: [
        { kind: "integration", id: "a", name: "Alpha", days: [day("ok"), day("ok"), day("none")] },
        { kind: "download-client", id: "b", name: "Beta", days: [day("failed"), day("mixed"), day("ok")] },
      ],
    });
    expect(historySummary(history.connections[1]!.days)).toEqual({ failedDays: 1, mixedDays: 1, silentDays: 0, okDays: 1 });
    expect(sortConnections(history.connections).map((entry) => entry.name)).toEqual(["Beta", "Alpha"]);
    expect(() => readHealthHistory({ version: 1, connections: [{}] })).toThrow();
  });
});
