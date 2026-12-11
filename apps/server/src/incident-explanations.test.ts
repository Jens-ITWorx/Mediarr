import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { AttentionInbox } from "./services/operations.js";
import { INCIDENT_EXPLANATIONS, readIncidentExplanation } from "./services/incidentExplanations.js";

/** Every routine failure answers what/why/impact/data safety/attempted/next step. */
let ctx: TestDbContext;
let inbox: AttentionInbox;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  inbox = new AttentionInbox(ctx.handle.db);
});
afterEach(async () => {
  await ctx.cleanup();
});

describe("incident explanations", () => {
  it("catalogues complete, bounded explanations for every fixed incident kind", () => {
    for (const [kind, explanation] of Object.entries(INCIDENT_EXPLANATIONS)) {
      for (const [field, text] of Object.entries(explanation)) {
        expect(text.trim().length, `${kind}.${field}`).toBeGreaterThan(10);
        expect(text.length, `${kind}.${field}`).toBeLessThanOrEqual(600);
      }
    }
  });

  it("stores the kind's default and lets a call site supply its own", async () => {
    await inbox.raise({
      fingerprint: "a",
      kind: "download-failed",
      severity: "warning",
      title: "Download failed",
      source: "test",
    });
    const custom = {
      what: "Custom what",
      why: "Custom why",
      impact: "Custom impact",
      dataSafety: "Custom safety",
      attempted: "Custom attempted",
      recommended: "Custom next",
    };
    await inbox.raise({
      fingerprint: "b",
      kind: "health-specific",
      severity: "warning",
      title: "Health",
      source: "health-coach",
      explanation: custom,
    });
    const incidents = await inbox.list({ state: "open" });
    expect(incidents.find((i) => i.fingerprint === "a")?.explanation).toEqual(
      INCIDENT_EXPLANATIONS["download-failed"]
    );
    expect(incidents.find((i) => i.fingerprint === "b")?.explanation).toEqual(custom);
  });

  it("falls back to the kind for legacy or malformed rows, never a partial explanation", async () => {
    await inbox.raise({
      fingerprint: "legacy",
      kind: "import-failed",
      severity: "warning",
      title: "Import failed",
      source: "test",
    });
    await ctx.handle.db
      .updateTable("attention_incidents")
      .set({ explanation: JSON.stringify({ what: "only what" }) })
      .where("fingerprint", "=", "legacy")
      .execute();
    const [incident] = await inbox.list({ state: "open" });
    expect(incident?.explanation).toEqual(INCIDENT_EXPLANATIONS["import-failed"]);
    expect(readIncidentExplanation("{not json")).toBeNull();
    expect(readIncidentExplanation(null)).toBeNull();
  });

  it("keeps the explanation when a repeat occurrence updates the incident", async () => {
    const input = {
      fingerprint: "repeat",
      kind: "integration" as const,
      severity: "warning" as const,
      title: "List failing",
      source: "import-lists",
    };
    await inbox.raise(input);
    await inbox.raise({ ...input, detail: "second failure" });
    const [incident] = await inbox.list({ state: "open" });
    expect(incident?.occurrences).toBe(2);
    expect(incident?.explanation).toEqual(INCIDENT_EXPLANATIONS.integration);
  });

  it("strips control characters from stored explanations", () => {
    const parsed = readIncidentExplanation(
      JSON.stringify({
        what: "a\u0000b",
        why: "w",
        impact: "i",
        dataSafety: "d",
        attempted: "t",
        recommended: "r",
      })
    );
    expect(parsed?.what).toBe("a b");
  });
});
