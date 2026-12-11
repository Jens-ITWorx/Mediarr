import { describe, expect, it } from "vitest";
import type { SourceApp, SourceInstance, SourceReadiness } from "./cutover-readiness.js";
import { formatRecent } from "./format.js";
import {
  parseSelection,
  readSelection,
  selectionKey,
  setInstances,
  toggleApp,
  writeSelection,
} from "./migration-app-selection.js";
import { currentStepIndex, instanceSteps, stepsFor, visibleApps, wizardApps } from "./migration-wizard.js";

const NOW = Date.parse("2026-11-10T12:00:00Z");
const hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const activity = (at: string, counts: Record<string, number> = {}) => ({ reportId: `r-${at}`, at, counts });

const instance = (overrides: Partial<SourceInstance> = {}): SourceInstance => ({
  location: "http://radarr.lan",
  lastPreview: null,
  configApply: null,
  filesApply: null,
  prowlarrReconcile: null,
  shadowComparison: null,
  openConflicts: [],
  blockers: [],
  ready: false,
  optedIn: false,
  ...overrides,
});
const app = (name: string, instances: SourceInstance[]): SourceApp => ({
  app: name,
  verdict: "optional",
  lastActivityAt: null,
  instances,
  downloadsChecked: false,
});
const readiness = (apps: SourceApp[]): SourceReadiness => ({
  generatedAt: hoursAgo(0),
  apps,
  truncated: false,
  seerr: { personas: {} },
});

function memoryStore() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

describe("app selection store (ST114 step 1)", () => {
  it("round-trips per actor and keeps actors apart", () => {
    const store = memoryStore();
    const chosen = setInstances(toggleApp(toggleApp(null, "radarr", true), "bazarr", true), "radarr", 2);
    writeSelection("alice", chosen, store);
    expect(readSelection("alice", store)).toEqual({ apps: { radarr: { instances: 2 }, bazarr: { instances: 1 } } });
    expect(readSelection("bob", store)).toBeNull();
    expect([...store.data.keys()]).toEqual([selectionKey("alice")]);
  });

  it("reads broken, foreign or throwing storage as nothing chosen and never throws", () => {
    expect(parseSelection("{not json")).toBeNull();
    expect(parseSelection(JSON.stringify({ v: 99, apps: {} }))).toBeNull();
    expect(parseSelection(JSON.stringify({ v: 1, apps: { radarr: { instances: 40 }, plex: { instances: 1 }, sonarr: { instances: "x" } } })))
      .toEqual({ apps: { radarr: { instances: 9 } } });
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readSelection("alice", throwing)).toBeNull();
    expect(() => writeSelection("alice", { apps: { radarr: { instances: 1 } } }, throwing)).not.toThrow();
    expect(readSelection("alice", null)).toBeNull();
  });

  it("unticking removes the app", () => {
    expect(toggleApp({ apps: { radarr: { instances: 3 } } }, "radarr", false)).toEqual({ apps: {} });
  });
});

