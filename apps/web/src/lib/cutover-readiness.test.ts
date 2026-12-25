import { describe, expect, it } from "vitest";
import {
  activityLines,
  blockerText,
  conditionText,
  lastActivityText,
  missingItems,
  parseCutoverChecklist,
  parseSourceReadiness,
  verdictLabel,
  type SourceApp,
} from "./cutover-readiness.js";
import { formatRecent } from "./format.js";

const NOW = Date.parse("2026-11-09T12:00:00Z");
const hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();

const instance = (overrides: Record<string, unknown> = {}) => ({
  location: "http://radarr.lan",
  lastPreview: null,
  configApply: { reportId: "apply", at: hoursAgo(2), counts: { created: 1, failed: 0 } },
  filesApply: null,
  prowlarrReconcile: null,
  shadowComparison: null,
  openConflicts: [],
  blockers: [],
  ready: true,
  optedIn: true,
  ...overrides,
});
const summary = (apps: unknown[]) => ({
  generatedAt: hoursAgo(0),
  truncated: false,
  apps,
  seerr: { personas: { radarr: { urlBase: "/compat/radarr", tokenIssued: true } } },
});

describe("source readiness parsing (fail-closed)", () => {
  it("accepts a consistent summary", () => {
    const parsed = parseSourceReadiness(
      summary([
        { app: "radarr", verdict: "ready", lastActivityAt: hoursAgo(1), instances: [instance()], downloadsChecked: false },
        { app: "mylar", verdict: "not_started", lastActivityAt: null, instances: [], downloadsChecked: false },
      ])
    );
    expect(parsed.apps.map((app) => app.verdict)).toEqual(["ready", "not_started"]);
  });

  it("is opt-in: a previewed-only app is optional and a previewed-only instance never blocks", () => {
    const previewOnly = instance({
      location: "http://bazarr",
      configApply: null,
      optedIn: false,
      ready: false,
      blockers: [{ code: "config_apply_missing" }],
    });
    const parsed = parseSourceReadiness(
      summary([
        { app: "bazarr", verdict: "optional", lastActivityAt: hoursAgo(1), instances: [previewOnly], downloadsChecked: false },
        { app: "readarr", verdict: "ready", lastActivityAt: hoursAgo(1), instances: [instance(), { ...previewOnly, location: "http://b" }], downloadsChecked: false },
      ])
    );
    expect(parsed.apps.map((app) => app.verdict)).toEqual(["optional", "ready"]);
    expect(missingItems(parsed.apps[0]!, NOW)).toEqual([
      "Previewed only. Migrating this app is optional: it counts for the switch-over once you apply its settings.",
    ]);
    expect(missingItems(parsed.apps[1]!, NOW)).toEqual([]);
    expect(verdictLabel("optional")).toBe("Optional");
    expect(verdictLabel("not_started")).toBe("Not used");
  });

  it("refuses contradictions instead of showing an app as ready", () => {
    const contradictions = [
      // ready verdict while an instance has a blocker
      { app: "radarr", verdict: "ready", lastActivityAt: null, downloadsChecked: false, instances: [instance({ ready: false, blockers: [{ code: "files_apply_missing" }] })] },
      // an instance claims ready while carrying blockers
      { app: "radarr", verdict: "not_ready", lastActivityAt: null, downloadsChecked: false, instances: [instance({ ready: true, blockers: [{ code: "x" }] })] },
      // ready without any evidence
      { app: "radarr", verdict: "ready", lastActivityAt: null, downloadsChecked: false, instances: [] },
      // a claim that donor downloads were checked is never accepted
      { app: "radarr", verdict: "ready", lastActivityAt: null, downloadsChecked: true, instances: [instance()] },
      // opted in without any apply evidence
      { app: "radarr", verdict: "ready", lastActivityAt: null, downloadsChecked: false, instances: [instance({ configApply: null })] },
      // optional although an instance was applied
      { app: "radarr", verdict: "optional", lastActivityAt: null, downloadsChecked: false, instances: [instance()] },
      // an unknown verdict
      { app: "radarr", verdict: "probably", lastActivityAt: null, downloadsChecked: false, instances: [instance()] },
    ];
    for (const app of contradictions) expect(() => parseSourceReadiness(summary([app]))).toThrow();
    expect(() => parseSourceReadiness(null)).toThrow();
  });

  it("includes Prowlarr sources of active proxies without a configuration Apply", () => {
    const active = instance({
      location: "http://prowlarr.lan", configApply: null,
      activeProxyIndexers: [{ id: "active-proxy", configuredAt: hoursAgo(2) }],
      ready: false, blockers: [{ code: "prowlarr_reconcile_missing" }],
    });
    const source = { app: "prowlarr", verdict: "not_ready", lastActivityAt: null, downloadsChecked: false, instances: [active] };
    const [parsed] = parseSourceReadiness(summary([source])).apps;
    expect(activityLines(parsed!.instances[0]!, NOW)).toContain("Active feeds routed through Prowlarr (1)");
    expect(() => parseSourceReadiness(summary([{ ...source, app: "radarr" }]))).toThrow();
  });
});

