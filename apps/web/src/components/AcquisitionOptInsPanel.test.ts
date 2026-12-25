import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { t } from "../i18n/messages.js";
import { activeOptInCount, readAcquisitionOptIns } from "../lib/acquisition-opt-ins.js";
import { AcquisitionOptInsPanel, TagSubtitleRule } from "./AcquisitionOptInsPanel.js";

const rule = { tagId: 7, profileId: "nl", missing: false };
function read(overrides: Record<string, unknown>) {
  return readAcquisitionOptIns({
    holdGrabs: false, languageProfiles: [{ id: "nl", name: "Dutch" }], qualityProfiles: [],
    importMinFreeSpace: { bytes: null, defaultBytes: 100, donors: [] }, revisionPreference: { donors: [] },
    subtitleTags: [{ id: 7, label: "Family" }], tagSubtitleProfile: rule, tagSubtitleProfileInvalid: false,
    ...overrides,
  });
}
function render(data: ReturnType<typeof read>, disabled = false) {
  return renderToStaticMarkup(createElement(TagSubtitleRule, { data, disabled, onSave: () => undefined }));
}

describe("tag subtitle profile", () => {
  it("only exposes acquisition settings to admins", () => {
    const client = new QueryClient();
    const panel = (role: string) => {
      client.setQueryData(["session"], { user: { id: "actor", role } });
      return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(AcquisitionOptInsPanel)));
    };
    expect(panel("operator")).toBe("");
    expect(panel("admin")).toContain(t("acquisitionOptIns.title"));
    client.clear();
  });
  it("starts off with no implicit selection and excludes malformed tags", () => {
    const data = read({ tagSubtitleProfile: null, subtitleTags: [{ id: "7", label: "Bad" }, { id: 0, label: "Bad" }, { id: 3, label: " " }] });
    expect(data.subtitleTags).toEqual([]);
    expect(activeOptInCount(data)).toBe(0);
    const html = render(data);
    expect(html).toContain(t("acquisitionOptIns.tag.empty"));
    expect(html).not.toContain(t("acquisitionOptIns.tag.disable"));
    expect(html).toMatch(/<button[^>]* disabled=""/);
  });
  it("selects both saved references, counts the rule once and disables all writes under Observe", () => {
    const data = read({});
    expect(activeOptInCount(data)).toBe(1);
    const html = render(data, true);
    expect(html).toMatch(/selected="">Family</);
    expect(html).toMatch(/selected="">Dutch</);
    expect(html.match(/<select[^>]* disabled=""/g)).toHaveLength(2);
    expect(html.match(/<button[^>]* disabled=""/g)).toHaveLength(2);
  });
  it.each([
    { subtitleTags: [] },
    { languageProfiles: [] },
    { tagSubtitleProfile: { ...rule, missing: true } },
    { tagSubtitleProfile: null, tagSubtitleProfileInvalid: true },
    { tagSubtitleProfile: { ...rule, tagId: "7" } },
  ])("exposes a warning and an enabled clear action for an inactive rule %j", (overrides) => {
    const data = read(overrides);
    expect(activeOptInCount(data)).toBe(0);
    const html = render(data);
    expect(html).toContain('role="alert"');
    expect(html).toContain(t("acquisitionOptIns.tag.invalid"));
    const buttons = html.match(/<button.*?<\/button>/g);
    expect(buttons?.at(-1)).toContain(t("acquisitionOptIns.tag.disable"));
    expect(buttons?.at(-1)).not.toContain(' disabled=""');
  });
});
