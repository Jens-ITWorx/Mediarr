import { createElement } from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  RepresentationGapReconciliationControls,
  representationGapCanReconcile,
  representationGapReconciliationApplyBody,
} from "./WorkbenchPage.js";
import { withEnglishCatalog } from "../i18n/source-text.js";

// Catalog calls shown as their English templates (audit W13), so the visible text stays checked.
const source = withEnglishCatalog(readFileSync(new URL("./WorkbenchPage.tsx", import.meta.url), "utf8"));
const podcastPreview = {
  status: "ready",
  domain: "podcast",
  kind: "stale_asset",
  resourceRef: "episode:23",
  targetRef: "podcast-episode:opaque-id",
  label: "Episode 23",
  beforeStatus: "attached",
  afterStatus: "wanted",
  fileAssetId: "asset-23",
  mappingCount: 1,
  holderCount: 0,
  evidenceToken: "review-token",
  mediaBytesMutated: false,
} as const;
const bookPreview = {
  status: "ready",
  domain: "book",
  kind: "stale_asset",
  resourceRef: "book:format-23",
  targetRef: "book-format-target:format-23",
  label: "Harper Voyager paperback",
  beforeStatus: "fulfilled",
  afterStatus: "wanted",
  fileAssetId: "asset-book-format-23",
  mappingCount: 1,
  holderCount: 0,
  evidenceToken: "book-review-token",
  mediaBytesMutated: false,
} as const;
const audiobookPreview = {
  status: "ready",
  domain: "audiobook",
  kind: "stale_asset",
  resourceRef: "audiobook-edition:edition-23",
  targetRef: "audiobook-part:part-23",
  label: "The Way of Kings · part 1",
  beforeStatus: "present",
  afterStatus: "missing",
  representationBeforeStatus: "filled",
  representationAfterStatus: "incomplete",
  fileAssetId: "asset-audiobook-part-23",
  mappingCount: 1,
  holderCount: 0,
  evidenceToken: "audiobook-review-token",
  mediaBytesMutated: false,
} as const;
const comicPreview = {
  status: "ready",
  domain: "comic",
  kind: "stale_asset",
  resourceRef: "comic-issue:issue-23",
  targetRef: "comic-issue:issue-23",
  label: "The Amazing Comic #23",
  beforeStatus: "attached",
  afterStatus: "wanted",
  fileAssetId: "asset-comic-issue-23",
  mappingCount: 1,
  holderCount: 0,
  evidenceToken: "comic-review-token",
  mediaBytesMutated: false,
} as const;

