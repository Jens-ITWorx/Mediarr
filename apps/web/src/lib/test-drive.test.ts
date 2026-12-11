import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { englishCatalog as en } from "../i18n/messages.js";
import { nl } from "../i18n/nl.js";
import {
  TEST_DRIVE_ENDPOINTS,
  movieFileTemplate,
  namingPreviewBody,
  targetPath,
  testDriveOutcome,
  testDriveStreamUrl,
  type TestDriveCandidate,
} from "./test-drive.js";

const candidate = (over: Partial<TestDriveCandidate>): TestDriveCandidate => ({
  groupKey: "g",
  title: "Arrival.2016.2160p.WEB-DL-FLUX",
  indexers: ["Indexer A"],
  seeders: 10,
  quality: "WEBDL-2160p",
  formatScore: 100,
  matchedFormats: [{ name: "HDR", score: 100 }],
  rejections: [],
  pending: false,
  accepted: true,
  parsed: { releaseGroup: "FLUX" },
  ...over,
});

/** Every string literal and template text in a source file, comments excluded. */
function sourceStrings(relative: string): string[] {
  const file = ts.createSourceFile(relative, readFileSync(new URL(relative, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, relative.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) out.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

describe("test drive (SN071)", () => {
  it("summarises the releases, the chosen one and why", () => {
    const outcome = testDriveOutcome(
      [candidate({ groupKey: "a" }), candidate({ groupKey: "b", formatScore: 10 }), candidate({ groupKey: "c", accepted: false, rejections: ["size too large"] })],
      "a"
    );
    expect(outcome).toMatchObject({ total: 3, accepted: 2, rejected: 1, topRejections: [] });
    expect(outcome.winner?.groupKey).toBe("a");
    expect(outcome.reasons.map((reason) => reason.key)).toEqual([
      "testDrive.reason.quality",
      "testDrive.reason.score",
      "testDrive.reason.formats",
      "testDrive.reason.ranked",
    ]);
  });

  it("says when a chosen release waits for the delay profile", () => {
    const outcome = testDriveOutcome([candidate({ groupKey: "a", pending: true, matchedFormats: [] })], "a");
    expect(outcome.reasons.map((reason) => reason.key)).toEqual(["testDrive.reason.quality", "testDrive.reason.score", "testDrive.reason.pending"]);
  });

  it("lists the most common rejections when nothing is chosen", () => {
    const outcome = testDriveOutcome(
      [
        candidate({ groupKey: "a", accepted: false, rejections: ["quality not wanted", "too small"] }),
        candidate({ groupKey: "b", accepted: false, rejections: ["quality not wanted"] }),
      ],
      null
    );
    expect(outcome.winner).toBeNull();
    expect(outcome.topRejections).toEqual([
      { reason: "quality not wanted", count: 2 },
      { reason: "too small", count: 1 },
    ]);
  });

  it("reads the effective movie template and builds a preview body from the chosen release", () => {
    expect(movieFileTemplate({ defaults: { movieFile: "{MovieTitle}" }, overrides: {} })).toBe("{MovieTitle}");
    expect(movieFileTemplate({ defaults: { movieFile: "{MovieTitle}" }, overrides: { movieFile: "{MovieTitle} ({Year})" } })).toBe("{MovieTitle} ({Year})");
    expect(movieFileTemplate(null)).toBeNull();
    expect(namingPreviewBody("{MovieTitle}", { title: "Arrival", year: 2016 }, candidate({}))).toEqual({
      domain: "movie",
      template: "{MovieTitle}",
      movie: { title: "Arrival", year: 2016, quality: "WEBDL-2160p", releaseGroup: "FLUX" },
    });
    expect(namingPreviewBody("{MovieTitle}", { title: "Arrival", year: null }, null).movie).toEqual({ title: "Arrival", year: null });
  });

  it("roots the target path only under an unambiguous movie root", () => {
    expect(targetPath("/Arrival (2016)/Arrival.mkv", ["/mnt/user/movies/"])).toEqual({ path: "/mnt/user/movies/Arrival (2016)/Arrival.mkv", rooted: true });
    expect(targetPath("/Arrival (2016)/Arrival.mkv", ["/a", "/b"])).toEqual({ path: "/Arrival (2016)/Arrival.mkv", rooted: false });
    expect(targetPath("/Arrival (2016)/Arrival.mkv", ["D:\\Movies"]).path).toBe("D:\\Movies\\Arrival (2016)\\Arrival.mkv");
  });

  it("searches through the read-only interactive stream", () => {
    expect(testDriveStreamUrl("m1")).toBe("/api/v1/search/interactive/stream?resourceRef=movie%3Am1&fresh=true");
  });

  it("has no code path to acquire or grab anything", () => {
    for (const path of Object.values(TEST_DRIVE_ENDPOINTS)) expect(path).not.toMatch(/acquire|grab|download-clients|\/jobs/i);
    for (const file of ["../components/OnboardingTestDrive.tsx", "./test-drive.ts"]) {
      const strings = sourceStrings(file);
      for (const text of strings) expect(text, `${file}: ${text}`).not.toMatch(/acquire|grab|\/search\/manual|\/download-clients|\/jobs/i);
      // every request path comes from the reviewed endpoint list: no other API path literal exists
      const paths = strings.filter((text) => /^\/[a-z]/.test(text) && !/^\/api\/v1\/search\/interactive/.test(text));
      // (plus the one in-app navigation link to the indexer settings)
      for (const path of paths) expect([...Object.values(TEST_DRIVE_ENDPOINTS), "/indexers"], `${file}: ${path}`).toContain(path);
    }
    // the only non-GET request is the in-memory naming preview
    const component = readFileSync(new URL("../components/OnboardingTestDrive.tsx", import.meta.url), "utf8");
    expect(component.match(/method:\s*"[A-Z]+"/g)).toEqual(['method: "POST"']);
    expect(component).toMatch(/TEST_DRIVE_ENDPOINTS\.namingPreview,\s*\{\s*method: "POST"/);
  });

  it("has English and Dutch text for every key it uses", () => {
    const keys = Object.keys(en).filter((key) => key.startsWith("testDrive."));
    expect(keys.length).toBeGreaterThan(30);
    for (const key of keys) expect(nl[key as keyof typeof nl], key).toBeTruthy();
  });
});
