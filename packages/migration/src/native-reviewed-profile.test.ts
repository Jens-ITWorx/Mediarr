import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { QUALITIES, qualityRank } from "@mediarr/release-engine";
import { planFromArr } from "./plan.js";
import { applyPlan } from "./apply.js";
import { mapProfileItems } from "./mapping.js";
import type { ArrSnapshot } from "./arr.js";

const leaf = (id: number, name: string, allowed = true) => ({ quality: { id, name }, allowed });
const sonarrItems = () => [leaf(0, "Unknown", false), leaf(1, "SDTV", false),
  { id: 1001, allowed: true, items: [leaf(3, "WEBDL-1080p"), leaf(15, "WEBRip-1080p")] },
  leaf(7, "Bluray-1080p"), leaf(20, "Bluray-1080p Remux")];
const radarrItems = () => [leaf(1, "SDTV", false), leaf(2, "DVD"), leaf(20, "Bluray-480p"), leaf(23, "DVD-R")];
function source(app: "sonarr" | "radarr"): ArrSnapshot {
  const items = app === "sonarr" ? sonarrItems() : radarrItems();
  const leaves = items.flatMap(item => "items" in item ? item.items : [item]);
  return { source: { app, version: "fixture", location: `fixture:${app}` }, movies: [], series: [], episodesBySeriesId: new Map(), artists: [],
    albumsByArtistId: new Map(), tracksByAlbumId: new Map(), authors: [],
    qualityProfiles: [{ id: 1, name: `Native ${app}`, items, cutoff: app === "sonarr" ? 20 : 2, upgradeAllowed: true, minFormatScore: 0, cutoffFormatScore: null, formatItems: [] }],
    qualityDefinitions: leaves.map(({ quality }) => ({ id: quality.id + 100, quality, minSize: 1, maxSize: 30, preferredSize: 10 })),
    customFormats: [], namingConfig: null, delayProfiles: [], tags: [], rootFolders: [], indexers: [], downloadClients: [], languageProfiles: [] };
}
let ctx: TestDbContext;
beforeEach(async () => { ctx = await createSqliteTestDb(); });
afterEach(async () => { await ctx.cleanup(); });

it("keeps the strict donor-order mapper unchanged while explicitly reviewing native missing ranks and group replacement", () => {
  const items = sonarrItems();
  expect(mapProfileItems(items, 20, new Map()).unsupported.join(" ")).toContain("missing rank evidence");
  const mapped = mapProfileItems(items, 20, new Map(), "native-reviewed");
  expect(mapped.unsupported).toEqual([]); expect(mapped.cutoff).toBe("Remux-1080p");
  expect(mapped.qualityGroups).toBeNull(); expect(mapped.allowed).not.toContain("CAM"); expect(mapped.allowed).not.toContain("TELESYNC");
  expect(mapped.qualityPolicy).toMatchObject({ semantics: "native-reviewed", donorParity: false, ranking: "native-default", defaultOrder: [...QUALITIES],
    sourceGroups: [{ id: 1001, allowed: true, qualityIds: [3, 15] }] });
  expect(mapped.qualityPolicy?.unrepresentedNativeQualities).toEqual(expect.arrayContaining(["CAM", "TELESYNC"]));
  expect(mapped.qualityPolicy?.notes.join(" ")).toContain("replaces donor order and equal-rank groups");
  expect(qualityRank("WEBDL-1080p", mapped.qualityGroups)).toBeGreaterThan(qualityRank("WEBRip-1080p", mapped.qualityGroups));
});

it("collapses equivalent Radarr aliases but refuses conflicting permissions, groups, identities and ambiguous cutoff", () => {
  const native = (items: Parameters<typeof mapProfileItems>[0], cutoff = 2) => mapProfileItems(items, cutoff, new Map(), "native-reviewed");
  expect(native(radarrItems())).toMatchObject({ allowed: ["DVD"], cutoff: "DVD", unsupported: [] });
  expect(native([leaf(2, "DVD"), leaf(23, "DVD-R", false)]).unsupported.join(" ")).toContain("contradictory alias");
  expect(native([{ id: 100, allowed: true, items: [leaf(2, "DVD")] }, leaf(23, "DVD-R")]).unsupported.join(" ")).toContain("group evidence");
  expect(native([leaf(2, "DVD"), leaf(2, "DVD-R")]).unsupported.join(" ")).toContain("ambiguous");
  expect(native([{ id: 100, allowed: true, items: [leaf(2, "DVD"), leaf(7, "Bluray-1080p")] }], 100).unsupported.join(" ")).toContain("unambiguous allowed native quality");
  expect(native([leaf(2, "DVD"), leaf(99, "BR-DISK")]).unsupported.join(" ")).toContain("unsupported allowed");
});

it.each(["sonarr", "radarr"] as const)("previews and applies an ordinary %s profile only under native-reviewed opt-in with exact size and quality evidence", async app => {
  const donor = source(app), db = ctx.handle.db;
  expect((await planFromArr(db, donor)).items.filter(item => item.kind === "quality-profile")).toEqual([]);
  const plan = await planFromArr(db, donor, { arrSizePolicy: "native-reviewed" });
  expect(plan.unsupported.filter(note => note.area === "quality-profile")).toEqual([]);
  const payload = plan.items.find(item => item.kind === "quality-profile")!.payload as Record<string, unknown>;
  expect(payload.translation).toMatchObject({ donorOrderRetained: false, cutoffFallback: false, qualityPolicy: { donorParity: false, ranking: "native-default" } });
  expect(payload.sizeNotes).toEqual(expect.arrayContaining([expect.stringContaining("replaces donor order")]));
  expect(payload.sizeLimits).toMatchObject({ [app === "sonarr" ? "Remux-1080p" : "DVD"]: { unit: "MiB/min", min: 1, max: 30, preferred: 10 } });
  expect((await applyPlan(db, plan)).failed).toEqual([]);
  const saved = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
  expect(JSON.parse(saved.items)).toEqual(app === "sonarr" ? ["WEBDL-1080p", "WEBRip-1080p", "Bluray-1080p", "Remux-1080p"] : ["DVD"]);
  expect(saved.quality_groups).toBeNull(); expect(saved.cutoff).toBe(app === "sonarr" ? "Remux-1080p" : "DVD");
});

it("refuses a whole native profile for conflicting alias sizes or contradictory scored-format evidence", async () => {
  const donor = source("radarr");
  donor.qualityDefinitions!.find(row => (row.quality as { id: number }).id === 23)!.maxSize = 40;
  expect((await planFromArr(ctx.handle.db, donor, { arrSizePolicy: "native-reviewed" })).unsupported.some(note => note.reason.includes("Incompatible size definitions"))).toBe(true);
  const scored = source("sonarr");
  scored.customFormats = [{ id: 1, name: "HEVC", specifications: [{ implementation: "ReleaseTitleSpecification", required: true, negate: false, fields: [{ name: "value", value: "HEVC" }] }] }];
  scored.qualityProfiles[0]!.formatItems = [{ format: 1, name: "HEVC", score: 0 }, { format: 1, name: "HEVC", score: 100 }];
  const refused = await planFromArr(ctx.handle.db, scored, { arrSizePolicy: "native-reviewed" });
  expect(refused.items.some(item => item.kind === "quality-profile")).toBe(false);
  expect(refused.unsupported.some(note => note.reason.includes("scored custom formats cannot be preserved"))).toBe(true);
});
