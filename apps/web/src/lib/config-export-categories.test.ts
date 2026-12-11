import { describe, expect, it } from "vitest";
import {
  backupFileName,
  CONFIG_EXPORT_CATEGORIES,
  exportSelectionWarning,
  selectConfigBundle,
} from "./config-export-categories.js";

const bundle = {
  version: 1,
  exportedAt: "2026-11-10T00:00:00Z",
  qualityProfiles: [{ name: "HD" }],
  customFormats: [{ name: "x265" }],
  delayProfile: null,
  naming: { movie: "{title}" },
  indexers: [{ name: "a" }],
  downloadClients: [{ name: "q" }],
};

describe("ST125 selective configuration export", () => {
  it("keeps the envelope and only the ticked sections", () => {
    expect(selectConfigBundle(bundle, new Set(["naming", "indexers"]))).toEqual({
      version: 1,
      exportedAt: "2026-11-10T00:00:00Z",
      naming: { movie: "{title}" },
      indexers: [{ name: "a" }],
    });
  });
  it("is the full bundle when everything is ticked", () => {
    expect(selectConfigBundle(bundle, new Set(CONFIG_EXPORT_CATEGORIES))).toEqual(bundle);
  });
  it("warns when profiles leave without the formats they score", () => {
    expect(exportSelectionWarning(new Set(["qualityProfiles"]))).toBe("profilesWithoutFormats");
    expect(exportSelectionWarning(new Set(["qualityProfiles", "customFormats"]))).toBeNull();
  });
});

describe("ST109 restore point name", () => {
  it("shows the backup file name from either path style", () => {
    expect(backupFileName("/config/backups/mediarr-2026.db")).toBe("mediarr-2026.db");
    expect(backupFileName("C:\\data\\backups\\b.db")).toBe("b.db");
    expect(backupFileName(undefined)).toBeNull();
    expect(backupFileName(" ")).toBeNull();
  });
});
