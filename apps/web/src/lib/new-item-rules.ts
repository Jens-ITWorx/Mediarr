import { t, type MessageKey } from "../i18n/messages.js";

/**
 * FE009 — if-then rules for new items, and FE069's stalled-download setting. Pure helpers: the
 * draft the form edits, its conversion to the server's rule definition, readable descriptions and
 * strict readers for every server answer.
 */

export type RuleDomain = "movie" | "series" | "any";
export type RuleMatch = "all" | "any";
export type ConditionKind = "genre" | "yearFrom" | "yearTo" | "title";

export type RuleCondition =
  | { field: "genre"; op: "is"; value: string }
  | { field: "year"; op: "gte" | "lte"; value: number }
  | { field: "title"; op: "contains"; value: string };

export interface RuleDefinition {
  domain: RuleDomain;
  match: RuleMatch;
  conditions: RuleCondition[];
  action: { type: "add-tag"; tagId: number };
}

export interface DraftCondition {
  kind: ConditionKind;
  value: string;
}

export interface RuleDraft {
  name: string;
  enabled: boolean;
  domain: RuleDomain;
  match: RuleMatch;
  conditions: DraftCondition[];
  tagId: number | null;
}

export const MAX_CONDITIONS = 8;
export const CONDITION_KINDS: readonly ConditionKind[] = ["genre", "yearFrom", "yearTo", "title"];

export function emptyDraft(): RuleDraft {
  return { name: "", enabled: true, domain: "any", match: "all", conditions: [{ kind: "genre", value: "" }], tagId: null };
}

export type DraftResult = { ok: true; definition: RuleDefinition } | { ok: false; error: MessageKey };

/** Turns the form into a definition the server accepts, or names the first problem. */
export function draftToDefinition(draft: RuleDraft): DraftResult {
  if (draft.conditions.length === 0) return { ok: false, error: "newItemRules.error.noConditions" };
  if (draft.conditions.length > MAX_CONDITIONS) return { ok: false, error: "newItemRules.error.tooMany" };
  const conditions: RuleCondition[] = [];
  for (const c of draft.conditions) {
    const value = c.value.trim();
    if (!value) return { ok: false, error: "newItemRules.error.emptyValue" };
    if (c.kind === "yearFrom" || c.kind === "yearTo") {
      const year = Number(value);
      if (!/^\d{4}$/.test(value) || year < 1870 || year > 2200) return { ok: false, error: "newItemRules.error.year" };
      conditions.push({ field: "year", op: c.kind === "yearFrom" ? "gte" : "lte", value: year });
    } else if (c.kind === "genre") {
      if (value.length > 120) return { ok: false, error: "newItemRules.error.tooLong" };
      conditions.push({ field: "genre", op: "is", value });
    } else {
      if (value.length > 200) return { ok: false, error: "newItemRules.error.tooLong" };
      conditions.push({ field: "title", op: "contains", value });
    }
  }
  if (draft.tagId === null) return { ok: false, error: "newItemRules.error.noTag" };
  return { ok: true, definition: { domain: draft.domain, match: draft.match, conditions, action: { type: "add-tag", tagId: draft.tagId } } };
}

export function definitionToDraft(name: string, enabled: boolean, definition: RuleDefinition): RuleDraft {
  return {
    name,
    enabled,
    domain: definition.domain,
    match: definition.match,
    tagId: definition.action.tagId,
    conditions: definition.conditions.map((c): DraftCondition =>
      c.field === "year"
        ? { kind: c.op === "gte" ? "yearFrom" : "yearTo", value: String(c.value) }
        : { kind: c.field, value: c.value }
    ),
  };
}

function conditionText(c: RuleCondition): string {
  if (c.field === "genre") return t("newItemRules.describe.genre", { value: c.value });
  if (c.field === "title") return t("newItemRules.describe.title", { value: c.value });
  return t(c.op === "gte" ? "newItemRules.describe.yearFrom" : "newItemRules.describe.yearTo", { value: c.value });
}

