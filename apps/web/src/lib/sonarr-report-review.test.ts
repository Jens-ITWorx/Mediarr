import { describe, expect, it } from "vitest";
import { collectSonarrBulkSelection, reviewOperationAllows, validSonarrReportSource, verifiedSonarrReportPreview as verified, type SonarrReportOperation } from "./sonarr-report-review.js";

const verifiedSonarrReportPreview = (value: unknown, paths: string[], operation: SonarrReportOperation) =>
  verified(value, paths.map((path) => ({ path, operation })));

const path = "/Series/Example/one.mkv";
const reportId = "df6cd1be-2e88-4d71-af7a-051bab849690";

describe("report-scoped Sonarr review", () => {
  it("only sends credentials to a valid source preserved by the Sonarr report", () => {
    expect(validSonarrReportSource({ app: "sonarr", location: "http://host:8989/sonarr" })).toBe("http://host:8989/sonarr");
    for (const location of ["https://user:pass@example.com", "http://host?key=value", "http://host/#x", "file:///Series", "/relative"]) {
      expect(validSonarrReportSource({ app: "sonarr", location })).toBeNull();
    }
    expect(validSonarrReportSource({ app: "radarr", location: "http://host:8989" })).toBeNull();
    expect(validSonarrReportSource()).toBeNull();
  });

  it("leaves unassigned, ambiguous and unknown holds unselectable", () => {
    expect(reviewOperationAllows("link", "sonarr-link-requires-review")).toBe(true);
    expect(reviewOperationAllows("metadata", "sonarr-retained-file-evidence-changed")).toBe(true);
    expect(reviewOperationAllows("metadata", "local-file-owner-conflict")).toBe(false);
    expect(reviewOperationAllows("rebind", "local-file-owner-conflict")).toBe(true);
    for (const reason of ["donor-episode-unassigned", "future-hold-code", "ambiguous-series-or-path"]) {
      expect(reviewOperationAllows("link", reason)).toBe(false);
    }
  });

  it("requires complete exact paths and valid owner evidence from the live Provider Preview", () => {
    const row = { path, disposition: "rebind", episodeIds: ["new"], previousEpisodeId: "old" };
    const accepted = { reportId, held: [], providerReviewed: [row] };
    expect(verifiedSonarrReportPreview(accepted, [path], "rebind")).toBe(true);
    expect(verifiedSonarrReportPreview({ ...accepted, held: [{ path, reason: "mismatch" }] }, [path], "rebind")).toBe(false);
    expect(verifiedSonarrReportPreview({ ...accepted, held: undefined }, [path], "rebind")).toBe(false);
    expect(verifiedSonarrReportPreview(accepted, ["/Series/Other/file.mkv"], "rebind")).toBe(false);
    expect(verifiedSonarrReportPreview(accepted, [path, "/Series/Other/file.mkv"], "rebind")).toBe(false);
    expect(verifiedSonarrReportPreview(accepted, [path], "retain")).toBe(false);
    expect(verifiedSonarrReportPreview({ ...accepted, providerReviewed: [{ ...row, previousEpisodeId: "new" }] }, [path], "rebind")).toBe(false);
    expect(verifiedSonarrReportPreview({ ...accepted, providerReviewed: [row, row] }, [path], "rebind")).toBe(false);
  });

  it("requires exactly one matching, fully evidenced metadata row for each selected path", () => {
    const metadataRefreshes = [{ path, title: "Show", before: { sizeBytes: 12, inode: "100" }, after: { sizeBytes: 13, inode: "101" } }];
    const accepted = { reportId, held: [], metadataRefreshes };
    expect(verifiedSonarrReportPreview(accepted, [path], "metadata")).toBe(true);
    expect(verifiedSonarrReportPreview({ ...accepted, metadataRefreshes: [{ path }] }, [path], "metadata")).toBe(false);
    expect(verifiedSonarrReportPreview(accepted, [path, path], "metadata")).toBe(false);
    expect(verifiedSonarrReportPreview({ ...accepted, reportId: "" }, [path], "metadata")).toBe(false);
  });
});

describe("bulk selection for a provider review", () => {
  const pages = [
    { findings: [
      { donorPath: "/S/Friends/a.mkv", reason: "local-file-owner-conflict", title: "Friends" },
      { donorPath: "/S/Bones/b.mkv", reason: "local-file-owner-conflict", title: "Bones" },
      { donorPath: "/S/Friends/c.mkv", reason: "sonarr-link-requires-review", title: "Friends" },
    ], nextAfter: 3 },
    { findings: [
      { donorPath: "/S/Friends/d.mkv", reason: "local-file-owner-conflict", title: "Friends" },
      { donorPath: "/S/Friends/e.mkv", reason: "local-file-owner-conflict", title: "friends " },
    ], nextAfter: null },
  ];
  const read = async (after: number) => pages[after === 0 ? 0 : 1]!;

  it("takes every page of one reason and series, skipping what is already selected", async () => {
    const result = await collectSonarrBulkSelection(read, {
      reason: "local-file-owner-conflict", operation: "rebind", series: "Friends", room: 10,
      selected: new Set(["/S/Friends/d.mkv"]),
    });
    expect(result).toEqual({ paths: ["/S/Friends/a.mkv", "/S/Friends/e.mkv"], more: false });
  });

  it("stops at the remaining room and says more files match", async () => {
    const result = await collectSonarrBulkSelection(read, {
      reason: "local-file-owner-conflict", operation: "rebind", series: "", room: 2, selected: new Set(),
    });
    expect(result).toEqual({ paths: ["/S/Friends/a.mkv", "/S/Bones/b.mkv"], more: true });
  });

  it("selects nothing for an operation the reason does not allow", async () => {
    const result = await collectSonarrBulkSelection(read, {
      reason: "local-file-owner-conflict", operation: "link", series: "", room: 10, selected: new Set(),
    });
    expect(result).toEqual({ paths: [], more: false });
  });
});
