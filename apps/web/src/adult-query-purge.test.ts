import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { purgeAdultQueries } from "./auth.js";

describe("purgeAdultQueries", () => {
  it("drops every cached query that can hold adult data and keeps public ones", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const keep = [["session"], ["workbench", "repair-candidates"], ["rename-preview", "movie:1"]];
    const drop = [
      ...["ops-attention", "ops-undo", "ops-health"].flatMap(prefix => [[prefix], [prefix, "private-user", true], [prefix, "old-actor", false]]),
      ["operations-analytics", 30, "private-user", true],
      ["operations-analytics", 30],
      ["music-deduplication", "private-user", "admin", true],
      ...["classes", "findings", "dry-run", "plan", "plans"].map(kind => [`integrity-repair-${kind}`, "private-user", true]),
      ["integrity-duplicate-assessments", "private-user", true, "history", "private-pair"],
      ["integrity-audio-duplicates", "private-user", true],
      ["integrity-audio-duplicate-plans", "private-user", true],
      ["integrity-generic-duplicate-candidates", "private-user", true],
      ["integrity-generic-duplicate-remediations", "private-user", true],
      ["integrity-report", "private-user", true],
      ["identity-conflicts", "private-user", true],
      ["adult", "items"],
      ["rename-preview", "adult-scene:00000000-0000-0000-0000-000000000000"],
      ["workbench", "unregistered-media", "candidate-1", "targets", ""],
    ];
    for (const key of [...keep, ...drop]) client.setQueryData(key, { cached: true });
    client.setQueryData(["workbench", "unregistered-media"], { candidates: ["adult"] });

    purgeAdultQueries(client);

    for (const key of keep) expect(client.getQueryData(key)).toEqual({ cached: true });
    for (const key of drop) expect(client.getQueryData(key)).toBeUndefined();
    // the list itself is reset so it never shows adult findings until it refetches
    expect(client.getQueryData(["workbench", "unregistered-media"])).toBeUndefined();
  });
});

it("drops old Wanted scopes and cancels their reads without detaching the current public first page", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["session"], { user: { id: "actor", role: "admin" }, features: { adult: false } });
  const current = ["wanted", "missing", "", "", undefined, "actor", false];
  const old = ["wanted", "missing", "", "", undefined, "old", false];
  qc.setQueryData(current, { public: true }); qc.setQueryData(old, { private: true });
  let signal: AbortSignal | undefined;
  const pending = qc.fetchQuery({ queryKey: old, queryFn: (context) => { signal = context.signal; return new Promise(() => {}); } }).catch(() => null);
  purgeAdultQueries(qc);
  expect(signal?.aborted).toBe(true); expect(qc.getQueryData(old)).toBeUndefined();
  expect(qc.getQueryData(current)).toEqual({ public: true });
  await pending; qc.clear();
});
