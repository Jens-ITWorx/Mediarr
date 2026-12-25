import { describe, expect, it } from "vitest";
import { summarizeArrConnections } from "./connect.js";

const field = (name: string, value: unknown) => ({ name, value });

describe("donor Connect summary", () => {
  it("recognizes Lidarr release imports without a track upgrade", () => {
    expect(summarizeArrConnections([
      { implementation: "PlexServer", onReleaseImport: true, fields: [field("host", "plex")] },
    ])).toMatchObject([{ kind: "plex", onImport: true }]);
  });

  it("keeps kind, host and the import trigger, and never a token, path or query", () => {
    const summary = summarizeArrConnections([
      { name: "Plex", implementation: "PlexServer", onDownload: true, onUpgrade: true,
        fields: [field("host", "192.0.2.5"), field("port", 32400), field("authToken", "secret-token"), field("updateLibrary", true)] },
      { name: "Notifiarr", implementation: "Webhook", onGrab: true, onDownload: true,
        fields: [field("url", "https://notifiarr.example/api/v1/notification/sonarr/secret-key?x=1"), field("method", 1)] },
      { name: "Emby", implementation: "MediaBrowser", onDownload: true,
        fields: [field("host", "emby.local"), field("port", 8096), field("apiKey", "k"), field("updateLibrary", false)] },
      { name: "Grabs only", implementation: "Discord", onGrab: true, fields: [field("webHookUrl", "https://discord.example/x")] },
    ]);
    expect(summary).toEqual([
      { name: "Emby", implementation: "MediaBrowser", kind: "emby", host: "emby.local:8096", onImport: false },
      { name: "Grabs only", implementation: "Discord", kind: "other", host: null, onImport: false },
      { name: "Notifiarr", implementation: "Webhook", kind: "webhook", host: "notifiarr.example", onImport: true },
      { name: "Plex", implementation: "PlexServer", kind: "plex", host: "192.0.2.5:32400", onImport: true },
    ]);
    expect(JSON.stringify(summary)).not.toMatch(/secret|token|apiKey|x=1/);
  });

  it("drops rows without an implementation and bounds the list", () => {
    const rows = Array.from({ length: 80 }, (_, index) => ({ name: `W${String(index).padStart(2, "0")}`, implementation: "Webhook" }));
    expect(summarizeArrConnections([{ name: "x" }, ...rows])).toHaveLength(63);
  });
});

describe("donor import free-space floor", () => {
  it("converts the donor's megabytes to bytes and ignores unusable values", async () => {
    const { arrImportMinFreeBytes } = await import("./connect.js");
    expect(arrImportMinFreeBytes({ minimumFreeSpaceWhenImporting: 102400 })).toBe(100 * 1024 ** 3);
    expect(arrImportMinFreeBytes({ minimumFreeSpaceWhenImporting: 0 })).toBe(0);
    expect(arrImportMinFreeBytes({ minimumFreeSpaceWhenImporting: "100" })).toBeNull();
    expect(arrImportMinFreeBytes({ minimumFreeSpaceWhenImporting: -1 })).toBeNull();
    expect(arrImportMinFreeBytes(null)).toBeNull();
  });
});

describe("donor propers and repacks setting", () => {
  it("reads the three Radarr/Sonarr values in any case and nothing else", async () => {
    const { arrRevisionPreference } = await import("./connect.js");
    expect(arrRevisionPreference({ downloadPropersAndRepacks: "doNotPrefer" })).toBe("doNotPrefer");
    expect(arrRevisionPreference({ downloadPropersAndRepacks: "PreferAndUpgrade" })).toBe("preferAndUpgrade");
    expect(arrRevisionPreference({ downloadPropersAndRepacks: "always" })).toBeNull();
    expect(arrRevisionPreference({})).toBeNull();
  });
});
