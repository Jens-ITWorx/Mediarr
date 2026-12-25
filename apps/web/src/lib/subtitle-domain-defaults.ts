import { z } from "zod";
import { t } from "../i18n/messages.js";

/** ST072 — `GET /subtitles/domain-defaults`. Parsed strictly: an unknown shape is an error, never "fine". */
const domain = z.enum(["movie", "series"]);
const configured = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unset") }),
  z.object({ state: z.literal("set"), profileId: z.string(), profileName: z.string() }),
  z.object({
    state: z.literal("invalid"),
    profileId: z.string().nullable(),
    reason: z.enum(["profile-missing", "malformed"]),
  }),
]);
const effective = z.discriminatedUnion("source", [
  z.object({ source: z.literal("domain"), profileId: z.string(), profileName: z.string() }),
  z.object({ source: z.literal("first"), profileId: z.string(), profileName: z.string() }),
  z.object({ source: z.literal("invalid"), profileId: z.string().nullable() }),
  z.object({ source: z.literal("none") }),
]);
export const subtitleDomainDefaultsSchema = z.object({
  fallback: z.object({ profileId: z.string(), profileName: z.string() }).nullable(),
  domains: z.array(z.object({ domain, configured, effective })),
});
export type SubtitleDomainDefaults = z.infer<typeof subtitleDomainDefaultsSchema>;
export type SubtitleDomainDefaultRow = SubtitleDomainDefaults["domains"][number];

export const subtitleDomainLabel = (value: SubtitleDomainDefaultRow["domain"]): string =>
  value === "movie" ? t("subtitleDefaults.domain.movie") : t("subtitleDefaults.domain.series");

const noun = (value: SubtitleDomainDefaultRow["domain"]): string =>
  value === "movie" ? t("subtitleDefaults.noun.movie") : t("subtitleDefaults.noun.series");

/** The effective result in words, plus a status word. Invalid is never presented as a fallback. */
export function describeSubtitleDomainDefault(row: SubtitleDomainDefaultRow): {
  tone: "success" | "neutral" | "warning";
  status: string;
  sentence: string;
} {
  const domainNoun = noun(row.domain);
  switch (row.effective.source) {
    case "domain":
      return {
        tone: "success",
        status: t("subtitleDefaults.state.set"),
        sentence: t("subtitleDefaults.effective.domain", { domain: domainNoun, name: row.effective.profileName }),
      };
    case "first":
      return {
        tone: "neutral",
        status: t("subtitleDefaults.state.fallback"),
        sentence: t("subtitleDefaults.effective.first", { domain: domainNoun, name: row.effective.profileName }),
      };
    case "invalid":
      return {
        tone: "warning",
        status: t("subtitleDefaults.state.invalid"),
        sentence: t("subtitleDefaults.effective.invalid", { domain: domainNoun }),
      };
    case "none":
      return {
        tone: "warning",
        status: t("subtitleDefaults.state.none"),
        sentence: t("subtitleDefaults.effective.none", { domain: domainNoun }),
      };
  }
}

/** The PUT body: `expectedProfileId` is the reviewed value; a malformed stored value cannot be named, so it is omitted. */
export function subtitleDefaultWrite(
  row: SubtitleDomainDefaultRow,
  draft: string
): { profileId: string | null; expectedProfileId?: string | null } {
  const profileId = draft === "" ? null : draft;
  if (row.configured.state === "set") return { profileId, expectedProfileId: row.configured.profileId };
  if (row.configured.state === "unset") return { profileId, expectedProfileId: null };
  return row.configured.profileId === null ? { profileId } : { profileId, expectedProfileId: row.configured.profileId };
}

/** Migration preview: readable labels for plan item kinds that are not self-explanatory. */
export function migrationPlanKindLabel(kind: string): string {
  if (kind === "subtitle-default") return t("migration.kind.subtitleDefault");
  if (kind === "subtitle-assignment") return t("migration.kind.subtitleAssignment");
  if (kind === "music-follow") return t("migration.kind.musicFollow");
  return kind;
}