describe("per-app steps (ST114)", () => {
  it("shows only the steps that apply to each app", () => {
    expect(stepsFor("radarr")).toEqual(["connect", "apply", "files", "shadow", "takeover"]);
    expect(stepsFor("lidarr")).toEqual(["connect", "apply", "files", "takeover"]);
    expect(stepsFor("prowlarr")).toEqual(["connect", "apply", "reconcile", "takeover"]);
    for (const name of ["bazarr", "mylar", "readarr"]) expect(stepsFor(name)).toEqual(["connect", "apply", "takeover"]);
  });

  it("a never-connected app starts at the first step", () => {
    const steps = instanceSteps("bazarr", null, NOW);
    expect(steps.map((step) => step.state)).toEqual(["next", "todo", "todo"]);
    expect(currentStepIndex(steps)).toBe(0);
    expect(steps[0]!.anchor).toEqual({ to: "/migration", hash: "migration-source" });
  });

  it("marks done steps with their age and points at the next one", () => {
    const steps = instanceSteps(
      "radarr",
      instance({
        lastPreview: activity(hoursAgo(5)),
        configApply: activity(hoursAgo(4)),
        optedIn: true,
        blockers: [{ code: "files_apply_missing" }],
      }),
      NOW
    );
    expect(steps.map((step) => [step.id, step.state])).toEqual([
      ["connect", "done"],
      ["apply", "done"],
      ["files", "next"],
      ["shadow", "todo"],
      ["takeover", "todo"],
    ]);
    expect(steps[0]!.detail).toContain(formatRecent(hoursAgo(5), NOW));
    expect(currentStepIndex(steps)).toBe(2);
  });

  it("a failing step needs attention with the reason, and is the current step", () => {
    const at = hoursAgo(30);
    const steps = instanceSteps(
      "radarr",
      instance({
        lastPreview: activity(hoursAgo(31)),
        configApply: activity(at),
        optedIn: true,
        blockers: [{ code: "config_apply_stale", at }, { code: "files_apply_missing" }],
      }),
      NOW
    );
    expect(steps[1]).toMatchObject({ id: "apply", state: "attention" });
    expect(steps[1]!.detail).toMatch(/24 hours/);
    expect(currentStepIndex(steps)).toBe(1);
  });

  it("prowlarr's reconcile needs attention until nothing is missing; takeover never claims done", () => {
    const base = { lastPreview: activity(hoursAgo(3)), configApply: activity(hoursAgo(2)), optedIn: true };
    const missing = instanceSteps(
      "prowlarr",
      instance({
        ...base,
        prowlarrReconcile: activity(hoursAgo(1), { missingInMediarr: 2 }),
        blockers: [{ code: "prowlarr_indexers_missing", at: hoursAgo(1), count: 2 }],
      }),
      NOW
    );
    expect(missing[2]).toMatchObject({ id: "reconcile", state: "attention" });
    const clean = instanceSteps(
      "prowlarr",
      instance({ ...base, prowlarrReconcile: activity(hoursAgo(1), { missingInMediarr: 0 }), ready: true }),
      NOW
    );
    expect(clean.map((step) => step.state)).toEqual(["done", "done", "done", "next"]);
    expect(clean[3]!.anchor.hash).toBe("takeover");
  });

  it("open conflicts in the preview need a decision", () => {
    const steps = instanceSteps(
      "sonarr",
      instance({ lastPreview: activity(hoursAgo(1)), openConflicts: [{ area: "tag", name: "anime" }] }),
      NOW
    );
    expect(steps[0]).toMatchObject({ state: "attention" });
    expect(steps[0]!.detail).toContain("anime");
  });
});

describe("which apps the wizard shows (opt-in)", () => {
  const data = readiness([
    app("radarr", [instance({ location: "http://a" })]),
    app("sonarr", []),
    app("bazarr", [instance({ location: "http://bz", configApply: activity(hoursAgo(1)), optedIn: true })]),
    app("mylar", []),
  ]);

  it("unticked apps never show; applied ones show as included because they were applied", () => {
    const apps = wizardApps(data, { apps: { radarr: { instances: 2 } } }, NOW);
    expect(apps.map((entry) => [entry.app, entry.ticked, entry.includedByApply])).toEqual([
      ["radarr", true, false],
      ["bazarr", false, true],
    ]);
    expect(apps[0]!.notConnected).toBe(1);
    expect(visibleApps(data, { apps: { radarr: { instances: 1 } } })).toEqual(new Set(["radarr", "bazarr"]));
  });

  it("with nothing chosen and nothing applied, nothing is shown as missing", () => {
    expect(wizardApps(readiness([app("sonarr", [])]), null, NOW)).toEqual([]);
  });

  it("a ticked app without any report gets one not-connected step list", () => {
    const [mylar] = wizardApps(data, { apps: { mylar: { instances: 3 } } }, NOW).filter((entry) => entry.app === "mylar");
    expect(mylar!.instances).toHaveLength(1);
    expect(mylar!.instances[0]!.location).toBeNull();
    expect(mylar!.notConnected).toBe(2);
  });

  it("still renders the choice when readiness could not be read", () => {
    expect(wizardApps(null, { apps: { prowlarr: { instances: 1 } } }, NOW).map((entry) => entry.app)).toEqual(["prowlarr"]);
  });
});
