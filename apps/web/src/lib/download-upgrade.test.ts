import { describe, expect, it } from "vitest";
import { upgradeView } from "./download-rows.js";
import { t } from "../i18n/messages.js";

describe("OP035 upgrade row text", () => {
  it("names the quality a grab replaces and the one it brings", () => {
    expect(upgradeView({ upgrade: { from: "WEBDL-720p", to: "Bluray-1080p" } })).toEqual({
      text: t("downloads.upgrade", { from: "WEBDL-720p", to: "Bluray-1080p" }),
      label: t("downloads.upgrade.label", { from: "WEBDL-720p", to: "Bluray-1080p" }),
    });
    expect(upgradeView({ upgrade: { from: "WEBDL-720p", to: "Bluray-1080p" } })?.text).toContain("WEBDL-720p");
  });

  it("says unknown for a side the server could not read instead of guessing", () => {
    const unknown = t("downloads.upgrade.unknown");
    expect(upgradeView({ upgrade: { from: null, to: "Bluray-1080p" } })?.text).toBe(t("downloads.upgrade", { from: unknown, to: "Bluray-1080p" }));
    expect(upgradeView({ upgrade: { from: "HDTV-720p", to: " " } })?.text).toBe(t("downloads.upgrade", { from: "HDTV-720p", to: unknown }));
    expect(upgradeView({ upgrade: { from: null, to: null } })?.label).toBe(t("downloads.upgrade.label", { from: unknown, to: unknown }));
  });

  it("shows nothing for a first download or an older server", () => {
    expect(upgradeView({})).toBeNull();
    expect(upgradeView({ upgrade: null })).toBeNull();
  });
});