/** "If a new movie has genre Animation and … then add tag Kids." */
export function describeRule(definition: RuleDefinition, tagLabel: string | null): string {
  const joiner = definition.match === "all" ? t("newItemRules.describe.and") : t("newItemRules.describe.or");
  return t("newItemRules.describe.rule", {
    domain: t(`newItemRules.domain.${definition.domain}` as MessageKey),
    conditions: definition.conditions.map(conditionText).join(` ${joiner} `),
    tag: tagLabel ?? t("newItemRules.describe.unknownTag"),
  });
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";

function readCondition(raw: unknown): RuleCondition {
  if (!isObject(raw)) throw new Error(t("newItemRules.invalidAnswer"));
  if (raw.field === "genre" && raw.op === "is" && isString(raw.value)) return { field: "genre", op: "is", value: raw.value };
  if (raw.field === "title" && raw.op === "contains" && isString(raw.value)) return { field: "title", op: "contains", value: raw.value };
  if (raw.field === "year" && (raw.op === "gte" || raw.op === "lte") && Number.isInteger(raw.value))
    return { field: "year", op: raw.op, value: raw.value as number };
  throw new Error(t("newItemRules.invalidAnswer"));
}

export function readDefinition(raw: unknown): RuleDefinition {
  if (!isObject(raw) || !["movie", "series", "any"].includes(raw.domain as string) || !["all", "any"].includes(raw.match as string) ||
      !Array.isArray(raw.conditions) || !isObject(raw.action) || raw.action.type !== "add-tag" || !Number.isInteger(raw.action.tagId))
    throw new Error(t("newItemRules.invalidAnswer"));
  return {
    domain: raw.domain as RuleDomain,
    match: raw.match as RuleMatch,
    conditions: raw.conditions.map(readCondition),
    action: { type: "add-tag", tagId: raw.action.tagId as number },
  };
}

export interface RuleRow {
  id: string;
  name: string;
  enabled: boolean;
  definition: RuleDefinition;
}
export interface RuleApplication {
  ruleId: string;
  resourceRef: string;
  outcome: "applied" | "already_set" | "failed";
  detail: string | null;
  evaluatedAt: string;
}

export function readRuleList(raw: unknown): { rules: RuleRow[]; applications: RuleApplication[] } {
  if (!isObject(raw) || !Array.isArray(raw.rules) || !Array.isArray(raw.applications)) throw new Error(t("newItemRules.invalidAnswer"));
  const rules = raw.rules.map((r): RuleRow => {
    if (!isObject(r) || !isString(r.id) || !isString(r.name) || typeof r.enabled !== "boolean") throw new Error(t("newItemRules.invalidAnswer"));
    return { id: r.id, name: r.name, enabled: r.enabled, definition: readDefinition(r.definition) };
  });
  const applications = raw.applications.map((a): RuleApplication => {
    if (!isObject(a) || !isString(a.ruleId) || !isString(a.resourceRef) || !isString(a.evaluatedAt) ||
        !["applied", "already_set", "failed"].includes(a.outcome as string))
      throw new Error(t("newItemRules.invalidAnswer"));
    return { ruleId: a.ruleId, resourceRef: a.resourceRef, outcome: a.outcome as RuleApplication["outcome"],
      detail: isString(a.detail) ? a.detail : null, evaluatedAt: a.evaluatedAt };
  });
  return { rules, applications };
}

export interface RulePreview {
  days: number;
  evaluated: number;
  withoutGenres: number;
  matched: number;
  matches: { resourceRef: string; domain: "movie" | "series"; title: string; year: number | null }[];
}

export function readRulePreview(raw: unknown): RulePreview {
  if (!isObject(raw) || ![raw.days, raw.evaluated, raw.withoutGenres, raw.matched].every(Number.isInteger) || !Array.isArray(raw.matches))
    throw new Error(t("newItemRules.invalidAnswer"));
  return {
    days: raw.days as number,
    evaluated: raw.evaluated as number,
    withoutGenres: raw.withoutGenres as number,
    matched: raw.matched as number,
    matches: raw.matches.map((m) => {
      if (!isObject(m) || !isString(m.resourceRef) || !isString(m.title) || (m.domain !== "movie" && m.domain !== "series"))
        throw new Error(t("newItemRules.invalidAnswer"));
      return { resourceRef: m.resourceRef, domain: m.domain, title: m.title, year: Number.isInteger(m.year) ? (m.year as number) : null };
    }),
  };
}

export interface RedownloadDonor {
  app: string;
  location: string;
  enabled: boolean;
}

export interface AutomationSettings {
  stalledAutoReplace: boolean;
  stallRule: { windowMinutes: number; strikes: number };
  /** absent on an older server */
  redownloadFailed?: { movie: boolean; series: boolean; donors: RedownloadDonor[] };
}

function readRedownload(raw: unknown): AutomationSettings["redownloadFailed"] {
  if (!isObject(raw) || typeof raw.movie !== "boolean" || typeof raw.series !== "boolean") return undefined;
  const donors = Array.isArray(raw.donors)
    ? raw.donors.slice(0, 20).flatMap((donor): RedownloadDonor[] =>
        isObject(donor) && typeof donor.app === "string" && typeof donor.location === "string" && typeof donor.enabled === "boolean"
          ? [{ app: donor.app, location: donor.location, enabled: donor.enabled }]
          : [])
    : [];
  return { movie: raw.movie, series: raw.series, donors };
}

export function readAutomationSettings(raw: unknown): AutomationSettings {
  if (!isObject(raw) || typeof raw.stalledAutoReplace !== "boolean" || !isObject(raw.stallRule) ||
      !Number.isInteger(raw.stallRule.windowMinutes) || !Number.isInteger(raw.stallRule.strikes))
    throw new Error(t("newItemRules.invalidAnswer"));
  const redownloadFailed = readRedownload(raw.redownloadFailed);
  return {
    stalledAutoReplace: raw.stalledAutoReplace,
    stallRule: { windowMinutes: raw.stallRule.windowMinutes as number, strikes: raw.stallRule.strikes as number },
    ...(redownloadFailed ? { redownloadFailed } : {}),
  };
}

/** How long a download must make no progress before it counts as stalled, in minutes. */
export function stallMinutes(settings: AutomationSettings): number {
  return settings.stallRule.windowMinutes * settings.stallRule.strikes;
}