describe("plain-word blockers and activity", () => {
  it("distinguishes confirmed Sonarr links from files awaiting identity review", () => {
    const filesApply = {
      reportId: "sonarr-files", at: hoursAgo(1),
      counts: { verified: 3, missingOnDisk: 0, sonarrRetained: 2, sonarrHeld: 1 },
    };
    expect(activityLines(instance({ configApply: null, filesApply }), NOW)).toContain(
      "Sonarr episode links: 2 confirmed, 1 awaiting review"
    );
    expect(activityLines(instance({
      configApply: null,
      filesApply: { ...filesApply, counts: { verified: 3, missingOnDisk: 0 } },
    }), NOW)).toHaveLength(1);
  });

  it("says what is missing and how old the evidence is", () => {
    expect(blockerText({ code: "config_apply_missing" }, NOW)).toBe(
      "No configuration import has been applied yet."
    );
    expect(blockerText({ code: "files_apply_stale", at: hoursAgo(3) }, NOW)).toContain(
      formatRecent(hoursAgo(3), NOW)
    );
    expect(blockerText({ code: "prowlarr_indexers_missing", at: hoursAgo(1), count: 2 }, NOW)).toContain(
      "2 Prowlarr indexer(s)"
    );
    // An unknown code still reads as an open check.
    expect(blockerText({ code: "new_rule" }, NOW)).toContain("new_rule");
  });

  it("lists blockers and open conflicts per instance, and a never-run app as missing", () => {
    const never: SourceApp = { app: "mylar", verdict: "not_started", lastActivityAt: null, instances: [], downloadsChecked: false };
    expect(missingItems(never, NOW)).toEqual([
      "Nothing from this app has been previewed or applied yet. Migrating it is optional.",
    ]);
    expect(lastActivityText(never, NOW)).toBe("Never run");
    const two = {
      app: "readarr",
      verdict: "not_ready",
      lastActivityAt: hoursAgo(72),
      downloadsChecked: false,
      instances: [
        instance({ location: "http://a" }),
        instance({
          location: "http://b",
          ready: false,
          blockers: [{ code: "config_apply_failed", at: hoursAgo(1) }],
          openConflicts: [{ area: "naming", name: "naming templates" }],
        }),
      ],
    } as SourceApp;
    expect(missingItems(two, NOW)).toEqual([
      `http://b: ${blockerText({ code: "config_apply_failed", at: hoursAgo(1) }, NOW)}`,
      "http://b: Open conflict in the last preview: naming templates",
    ]);
    expect(lastActivityText(two, NOW)).toBe(`Last activity ${formatRecent(hoursAgo(72), NOW)}`);
  });

  it("summarises the latest steps with their age and counts", () => {
    const lines = activityLines(
      instance({
        configApply: { reportId: "a", at: hoursAgo(2), counts: { created: 4, failed: 0 } },
        shadowComparison: { reportId: "s", at: hoursAgo(48), counts: { same_release: 4, different_release: 1 } },
      }) as never,
      NOW
    );
    expect(lines).toEqual([
      `Configuration import ${formatRecent(hoursAgo(2), NOW)}: 4 created, 0 failed`,
      `Shadow comparison ${formatRecent(hoursAgo(48), NOW)}: 4 same release, 1 different`,
    ]);
  });
});

