import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  addPattern,
  conditionError,
  ConditionRow,
  CustomFormatEditor,
  patternsOf,
  ProfileImpactPreview,
  removePattern,
  withPattern,
} from "./PolicyExperience.js";
import type { ProfileSemanticValues } from "../lib/profile-semantic-diff.js";

function profileValues(overrides: Partial<ProfileSemanticValues> = {}): ProfileSemanticValues {
  return {
    name: "Standard",
    allowed: ["WEBDL-1080p", "Bluray-1080p"],
    qualityGroups: null,
    cutoff: "WEBDL-1080p",
    upgradesAllowed: true,
    minFormatScore: 0,
    cutoffFormatScore: null,
    formatScores: {},
    sizeLimits: {},
    ...overrides,
  };
}

function clientWithAdmin(): QueryClient {
  const client = new QueryClient();
  client.setQueryData(["session"], {
    user: { id: "admin-id", username: "admin", role: "admin" },
  });
  client.setQueryData(["operations-observe"], { observe: false });
  return client;
}

function renderEditor(client: QueryClient): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(CustomFormatEditor))
  );
}

function editButton(html: string): string {
  return html.match(/<button[^>]*>(?:<span[^>]*>lock<\/span>)?Edit formats<\/button>/)?.[0] ?? "";
}

function renderCondition(condition: { type: string; [key: string]: unknown }): string {
  return renderToStaticMarkup(
    createElement(ConditionRow, {
      condition,
      index: 0,
      total: 1,
      change: () => {},
      remove: () => {},
      move: () => {},
    })
  );
}

describe("Custom Format editor authoritative load gate", () => {
  it("keeps editing fail-closed until the current policy has loaded", () => {
    const html = renderEditor(clientWithAdmin());

    expect(html).toContain("Loading custom-format policy");
    expect(editButton(html)).toContain('disabled=""');
    expect(html).not.toContain("No custom formats configured");
  });

  it("enables editing only after an authoritative policy response", () => {
    const client = clientWithAdmin();
    client.setQueryData(["policy-formats"], {
      version: 4,
      provenance: null,
      formats: [],
    });

    const html = renderEditor(client);

    expect(html).toContain("Version 4");
    expect(html).toContain("No custom formats configured");
    expect(editButton(html)).not.toContain('disabled=""');
  });
});

describe("custom-format regex pattern rows", () => {
  it("keeps comma-bearing title and release-group regexes intact while editing rows", () => {
    const condition = {
      type: "title",
      patterns: [String.raw`\d{1,3}`, String.raw`(?:WEB-DL|WEBRip),\s*proper`],
      negate: true,
    };

    expect(patternsOf(condition)).toEqual([
      String.raw`\d{1,3}`,
      String.raw`(?:WEB-DL|WEBRip),\s*proper`,
    ]);
    expect(conditionError(condition)).toBeNull();
    expect(withPattern(condition, 0, String.raw`(?:\d{1,3}),\s*proper`)).toEqual({
      ...condition,
      patterns: [String.raw`(?:\d{1,3}),\s*proper`, String.raw`(?:WEB-DL|WEBRip),\s*proper`],
    });

    const releaseGroup = {
      type: "releaseGroup",
      patterns: [String.raw`(?:GRP,\d{1,3})`],
    };
    expect(conditionError(releaseGroup)).toBeNull();
  });

  it("renders existing comma-bearing patterns as separate inputs", () => {
    const html = renderCondition({
      type: "title",
      patterns: [String.raw`\d{1,3}`, String.raw`(?:WEB-DL|WEBRip),\s*proper`],
    });

    expect(html).toContain('aria-label="title pattern 1"');
    expect(html).toContain('value="\\d{1,3}"');
    expect(html).toContain('aria-label="title pattern 2"');
    expect(html).toContain('value="(?:WEB-DL|WEBRip),\\s*proper"');
    expect(html).not.toContain("comma-separated values");
  });

  it("adds and removes one regex per row and validates each complete regex", () => {
    const condition = { type: "title", patterns: [String.raw`\d{1,3}`] };
    const withSecondPattern = addPattern(condition);

    expect(addPattern({ type: "title", patterns: [] }).patterns).toEqual([""]);
    expect(withSecondPattern.patterns).toEqual([String.raw`\d{1,3}`, ""]);
    expect(removePattern(withSecondPattern, 0).patterns).toEqual([""]);
    expect(conditionError(withSecondPattern)).toBe("Complete or remove blank pattern rows");
    expect(conditionError({ type: "title", patterns: ["["] })).toBe("Invalid regular expression");
    expect(conditionError({ type: "title", patterns: [""] })).toBe(
      "Complete or remove blank pattern rows"
    );
  });
});

describe("Profile impact preview", () => {
  it("renders quality cutoff and custom-format score changes with format names", () => {
    const html = renderToStaticMarkup(
      createElement(ProfileImpactPreview, {
        current: profileValues({ formatScores: { "format-id": 25 } }),
        proposed: profileValues({
          cutoff: "Bluray-1080p",
          cutoffFormatScore: 100,
          formatScores: { "format-id": 75 },
        }),
        formats: [{ id: "format-id", name: "HDR" }],
      })
    );

    expect(html).toContain("Stop upgrading at: WEBDL-1080p → Bluray-1080p");
    expect(html).toContain("Upgrade CF score cutoff: None → 100");
    expect(html).toContain("Custom format scores: [HDR: 25 → 75]");
  });
});
