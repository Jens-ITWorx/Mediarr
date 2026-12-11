import { describe, expect, it } from "vitest";
import {
  definitionToDraft,
  describeRule,
  draftToDefinition,
  emptyDraft,
  readAutomationSettings,
  readRuleList,
  readRulePreview,
  stallMinutes,
} from "./new-item-rules.js";

describe("FE009 new-item rule drafts", () => {
  it("starts as an incomplete draft that names its first problem", () => {
    const result = draftToDefinition(emptyDraft());
    expect(result).toEqual({ ok: false, error: "newItemRules.error.emptyValue" });
  });

  it("converts a complete draft and back", () => {
    const draft = {
      name: "Kids",
      enabled: true,
      domain: "movie" as const,
      match: "all" as const,
      conditions: [
        { kind: "genre" as const, value: " Animation " },
        { kind: "yearFrom" as const, value: "2010" },
        { kind: "title" as const, value: "Pixar" },
      ],
      tagId: 3,
    };
    const result = draftToDefinition(draft);
    expect(result).toEqual({
      ok: true,
      definition: {
        domain: "movie",
        match: "all",
        conditions: [
          { field: "genre", op: "is", value: "Animation" },
          { field: "year", op: "gte", value: 2010 },
          { field: "title", op: "contains", value: "Pixar" },
        ],
        action: { type: "add-tag", tagId: 3 },
      },
    });
    if (!result.ok) throw new Error("expected ok");
    expect(definitionToDraft("Kids", true, result.definition).conditions[1]).toEqual({ kind: "yearFrom", value: "2010" });
  });

  it("rejects bad years, missing tags and empty condition lists", () => {
    const base = { ...emptyDraft(), conditions: [{ kind: "yearTo" as const, value: "99" }], tagId: 1 };
    expect(draftToDefinition(base)).toEqual({ ok: false, error: "newItemRules.error.year" });
    expect(draftToDefinition({ ...base, conditions: [{ kind: "genre", value: "Drama" }], tagId: null })).toEqual({ ok: false, error: "newItemRules.error.noTag" });
    expect(draftToDefinition({ ...base, conditions: [] })).toEqual({ ok: false, error: "newItemRules.error.noConditions" });
  });

  it("describes a rule in words, with an honest missing tag", () => {
    const text = describeRule(
      { domain: "series", match: "any", conditions: [{ field: "genre", op: "is", value: "Documentary" }, { field: "year", op: "lte", value: 1999 }], action: { type: "add-tag", tagId: 9 } },
      null
    );
    expect(text).toContain("Documentary");
    expect(text).toContain("1999");
  });
});

describe("FE009/FE069 answer readers", () => {
  it("reads rules and applications and refuses unknown shapes", () => {
    const answer = {
      rules: [{ id: "r", name: "Kids", enabled: true, createdAt: "x", updatedAt: "x",
        definition: { domain: "any", match: "all", conditions: [{ field: "title", op: "contains", value: "a" }], action: { type: "add-tag", tagId: 1 } } }],
      applications: [{ ruleId: "r", resourceRef: "movie:1", outcome: "applied", detail: "Kids", evaluatedAt: "2026-11-01T00:00:00.000Z" }],
    };
    expect(readRuleList(answer).rules[0]?.definition.conditions[0]).toEqual({ field: "title", op: "contains", value: "a" });
    expect(() => readRuleList({ ...answer, applications: [{ ...answer.applications[0], outcome: "maybe" }] })).toThrow();
    expect(() => readRuleList({ rules: [{ ...answer.rules[0], definition: { ...answer.rules[0]!.definition, action: { type: "delete" } } }], applications: [] })).toThrow();
  });

  it("reads a preview", () => {
    const preview = readRulePreview({ days: 30, evaluated: 4, withoutGenres: 1, matched: 1, matches: [{ resourceRef: "movie:1", domain: "movie", title: "Up", year: 2009 }] });
    expect(preview.matches[0]?.year).toBe(2009);
    expect(() => readRulePreview({ days: 30 })).toThrow();
  });

  it("reads the stalled-download setting and its stall time", () => {
    const settings = readAutomationSettings({ stalledAutoReplace: false, stallRule: { windowMinutes: 10, strikes: 3 } });
    expect(settings.stalledAutoReplace).toBe(false);
    expect(stallMinutes(settings)).toBe(30);
    expect(() => readAutomationSettings({ stalledAutoReplace: "yes" })).toThrow();
    expect(settings.redownloadFailed).toBeUndefined();
    const withRedownload = readAutomationSettings({
      stalledAutoReplace: false,
      stallRule: { windowMinutes: 10, strikes: 3 },
      redownloadFailed: { movie: false, series: true, donors: [{ app: "sonarr", location: "x", enabled: true }, { app: 1 }] },
    });
    expect(withRedownload.redownloadFailed).toEqual({
      movie: false, series: true, donors: [{ app: "sonarr", location: "x", enabled: true }],
    });
  });
});