describe("cutover checklist", () => {
  const conditions = (status: "pass" | "fail") =>
    (["backup", "client_paths", "download_incidents", "source_apps", "connections", "conflicts", "takeover_mode"] as const).map((id) => ({
      id,
      status,
      fixAt: "/migration",
      detail: {},
    }));

  it("is ready only when the server says so and every known condition passes", () => {
    expect(parseCutoverChecklist({ generatedAt: hoursAgo(0), ready: true, conditions: conditions("pass") }).ready).toBe(true);
    expect(parseCutoverChecklist({ generatedAt: hoursAgo(0), ready: true, conditions: conditions("fail") }).ready).toBe(false);
    // A missing condition is never assumed to pass.
    expect(
      parseCutoverChecklist({ generatedAt: hoursAgo(0), ready: true, conditions: conditions("pass").slice(1) }).ready
    ).toBe(false);
    expect(() =>
      parseCutoverChecklist({ generatedAt: hoursAgo(0), ready: true, conditions: [{ id: "x", status: "pass", fixAt: "/", detail: {} }] })
    ).toThrow();
    expect(() =>
      parseCutoverChecklist({ generatedAt: hoursAgo(0), ready: true, conditions: [{ id: "backup", status: "pass", fixAt: "https://elsewhere", detail: {} }] })
    ).toThrow();
  });

  it("explains each condition in plain words", () => {
    expect(conditionText({
      id: "download_incidents", status: "fail", fixAt: "/operations#attention",
      detail: { criticalIncidents: 1, unreconciledGrabs: 2 },
    }, NOW).detail).toContain("1 critical incident(s) in Attention and 2 uncertain transfer(s) in Activity");
    expect(conditionText({ id: "backup", status: "fail", fixAt: "/system", detail: { newestAt: null } }, NOW).detail).toBe(
      "No backup exists yet."
    );
    expect(
      conditionText(
        { id: "client_paths", status: "fail", fixAt: "/settings", detail: { clients: [{ name: "qBit", verdict: "ok" }, { name: "SAB", verdict: "no_evidence" }] } },
        NOW
      ).detail
    ).toBe("Not proven for: SAB.");
    expect(
      conditionText(
        { id: "source_apps", status: "pass", fixAt: "/migration", detail: { apps: [{ app: "radarr", verdict: "ready" }], notStarted: ["mylar"], optional: ["bazarr"] } },
        NOW
      ).detail
    ).toContain("migrating is your choice per app: mylar, bazarr");
    expect(conditionText({ id: "takeover_mode", status: "fail", fixAt: "/migration", detail: { mode: "observe" } }, NOW).detail).toBe(
      "Stage Observe: enter Shadow first so Mediarr's decisions can be compared."
    );
  });

  it("names donor library updates Mediarr does not take over yet, and the webhooks to review", () => {
    const text = (detail: Record<string, unknown>) =>
      conditionText({ id: "connections", status: "fail", fixAt: "/integrations", detail }, NOW).detail;
    expect(text({
      mediaServers: [{ app: "radarr", name: "Plex", replaced: false }, { app: "sonarr", name: "Plex", replaced: true }],
      otherConnections: [{ app: "sonarr", name: "Notifiarr" }],
      notChecked: [],
    })).toBe("Mediarr could not verify the servers used by Radarr: Plex. Check the host, port and library access under Integrations → Media servers, then run this check again. "
      + "Also used on import: Sonarr: Notifiarr. Webhook, Notifiarr, Apprise and custom-script connections can be added again under Integrations → Notifications (the donor does not hand over their keys).");
    expect(text({ mediaServers: [], otherConnections: [], notChecked: [{ app: "sonarr" }, { app: "sonarr" }] }))
      .toBe("Run a fresh preview and import for Sonarr to check which connections the donor uses on import.");
    expect(text({ mediaServers: [{ app: "radarr", name: "Plex", replaced: true }], otherConnections: [], notChecked: [] }))
      .toBe("Mediarr verified the connections to the donors’ media servers (1).");
  });
});
