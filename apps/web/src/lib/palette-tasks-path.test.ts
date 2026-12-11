import { describe, expect, it } from "vitest";
import { lastRunAt, lastRunFailed, matchingTasks, paletteLoadsTasks, type PaletteSchedule } from "./palette-tasks.js";
import { pastedPath, readPathOwner } from "./palette-path.js";
import { readStuckTasks } from "./stuck-tasks.js";
import { readHeldBackItems } from "./held-back.js";

const schedule = (over: Partial<PaletteSchedule>): PaletteSchedule => ({
  name: "rss-sync",
  jobType: "indexers.rss-sync",
  enabled: true,
  lastEnqueuedAt: null,
  lastSucceededAt: null,
  lastFailedAt: null,
  ...over,
});
const label = (jobType: string) => ({ "indexers.rss-sync": "RSS sync", "library.scan": "Library scan", "system.backup": "Backup" })[jobType] ?? jobType;

describe("SN043 tasks in the palette", () => {
  it("finds tasks by name and by the word task", () => {
    const all = [schedule({}), schedule({ name: "scan", jobType: "library.scan" }), schedule({ name: "backup", jobType: "system.backup" })];
    expect(matchingTasks(all, "backup", label).map((s) => s.name)).toEqual(["backup"]);
    expect(matchingTasks(all, "taak", label)).toHaveLength(3);
    expect(matchingTasks(all, "rs", label)).toEqual([]);
  });
  it("names the latest run and whether it failed", () => {
    const s = schedule({ lastSucceededAt: "2026-11-10T08:00:00.000Z", lastFailedAt: "2026-11-10T09:00:00.000Z" });
    expect(lastRunAt(s)).toBe("2026-11-10T09:00:00.000Z");
    expect(lastRunFailed(s)).toBe(true);
    expect(lastRunFailed(schedule({ lastSucceededAt: "2026-11-10T10:00:00.000Z", lastFailedAt: "2026-11-10T09:00:00.000Z" }))).toBe(false);
    expect(lastRunAt(schedule({}))).toBeNull();
  });
  it("loads the schedule only for an administrator who typed enough", () => {
    expect(paletteLoadsTasks("admin", "rss", null)).toBe(true);
    expect(paletteLoadsTasks("operator", "rss", null)).toBe(false);
    expect(paletteLoadsTasks("admin", "rs", null)).toBe(false);
    expect(paletteLoadsTasks("admin", "rss", "movie")).toBe(false);
  });
});

describe("SN055 pasted path", () => {
  it("accepts absolute multi-segment paths only", () => {
    expect(pastedPath(" '/media/Films/Dune (2021)/Dune.mkv' ")).toBe("/media/Films/Dune (2021)/Dune.mkv");
    expect(pastedPath("/downloads")).toBeNull();
    expect(pastedPath("media/Films/x.mkv")).toBeNull();
    expect(pastedPath("/media/../etc/passwd")).toBeNull();
    expect(pastedPath("//server/share/x")).toBeNull();
  });
  it("reads the owner answer defensively and keeps only in-app links", () => {
    expect(readPathOwner({ owner: { state: "managed", title: "Dune (2021)", href: "/movie/1", resourceRef: "movie:1", claims: 1 } })).toMatchObject({ href: "/movie/1" });
    expect(readPathOwner({ owner: { state: "managed", title: "X", href: "https://evil", resourceRef: "movie:1" } })).toMatchObject({ href: null });
    expect(readPathOwner({ owner: { state: "not-found" } })).toEqual({ state: "not-found" });
    expect(readPathOwner({ owner: { state: "weird" } })).toBeNull();
    expect(readPathOwner(null)).toBeNull();
  });
});

describe("SN118 held-back items read", () => {
  it("keeps well-formed rows and in-app links only; a broken answer is unknown", () => {
    const value = readHeldBackItems({
      since: "2026-11-09T00:00:00.000Z",
      truncated: false,
      items: [
        { id: "e1", occurredAt: "2026-11-10T00:00:00.000Z", kind: "acquire", title: "Dune", href: "/movie/1" },
        { id: "e2", occurredAt: "2026-11-10T00:00:00.000Z", kind: "job", href: "javascript:alert(1)" },
        { id: "e3", kind: "job" },
      ],
    });
    expect(value?.items.map((i) => i.id)).toEqual(["e1", "e2"]);
    expect(value?.items[1]?.href).toBeNull();
    expect(readHeldBackItems({ items: [] })).toBeNull();
  });
});

describe("SN018 stuck tasks read", () => {
  it("drops malformed rows", () => {
    expect(readStuckTasks({ tasks: [{ name: "scan", jobType: "library.scan", jobId: "j", kind: "failing", failures: 3 }, { name: 1 }] })).toHaveLength(1);
    expect(readStuckTasks({})).toEqual([]);
  });
});
