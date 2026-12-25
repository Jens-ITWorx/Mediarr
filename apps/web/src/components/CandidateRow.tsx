import type { ReactNode } from "react";
import { Tooltip } from "./ui/Tooltip.js";
import { UiIcon } from "./UiIcon.js";
import { Button, StateChip } from "./ui/index.js";
import { formatBytes, formatDateTime, formatNumber } from "../lib/format.js";
import type { ReleaseRestrictionEvidence, ReleaseRestrictionMode } from "@mediarr/contracts";
import { AUDIO_CODEC_NAMES, AudioRenditionTargetSchema } from "@mediarr/contracts";
import { t, type MessageKey } from "../i18n/messages.js";
import { relativeSize, releaseTokens, seederLevel } from "../lib/release-tokens.js";
import { scoreBarGeometry, type ScoreBarScale, type ScoreThreshold } from "../lib/score-threshold-bar.js";

export interface Candidate {
  groupKey: string;
  title: string;
  indexers: string[];
  sizeBytes: number | null;
  seeders: number | null;
  protocol?: "torrent" | "usenet" | "direct" | "unknown";
  parsed: {
    quality: { source: string; resolution: number | null };
    videoCodec: string | null;
    audioCodecs: string[];
    hdr: string[];
    languages: string[];
    releaseGroup: string | null;
    editions: string[];
    proper: boolean;
    repack: boolean;
    real: boolean;
    version: number | null;
  };
  quality: string;
  formatScore: number;
  matchedFormats: { id: string; name: string; score: number }[];
  rejections: string[];
  pending: boolean;
  accepted: boolean;
  scoreTuple: number[];
  provenance: {
    indexerId: string;
    indexerName: string;
    publishDate: string | null;
    seeders: number | null;
    leechers: number | null;
    categories: number[];
    flags: string[];
    protocol?: "torrent" | "usenet" | "unknown";
  }[];
  evidence?: Record<string, unknown>;
  restrictionEvidence?: ReleaseRestrictionEvidence[];
  restrictionPreferenceScore?: number;
}

const RESTRICTION_MODE_KEYS: Readonly<Record<ReleaseRestrictionMode, MessageKey>> = {
  reject: "restrictions.mode.reject",
  require: "restrictions.mode.require",
  prefer: "restrictions.mode.prefer",
};