describe("Workbench representation-gap integrity", () => {
  it("exposes the read-only cross-domain gap endpoint in the product UI", () => {
    expect(source).toContain('"/workbench/representation-gaps?limit=200"');
    expect(source).toContain('id="workbench-representation-gaps"');
    expect(source).toContain('title={t("Representation gaps")}');
    expect(source).toContain("Ordinary Wanted items are");
    expect(source).toContain("Host paths are never returned by this endpoint");
  });

  it("reuses the existing reviewed Workbench repair engine for only proven safe gaps", () => {
    expect(source).toContain('"/workbench/repairs/preview"');
    expect(source).toContain('"/workbench/repairs/apply"');
    expect(source).toContain("Preview safe repair");
    expect(source).toContain("Apply reviewed repair");
    expect(source).toContain("Existing Workbench repair evidence is preferred");
  });

  it("offers bounded reviewed Movie/Series and per-domain reconciliation with other domain handoffs", () => {
    expect(source).toContain('"/workbench/representation-gaps/preview"');
    expect(source).toContain('"/workbench/representation-gaps/apply"');
    expect(source).toContain("Review reconciliation");
    expect(source).toContain("Apply reviewed reconciliation");
    expect(source).toContain("reviewed: true");
    expect(source).toContain('domain === "podcast"');
    expect(source).toContain('domain === "comic"');
    expect(source).toContain("evidenceToken: reviewed.evidenceToken");
    expect(source).toContain("preserving mappings");
    expect(source).toContain("{item.handoff.label}");
    expect(source).toContain("{item.handoff.href}");
  });

  it("allows only stale Podcast gaps without repair candidates and preserves Movie/Series gating", () => {
    expect(representationGapCanReconcile("podcast", "stale_asset", null)).toBe(true);
    expect(representationGapCanReconcile("comic", "stale_asset", null)).toBe(true);
    expect(representationGapCanReconcile("comic", "missing_asset", null)).toBe(false);
    expect(representationGapCanReconcile("book", "stale_asset", null)).toBe(true);
    expect(representationGapCanReconcile("book", "missing_asset", null)).toBe(false);
    expect(
      representationGapCanReconcile("book", "stale_asset", {
        candidateId: "repair-book-format",
        kind: "restore_presence",
        actionable: true,
        reviewReason: null,
      })
    ).toBe(false);
    expect(representationGapCanReconcile("podcast", "missing_asset", null)).toBe(false);
    expect(
      representationGapCanReconcile("podcast", "stale_asset", {
        candidateId: "repair-1",
        kind: "restore_presence",
        actionable: true,
        reviewReason: null,
      })
    ).toBe(false);
    expect(
      representationGapCanReconcile("comic", "stale_asset", {
        candidateId: "repair-comic-issue",
        kind: "restore_presence",
        actionable: false,
        reviewReason: "Needs review",
      })
    ).toBe(false);
    expect(
      representationGapCanReconcile("podcast", "stale_asset", {
        candidateId: "repair-2",
        kind: "restore_presence",
        actionable: false,
        reviewReason: "Needs review",
      })
    ).toBe(false);
    expect(representationGapCanReconcile("movie", "missing_asset", null)).toBe(true);
    expect(
      representationGapCanReconcile("series", "stale_asset", {
        candidateId: "repair-3",
        kind: "restore_presence",
        actionable: false,
        reviewReason: "Needs review",
      })
    ).toBe(false);
  });

  it("allows only exact stale Audiobook part targets without repair candidates", () => {
    expect(
      representationGapCanReconcile("audiobook", "stale_asset", null, "audiobook-part:part-23")
    ).toBe(true);
    expect(representationGapCanReconcile("audiobook", "stale_asset", null)).toBe(false);
    expect(
      representationGapCanReconcile("audiobook", "stale_asset", null, "audiobook-edition:23")
    ).toBe(false);
    expect(
      representationGapCanReconcile("audiobook", "stale_asset", null, "audiobook-part:bad:id")
    ).toBe(false);
    expect(
      representationGapCanReconcile("audiobook", "missing_asset", null, "audiobook-part:23")
    ).toBe(false);
    expect(
      representationGapCanReconcile(
        "audiobook",
        "stale_asset",
        {
          candidateId: "repair-audiobook-part",
          kind: "restore_presence",
          actionable: true,
          reviewReason: null,
        },
        "audiobook-part:part-23"
      )
    ).toBe(false);
  });

  it("renders Podcast episode wording and disables apply in Observe", () => {
    const html = renderToStaticMarkup(
      createElement(RepresentationGapReconciliationControls, {
        domain: "podcast",
        targetRef: podcastPreview.targetRef,
        preview: podcastPreview,
        reviewing: false,
        applying: false,
        observing: true,
        onPreview: () => undefined,
        onApply: () => undefined,
      })
    );

    expect(html).toContain("Review episode reconciliation");
    expect(html).toContain("attached</strong> → <strong>wanted");
    expect(html).toContain("FileAsset");
    expect(html).toContain("asset-23");
    expect(html).toContain("1 mapping and 0 active holders recorded");
    expect(html).toContain("Set podcast episode to Wanted");
    expect(html).toContain("disabled=");
    expect(html).toContain("media bytes are unchanged");
    expect(html).not.toContain("Movie");
    expect(html).not.toContain("Series");
    expect(html).not.toContain("delete");
  });

  it("renders exact Book format and asset evidence and disables apply in Observe", () => {
    const html = renderToStaticMarkup(
      createElement(RepresentationGapReconciliationControls, {
        domain: "book",
        targetRef: bookPreview.targetRef,
        preview: bookPreview,
        reviewing: false,
        applying: false,
        observing: true,
        onPreview: () => undefined,
        onApply: () => undefined,
      })
    );

    expect(html).toContain("Review book format reconciliation");
    expect(html).toContain("Harper Voyager paperback");
    expect(html).toContain("book-format-target:format-23");
    expect(html).toContain("asset-book-format-23");
    expect(html).toContain("fulfilled</strong> → <strong>wanted");
    expect(html).toContain("1 mapping and 0 active holders recorded");
    expect(html).toContain("Set book format to Wanted");
    expect(html).toContain("disabled=");
    expect(html).toContain("media bytes are unchanged");
    expect(html).not.toContain("Movie");
    expect(html).not.toContain("Series");
    expect(html).not.toContain("delete");
  });

  it("reviews one Audiobook part, preserves other representations, and disables apply in Observe", () => {
    const renderControls = (observing: boolean) =>
      renderToStaticMarkup(
        createElement(RepresentationGapReconciliationControls, {
          domain: "audiobook",
          targetRef: audiobookPreview.targetRef,
          preview: audiobookPreview,
          reviewing: false,
          applying: false,
          observing,
          onPreview: () => undefined,
          onApply: () => undefined,
        })
      );
    const observedHtml = renderControls(true);
    const activeHtml = renderControls(false);

    expect(observedHtml).toContain("Review audiobook part reconciliation");
    expect(observedHtml).toContain("The Way of Kings · part 1");
    expect(observedHtml).toContain("audiobook-part:part-23");
    expect(observedHtml).toContain("asset-audiobook-part-23");
    expect(observedHtml).toContain("present</strong> → <strong>missing");
    expect(observedHtml).toContain("filled</strong> → <strong>incomplete");
    expect(observedHtml).toContain("only this part missing");
    expect(observedHtml).toContain(
      "other parts, other representations and media bytes are unchanged"
    );
    expect(observedHtml).toContain("Mark audiobook part missing");
    expect(observedHtml).toContain("disabled=");
    expect(activeHtml).toContain("Mark audiobook part missing");
    expect(activeHtml).not.toContain("disabled=");
    expect(observedHtml).not.toContain("Set audiobook to Wanted");
    expect(observedHtml).not.toContain("delete");
  });

  it("renders exact Comic issue evidence and disables apply in Observe", () => {
    const html = renderToStaticMarkup(
      createElement(RepresentationGapReconciliationControls, {
        domain: "comic",
        targetRef: comicPreview.targetRef,
        preview: comicPreview,
        reviewing: false,
        applying: false,
        observing: true,
        onPreview: () => undefined,
        onApply: () => undefined,
      })
    );

    expect(html).toContain("Review Comic issue reconciliation");
    expect(html).toContain("The Amazing Comic #23");
    expect(html).toContain("comic-issue:issue-23");
    expect(html).toContain("asset-comic-issue-23");
    expect(html).toContain("attached</strong> → <strong>wanted");
    expect(html).toContain("1 mapping and 0 active holders recorded");
    expect(html).toContain("Set comic issue to Wanted");
    expect(html).toContain("disabled=");
    expect(html).toContain("media bytes are unchanged");
    expect(html).not.toContain("Movie");
    expect(html).not.toContain("Series");
    expect(html).not.toContain("delete");
  });

  it("keeps the preview evidence token in the reviewed apply request", () => {
    expect(representationGapReconciliationApplyBody(podcastPreview)).toEqual({
      targetRef: podcastPreview.targetRef,
      evidenceToken: podcastPreview.evidenceToken,
      reviewed: true,
    });
  });

  it("applies only the exact reviewed Book target and evidence token", () => {
    expect(representationGapReconciliationApplyBody(bookPreview)).toEqual({
      targetRef: "book-format-target:format-23",
      evidenceToken: "book-review-token",
      reviewed: true,
    });
  });

  it("applies only the reviewed Audiobook part target and evidence token", () => {
    expect(representationGapReconciliationApplyBody(audiobookPreview)).toEqual({
      targetRef: "audiobook-part:part-23",
      evidenceToken: "audiobook-review-token",
      reviewed: true,
    });
  });

  it("applies only the exact reviewed Comic issue and evidence token", () => {
    expect(representationGapReconciliationApplyBody(comicPreview)).toEqual({
      targetRef: "comic-issue:issue-23",
      evidenceToken: "comic-review-token",
      reviewed: true,
    });
  });

  it("renders domain and contradiction kind evidence without a raw path field", () => {
    expect(source).toContain("{item.kind}");
    expect(source).toContain("{item.domain}");
    expect(source).toContain("{item.targetRef}");
    expect(source).toContain("{item.fileAssetId");
    expect(source).toContain("item.repair?.actionable");
    expect(source).not.toContain("item.path");
  });
});