function safeRestrictionReason(reason: string | undefined): string | null {
  const cleaned = reason?.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!cleaned || /^[\[{]/.test(cleaned)) return null;
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}…` : cleaned;
}

function restrictionScopeLabel(evidence: ReleaseRestrictionEvidence): string {
  const scope = evidence.scope;
  if (!scope) return t("restrictions.scope.unavailable");
  switch (scope.type) {
    case "global":
      return t("restrictions.scope.globalSummary");
    case "profile":
      return t("restrictions.scope.profileIdSummary", { id: scope.id });
    case "domain":
      return t("restrictions.scope.domainSummary", {
        domain: t(
          scope.id === "audiobook"
            ? "calendar.domain.audiobook"
            : (`restrictions.scope.${scope.id}` as MessageKey)
        ),
      });
    case "tag":
      return t("restrictions.scope.tagSummary", { id: scope.id });
    case "entity":
      return t("restrictions.scope.entitySummary", { id: scope.id });
    case "representation":
      return t("restrictions.scope.representationSummary", { id: scope.id });
  }
}

function newestPublishDate(candidate: Candidate): string | null {
  return candidate.provenance.reduce<string | null>((newest, source) => {
    if (!source.publishDate || Number.isNaN(Date.parse(source.publishDate))) return newest;
    return !newest || Date.parse(source.publishDate) > Date.parse(newest)
      ? source.publishDate
      : newest;
  }, null);
}

export function candidateAgeMs(candidate: Candidate): number {
  const newest = newestPublishDate(candidate);
  return newest ? Math.max(0, Date.now() - Date.parse(newest)) : Number.POSITIVE_INFINITY;
}

function formatAge(candidate: Candidate): string {
  const age = candidateAgeMs(candidate);
  if (!Number.isFinite(age)) return "—";
  const hours = Math.round(age / 3_600_000);
  if (hours < 1) return `${Math.max(1, Math.round(age / 60_000))}m`;
  if (hours < 48) return `${hours}h`;
  const days = Math.round(hours / 24);
  return days < 60 ? `${days}d` : `${Math.round(days / 30)}mo`;
}

function bestSwarm(candidate: Candidate): string {
  if (candidate.protocol !== "torrent") return "—";
  const best = [...candidate.provenance].sort((a, b) => (b.seeders ?? -1) - (a.seeders ?? -1))[0];
  const seeders = best?.seeders ?? candidate.seeders;
  return seeders == null ? "—" : `${seeders}S / ${best?.leechers ?? "?"}L`;
}

function bestSeeders(candidate: Candidate): number | null {
  if (candidate.protocol !== "torrent") return null;
  const best = [...candidate.provenance].sort((a, b) => (b.seeders ?? -1) - (a.seeders ?? -1))[0];
  return best?.seeders ?? candidate.seeders;
}

const SEEDER_ICON = { few: "signal_cellular_alt_1_bar", enough: "signal_cellular_alt_2_bar", many: "signal_cellular_alt" } as const;
const SEEDER_TONE = { few: "text-warning", enough: "text-ink-2", many: "text-success" } as const;

function metadata(candidate: Candidate): string[] {
  const parsed = candidate.parsed;
  const values = [
    parsed.videoCodec,
    parsed.hdr.length ? parsed.hdr.join("+") : null,
    parsed.audioCodecs.length ? parsed.audioCodecs.join("+") : null,
    parsed.languages.length ? parsed.languages.join("/") : null,
    parsed.releaseGroup ? `-${parsed.releaseGroup}` : null,
    `CF ${candidate.formatScore >= 0 ? "+" : ""}${candidate.formatScore}`,
  ];
  return values.filter((value): value is string => Boolean(value));
}

function safeEvidence(evidence: Record<string, unknown> | undefined): string | null {
  if (!evidence) return null;
  const sensitive = /(url|uri|link|magnet|guid|hash|torrent|nzb|download)/i;
  const scrub = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, item]) => [
          key,
          sensitive.test(key) ? "[withheld]" : scrub(item),
        ])
      );
    }
    return value;
  };
  return JSON.stringify(scrub(evidence), null, 2);
}

function audioClaim(candidate: Candidate) {
  const raw = candidate.evidence?.audioRendition;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const target = AudioRenditionTargetSchema.safeParse(value.target);
  if (
    value.stage !== "claim" ||
    typeof value.status !== "string" ||
    !["matches", "mismatch", "unknown"].includes(value.status) ||
    !target.success ||
    !Array.isArray(value.codecs) ||
    value.codecs.length > 64 ||
    !value.codecs.every((codec) => typeof codec === "string" && AUDIO_CODEC_NAMES.includes(codec))
  )
    return null;
  return { target: target.data, status: value.status as string, codecs: value.codecs as string[] };
}

export function CandidateRow({
  candidate,
  resourceRef,
  expanded,
  onToggle,
  onCopy,
  onAcquire,
  onAcquireAnyway,
  acquiring,
  acquireDisabled = false,
  audioReviewReady = false,
  recommended = false,
  largestSize,
  comparison,
  acquireDisabledLabel,
  scoreThreshold,
  scoreScale,
}: {
  /** VI002: the profile thresholds and the list-wide scale for the score bar */
  scoreThreshold?: ScoreThreshold | null;
  scoreScale?: ScoreBarScale | null;
  /** VI004: the largest release in the list, for the relative size bar */
  largestSize?: number | null;
  candidate: Candidate;
  resourceRef: string;
  expanded: boolean;
  onToggle: (groupKey: string) => void;
  onCopy: (title: string) => void;
  onAcquire: (candidate: Candidate) => void;
  /** "Grab anyway" for a refused release (Radarr/Sonarr manual override); absent = not offered. */
  onAcquireAnyway?: ((candidate: Candidate) => void) | undefined;
  acquiring: boolean;
  acquireDisabled?: boolean;
  acquireDisabledLabel?: string | undefined;
  comparison?: ReactNode;
  audioReviewReady?: boolean;
  /** VI003: the release the policy would pick */
  recommended?: boolean;
}) {
  const newest = newestPublishDate(candidate);
  const evidence = safeEvidence(candidate.evidence);
  const reviewOnly = resourceRef.startsWith("audiobook-edition:");
  const audio = reviewOnly ? audioClaim(candidate) : null;
  const tokens = reviewOnly ? [] : releaseTokens(candidate.parsed, candidate.formatScore);
  const hardRestrictionRejects = (candidate.restrictionEvidence ?? []).filter(
    (item) => item.status === "matched" && item.mode === "reject"
  );
  const scoreBar = reviewOnly ? null : scoreBarGeometry(candidate.formatScore, scoreThreshold, scoreScale ?? null);
  const detailsId = `candidate-${encodeURIComponent(candidate.groupKey).replaceAll("%", "-")}`;
  return (
    <article
      className={`border-b border-l-4 border-b-rule bg-raised last:border-b-0 hover:bg-interactive/30 ${recommended ? "border-l-accent bg-accent-muted/40" : candidate.accepted ? "border-l-transparent" : "border-l-rule"}`}
    >
      <div className="flex flex-col gap-3 px-4 py-3.5 lg:flex-row lg:items-start">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <StateChip
              tone={candidate.accepted ? "success" : candidate.pending ? "warning" : "danger"}
            >
              {candidate.accepted ? t("candidateRow.accepted") : candidate.pending ? t("candidateRow.delayWindow") : t("candidateRow.rejected")}
            </StateChip>
            {recommended && (
              <span className="inline-flex items-center gap-1 rounded-control bg-accent px-1.5 py-0.5 text-meta font-semibold text-on-accent">
                <UiIcon name="star" className="text-meta" />
                {t("mav.release.best")}
              </span>
            )}
            {/* VI001: what the release is, as tokens; the raw name stays below, small and copyable */}
            {tokens.length > 0 && (
              <ul className="flex flex-wrap items-center gap-1" aria-label={t("candidateRow.tokens")}>
                {tokens.map((token) => (
                  <li
                    key={`${token.kind}:${token.label}`}
                    className={`rounded-control border border-rule bg-raised/70 px-1.5 py-0.5 text-meta ${token.kind === "resolution" ? "font-semibold text-ink" : token.kind === "score" ? "text-ink-3" : "text-ink-2"}`}
                  >
                    {token.label}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <h3
            className={`mt-1.5 break-all select-all ${tokens.length > 0 ? "text-meta text-ink-3" : "text-ui font-medium"}`}
          >
            {candidate.title}
          </h3>
          {scoreBar && scoreThreshold && (
            <div className="mt-2 flex max-w-md items-center gap-2 text-meta text-ink-3">
              <div
                role="img"
                aria-label={t(scoreBar.meets ? "vi002.scoreBar.above" : "vi002.scoreBar.below", {
                  score: candidate.formatScore,
                  threshold: scoreThreshold.minFormatScore,
                })}
                className="relative h-2 flex-1 rounded-full bg-interactive"
              >
                <span
                  className={`absolute inset-y-0 left-0 rounded-full ${scoreBar.meets ? "bg-success/80" : "bg-danger/70"}`}
                  style={{ width: `${scoreBar.scorePercent}%` }}
                />
                <span
                  aria-hidden="true"
                  className="absolute -inset-y-1 w-0.5 bg-ink"
                  style={{ left: `calc(${scoreBar.thresholdPercent}% - 1px)` }}
                />
                {scoreBar.cutoffPercent !== null && (
                  <span
                    aria-hidden="true"
                    className="absolute -inset-y-1 w-0.5 bg-info"
                    style={{ left: `calc(${scoreBar.cutoffPercent}% - 1px)` }}
                  />
                )}
              </div>
              <span className="shrink-0 tabular-nums" aria-hidden="true">
                {t("vi002.scoreBar.legend", { score: candidate.formatScore, threshold: scoreThreshold.minFormatScore })}
                {scoreThreshold.cutoffFormatScore !== null
                  ? ` · ${t("vi002.scoreBar.cutoff", { cutoff: scoreThreshold.cutoffFormatScore })}`
                  : ""}
              </span>
            </div>
          )}
          <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-meta text-ink-2">
            <div>
              <dt className="inline text-ink-3">{t("candidateRow.source")}</dt>
              <dd className="inline">{candidate.indexers.join(", ") || "—"}</dd>
            </div>
            {/* FS076: the audio languages always have their own place, also when none were detected */}
            <div>
              <dt className="inline text-ink-3">{t(resourceRef.startsWith("book-") ? "bookReleaseGroups.language" : "candidateRow.audioLanguages")} </dt>
              {/* drawn from an attribute: the language chips above already carry the same words as text */}
              <dd
                className="inline before:content-[attr(data-languages)]"
                data-languages={
                  candidate.parsed.languages.length
                    ? candidate.parsed.languages.map((language) => language.toUpperCase()).join(", ")
                    : t("candidateRow.languagesNotDetected")
                }
              />
            </div>
            <div>
              <dt className="inline text-ink-3">{t("candidateRow.protocol")}</dt>
              {/* VI006: a small protocol glyph with the name in plain case, not shouted capitals */}
              <dd className="inline-flex items-center gap-0.5 align-bottom">
                {candidate.protocol === "torrent" || candidate.protocol === "usenet" || candidate.protocol === "direct" ? (
                  <>
                    <UiIcon name={candidate.protocol === "torrent" ? "hub" : candidate.protocol === "direct" ? "download" : "newspaper"} className="text-meta text-ink-3" />
                    {t(`candidateRow.protocolName.${candidate.protocol}`)}
                  </>
                ) : (
                  t("candidateRow.unknown")
                )}
              </dd>
            </div>
            {reviewOnly ? (
              <>
                <div>
                  <dt className="inline text-ink-3">{t("candidateRow.audioClaim")}</dt>
                  <dd className="inline">
                    {audio?.status === "matches"
                      ? t("candidateRow.matchesTarget")
                      : audio?.status === "mismatch"
                        ? t("candidateRow.mismatch")
                        : t("candidateRow.unknown2")}
                  </dd>
                </div>
                <div>
                  <dt className="inline text-ink-3">{t("candidateRow.codecs")}</dt>
                  <dd className="inline">
                    {audio?.codecs.map((codec) => codec.toUpperCase()).join(" + ") || t("candidateRow.unknown2")}
                  </dd>
                </div>
                <div>
                  <dt className="inline text-ink-3">{t("candidateRow.target")}</dt>
                  <dd className="inline">
                    {audio
                      ? `${audio.target.tier} / ${audio.target.codec?.toUpperCase() ?? "Any codec"}`
                      : t("candidateRow.unknown2")}
                  </dd>
                </div>
              </>
            ) : (
              <>
                <div>
                  <dt className="inline text-ink-3">{t("candidateRow.quality")}</dt>
                  <dd className="inline">{candidate.quality}</dd>
                </div>
              </>
            )}
            <div>
              <dt className="inline text-ink-3">{t("candidateRow.size")}</dt>
              <dd className="inline-flex items-center gap-1.5">
                {candidate.sizeBytes == null ? "—" : formatBytes(candidate.sizeBytes)}
                {relativeSize(candidate.sizeBytes, largestSize) !== null && (
                  <span aria-hidden="true" className="inline-block h-1 w-12 overflow-hidden rounded-full bg-interactive">
                    <span
                      className="block h-full rounded-full bg-ink-3/70"
                      style={{ width: `${Math.round(relativeSize(candidate.sizeBytes, largestSize)! * 100)}%` }}
                    />
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt className="inline text-ink-3">{t("candidateRow.swarm")}</dt>
              <dd className="inline-flex items-center gap-1">
                {seederLevel(bestSeeders(candidate)) && (
                  <>
                    <UiIcon
                      name={SEEDER_ICON[seederLevel(bestSeeders(candidate))!]}
                      className={`text-meta ${SEEDER_TONE[seederLevel(bestSeeders(candidate))!]}`}
                    />
                    <span className="sr-only">{t(`candidateRow.seeders.${seederLevel(bestSeeders(candidate))!}`)}</span>
                  </>
                )}
                {bestSwarm(candidate)}
              </dd>
            </div>
            <div>
              <dt className="inline text-ink-3">{t("candidateRow.cfScore")} </dt>
              <dd className="inline">{Number.isFinite(candidate.formatScore) ? formatNumber(candidate.formatScore) : t("candidateRow.unknown")}</dd>
            </div>
            <div>
              <dt className="inline text-ink-3">{t("candidateRow.age")}</dt>
              <Tooltip content={newest ? formatDateTime(newest) : undefined}><dd className="inline" tabIndex={newest ? 0 : undefined}>
                {formatAge(candidate)}
              </dd></Tooltip>
            </div>
          </dl>
          {tokens.length === 0 && (
            <p className="mt-1.5 truncate text-meta text-ink-3">
              {metadata(candidate).join(" · ")}
            </p>
          )}
          {!candidate.accepted && candidate.rejections[0] ? (
            <p className="mt-1 text-meta text-danger">{candidate.rejections[0]}</p>
          ) : null}
          {hardRestrictionRejects.length ? (
            <p className="mt-1 break-words [overflow-wrap:anywhere] text-meta font-medium text-danger">
              {t("restrictions.inspector.hardReject", {
                rules: hardRestrictionRejects
                  .map((item) => item.ruleName)
                  .slice(0, 3)
                  .join(", "),
              })}
            </p>
          ) : null}
          {comparison}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button
            variant="ghost"
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => onToggle(candidate.groupKey)}
          >{t("candidateRow.details")}</Button>
          <Button variant="ghost" onClick={() => onCopy(candidate.title)}>{t("candidateRow.copyTitle")}</Button>
          <a
            href={`/release-lab?title=${encodeURIComponent(candidate.title)}`}
            className="inline-flex items-center rounded-control border border-rule-strong px-3 py-1.5 text-meta font-medium text-ink hover:bg-interactive"
          >{t("candidateRow.openInReleaseLab")}</a>
          <Button
            variant="primary"
            disabled={
              !candidate.accepted ||
              candidate.pending ||
              acquiring ||
              acquireDisabled ||
              (reviewOnly && !audioReviewReady)
            }
            aria-busy={acquiring}
            onClick={() => onAcquire(candidate)}
          >
            {reviewOnly && !audioReviewReady
              ? t("candidateRow.reviewOnly")
              : acquiring
                ? t("candidateRow.acquiring")
                : acquireDisabled
                  ? acquireDisabledLabel ?? t("candidateRow.observeActive")
                  : t("candidateRow.acquire")}
          </Button>
          {onAcquireAnyway && (!candidate.accepted || candidate.pending) && !acquiring && !acquireDisabled ? (
            <Button variant="secondary" onClick={() => onAcquireAnyway(candidate)}>{t("candidateRow.acquireAnyway")}</Button>
          ) : null}
        </div>
      </div>

      {expanded ? (
        <div
          id={detailsId}
          className="grid gap-6 border-t border-rule bg-interactive px-4 py-4 lg:grid-cols-2"
        >
          <section>
            <h4 className="text-label uppercase tracking-label text-ink-3">{t("candidateRow.decisionInspector")}</h4>
            <p className="mt-2 text-meta text-ink-2">{t("candidateRow.policyRankFormatScore", { scoreTuple: candidate.scoreTuple.join(" · "), formatScore: candidate.formatScore })}
            </p>
            <p className="mt-1 break-all text-meta text-ink-3">{t("candidateRow.target2", { resourceRef })}</p>
            {candidate.rejections.length ? (
              <ul className="mt-3 space-y-1 border-l-2 border-danger pl-3">
                {candidate.rejections.map((reason) => (
                  <li key={reason} className="text-meta text-danger">
                    {reason}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-meta text-success">{t("candidateRow.allActivePolicyGatesPassed")}</p>
            )}
            <div className="mt-4">
              <h5 className="text-label uppercase tracking-label text-ink-3">{t("candidateRow.matchedCustomFormats")}</h5>
              {candidate.matchedFormats.length ? (
                candidate.matchedFormats.map((format) => (
                  <p key={format.id} className="mt-1 flex justify-between text-meta">
                    <span>{format.name}</span>
                    <span>
                      {format.score >= 0 ? "+" : ""}
                      {format.score}
                    </span>
                  </p>
                ))
              ) : (
                <p className="mt-1 text-meta text-ink-3">{t("candidateRow.none")}</p>
              )}
            </div>
            {(candidate.restrictionEvidence?.length ?? 0) > 0 ||
            candidate.restrictionPreferenceScore !== undefined ? (
              <section
                className="mt-4 border-t border-rule pt-3"
                aria-label={t("restrictions.inspector.title")}
              >
                <h5 className="text-label uppercase tracking-label text-ink-3">
                  {t("restrictions.inspector.title")}
                </h5>
                {candidate.restrictionPreferenceScore !== undefined ? (
                  <p className="mt-2 text-meta text-ink-2">
                    {t("restrictions.inspector.preferenceScore", {
                      score: candidate.restrictionPreferenceScore,
                    })}
                  </p>
                ) : null}
                {candidate.restrictionEvidence?.length ? (
                  <ul className="mt-2 grid min-w-0 gap-2">
                    {candidate.restrictionEvidence.map((item) => {
                      const matchedIndices = item.alternatives
                        .filter((alternative) => alternative.matched)
                        .map((alternative) => alternative.index + 1);
                      const reason =
                        item.status === "invalid"
                          ? t("restrictions.inspector.invalidReason")
                          : (safeRestrictionReason(item.reason) ??
                            t("restrictions.inspector.noReason"));
                      const tone =
                        item.status === "invalid"
                          ? "danger"
                          : item.status === "missing"
                            ? "neutral"
                            : item.mode === "reject"
                              ? "danger"
                              : "success";
                      const stateLabel = t(
                        item.status === "invalid"
                          ? "restrictions.inspector.invalid"
                          : item.status === "missing"
                            ? "restrictions.inspector.missing"
                            : "restrictions.inspector.matched"
                      );
                      const evidenceModeLabel = item.mode
                        ? t(RESTRICTION_MODE_KEYS[item.mode])
                        : t("restrictions.inspector.modeUnknown");
                      return (
                        <li
                          key={`${item.ruleId}:${item.configurationDigest}`}
                          className="min-w-0 border-t border-rule py-4"
                        >
                          <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                            <p className="min-w-0 break-words [overflow-wrap:anywhere] text-meta font-medium">
                              {item.ruleName}
                            </p>
                            <StateChip tone={tone}>{stateLabel}</StateChip>
                          </div>
                          <p className="mt-1 break-words text-meta text-ink-3">
                            {evidenceModeLabel}
                            {" · "}
                            {t("restrictions.inspector.scope", {
                              scope: restrictionScopeLabel(item),
                            })}
                            {" · "}
                            {item.version === null
                              ? t("restrictions.inspector.versionUnknown")
                              : t("restrictions.inspector.version", { version: item.version })}
                          </p>
                          {item.status !== "invalid" && matchedIndices.length ? (
                            <p className="mt-1 break-words text-meta text-ink-2">
                              {t("restrictions.inspector.matchedAlternatives", {
                                indices: matchedIndices.join(", "),
                              })}
                            </p>
                          ) : null}
                          <p
                            className={`mt-1 break-words text-meta ${item.status === "invalid" ? "text-danger" : "text-ink-2"}`}
                          >
                            {reason}
                          </p>
                          {item.mode === "prefer" && item.preferenceScore > 0 ? (
                            <p className="mt-1 text-meta text-ink-3">
                              {t("restrictions.inspector.preferenceScore", {
                                score: item.preferenceScore,
                              })}
                            </p>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </section>
            ) : null}
          </section>
          <section>
            <h4 className="text-label uppercase tracking-label text-ink-3">{t("candidateRow.provenance", { length: candidate.provenance.length })}</h4>
            <ul className="mt-2 space-y-2">
              {candidate.provenance.map((source) => (
                <li
                  key={`${source.indexerId}:${source.publishDate ?? "unknown"}`}
                  className="border-t border-rule py-4"
                >
                  <p className="text-meta font-medium">{source.indexerName}</p>
                  <p className="mt-1 text-meta text-ink-3">
                    {t("candidateRow.sLCategories", { value: source.publishDate ? formatDateTime(source.publishDate) : t("residual.unknown_age_abc662"), seeders: source.seeders ?? "?", leechers: source.leechers ?? "?", categories: source.categories.join(", ") || "—" })}
                  </p>
                  {source.flags.length ? (
                    <p className="mt-1 text-label uppercase text-warning">
                      {source.flags.join(" · ")}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
            {evidence ? (
              <pre className="mt-3 max-h-56 overflow-auto rounded-panel border border-rule bg-canvas p-3 text-meta text-ink-2">
                {evidence}
              </pre>
            ) : null}
          </section>
        </div>
      ) : null}
    </article>
  );
}
