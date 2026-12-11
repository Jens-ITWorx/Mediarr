import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import {
  Button,
  EmptyState,
  FormField,
  PageHeader,
  SelectInput,
  StateChip,
  TextInput,
} from "../components/ui/index.js";
import { t } from "../i18n/messages.js";

type Protocol = "torrent" | "usenet";
interface CandidateInput {
  title: string;
  sizeGb: string;
  seeders: string;
  protocol: Protocol;
}
interface ProfileResponse {
  profiles: { id: string; name: string }[];
  qualities: { name: string; order: number }[];
}
interface FormatBreakdown {
  id: string;
  name: string;
  matched: boolean;
  scoreContribution: number;
  configuredScore: number;
  conditions: { condition: { type: string }; passed: boolean }[];
}
interface LabEvaluation {
  decision: "ACCEPT" | "REJECT";
  candidate: {
    title: string;
    quality: string;
    formatScore: number;
    accepted: boolean;
    rejections: string[];
    scoreTuple: number[];
    evidence?: { sizePolicy?: { minutes: number; rate: number } };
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
    };
  };
  customFormats: FormatBreakdown[];
}
interface LabResponse {
  profile: { id: string; name: string };
  target: { title: string; year?: number; currentQuality?: string };
  evaluations: LabEvaluation[];
}

function emptyCandidate(title = ""): CandidateInput {
  return { title, sizeGb: "", seeders: "", protocol: "torrent" };
}

function initialQuery() {
  const params = new URLSearchParams(window.location.search);
  return { title: params.get("title") ?? "", profile: params.get("profile") ?? "" };
}

function Facts({ evaluation }: { evaluation: LabEvaluation }) {
  const parsed = evaluation.candidate.parsed;
  const values = [
    [t("ux.label.source"), parsed.quality.source],
    [t("ux.label.resolution"), parsed.quality.resolution ? `${parsed.quality.resolution}p` : t("ux.label.unknownUpper")],
    [t("ux.label.video"), parsed.videoCodec ?? t("ux.label.unknownUpper")],
    ["HDR / DV", parsed.hdr.join(" + ") || t("ux.label.noneUpper")],
    [t("ux.label.audio"), parsed.audioCodecs.join(" + ") || t("ux.label.unknownUpper")],
    [t("ux.label.languages"), parsed.languages.join(", ") || t("ux.label.unknownUpper")],
    [t("ux.label.group"), parsed.releaseGroup ?? t("ux.label.unknownUpper")],
    [t("ux.label.edition"), parsed.editions.join(", ") || t("ux.label.noneUpper")],
  ];
  return (
    <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1 text-meta">
      {values.map(([label, value]) => (
        <div className="contents" key={label}>
          <dt className="text-ink-3">{label}</dt>
          <dd className="truncate text-ink-2">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function FormatEvidence({ formats }: { formats: FormatBreakdown[] }) {
  if (!formats.length)
    return <p className="text-meta text-ink-3">{t("releaseLabPage.noCustomFormatsConfigured")}</p>;
  return (
    <div className="space-y-2">
      {formats.map((format) => (
        <div key={format.id} className="rounded-panel border border-rule bg-raised px-3 py-2">
          <div className="flex items-center justify-between gap-3 text-meta">
            <span className={format.matched ? "font-medium text-ink" : "text-ink-3"}>
              {format.name}
            </span>
            <span className="">
              {format.matched
                ? `${format.scoreContribution >= 0 ? "+" : ""}${format.scoreContribution}`
                : t("releaseLabPage.noMatch")}
            </span>
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {format.conditions.map((condition, index) => (
              <span
                key={`${condition.condition.type}:${index}`}
                className={`rounded-control px-1.5 py-0.5 text-meta ${condition.passed ? "bg-success/10 text-success" : "bg-danger/10 text-danger"}`}
              >
                {condition.passed ? "✓" : "✕"} {condition.condition.type}
              </span>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function EvaluationCard({ evaluation, rank }: { evaluation: LabEvaluation; rank: number }) {
  const candidate = evaluation.candidate;
  return (
    <article className="rounded-panel border border-rule bg-raised p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-meta text-ink-3">{t("releaseLabPage.rank", { rank, scoreTuple: candidate.scoreTuple.join(" · ") })}</p>
          <h2 className="mt-1 break-all text-ui font-medium">{candidate.title}</h2>
          <p className="mt-1 text-meta text-ink-3">
            {(Boolean(candidate.formatScore >= 0) ? t("releaseLabPage.cf", { quality: candidate.quality, formatScore: candidate.formatScore }) : t("releaseLabPage.cf2", { quality: candidate.quality, formatScore: candidate.formatScore }))}
          </p>
        </div>
        <StateChip tone={evaluation.decision === "ACCEPT" ? "success" : "danger"}>
          {evaluation.decision}
        </StateChip>
      </div>
      {candidate.evidence?.sizePolicy && (
        <p className="mt-2 text-meta text-ink-2">{t("releaseLabPage.experimentRuntimeMinutesMibMin", { minutes: candidate.evidence.sizePolicy.minutes, rate: candidate.evidence.sizePolicy.rate.toFixed(2) })}</p>
      )}
      {candidate.rejections.length ? (
        <ul className="mt-3 border-l-2 border-danger pl-3 text-meta text-danger">
          {candidate.rejections.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-meta text-success">{t("releaseLabPage.allEvaluatedPolicyGatesPassed")}</p>
      )}
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <section>
          <h3 className="mb-2 text-label uppercase tracking-label text-ink-3">{t("releaseLabPage.parsedRelease")}</h3>
          <Facts evaluation={evaluation} />
        </section>
        <section>
          <h3 className="mb-2 text-label uppercase tracking-label text-ink-3">{t("releaseLabPage.customFormats")}</h3>
          <FormatEvidence formats={evaluation.customFormats} />
        </section>
      </div>
    </article>
  );
}

export function ReleaseLabPage() {
  const initial = useMemo(initialQuery, []);
  const [profileId, setProfileId] = useState(initial.profile);
  const [targetTitle, setTargetTitle] = useState(initial.title);
  const [targetYear, setTargetYear] = useState("");
  const [runtimeMinutes, setRuntimeMinutes] = useState("");
  const [currentQuality, setCurrentQuality] = useState("");
  const [currentFormatScore, setCurrentFormatScore] = useState("");
  const [candidates, setCandidates] = useState<CandidateInput[]>([emptyCandidate(initial.title)]);
  const profiles = useQuery({
    queryKey: ["policy-profiles"],
    queryFn: () => api<ProfileResponse>("/policy/profiles"),
  });
  const activeProfile = profileId || profiles.data?.profiles[0]?.id || "";
  const analyze = useMutation({
    mutationFn: () =>
      api<LabResponse>("/policy/release-lab", {
        method: "POST",
        body: JSON.stringify({
          ...(activeProfile ? { profileId: activeProfile } : {}),
          ...(targetTitle.trim() ? { targetTitle: targetTitle.trim() } : {}),
          ...(targetYear ? { targetYear: Number(targetYear) } : {}),
          ...(runtimeMinutes ? { runtimeMinutes: Number(runtimeMinutes) } : {}),
          ...(currentQuality ? { currentQuality } : {}),
          ...(currentFormatScore ? { currentFormatScore: Number(currentFormatScore) } : {}),
          candidates: candidates
            .filter((item) => item.title.trim())
            .map((item) => ({
              title: item.title.trim(),
              protocol: item.protocol,
              ...(item.sizeGb ? { sizeBytes: Math.round(Number(item.sizeGb) * 1024 ** 3) } : {}),
              ...(item.seeders ? { seeders: Number(item.seeders) } : {}),
            })),
        }),
      }),
  });
  const updateCandidate = (index: number, next: CandidateInput) =>
    setCandidates((current) =>
      current.map((item, itemIndex) => (itemIndex === index ? next : item))
    );
  const valid = candidates.some((candidate) => candidate.title.trim()) && activeProfile;

  return (
    <div className="mx-auto max-w-6xl px-5 pb-16 md:px-8">
      <PageHeader
        eyebrow={t("releaseLabPage.productionParserDecisionEngine")}
        title={t("releaseLabPage.releaseLab")}
        subtitle={t("releaseLabPage.compareReleaseTitlesAgainstThe")}
      />
      <section className="mt-6 rounded-panel border border-rule bg-raised p-4">
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
          <FormField label={t("releaseLabPage.profile")} htmlFor="lab-profile">
            <SelectInput
              id="lab-profile"
              value={activeProfile}
              onChange={(event) => setProfileId(event.target.value)}
            >
              {profiles.data?.profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name}
                </option>
              ))}
            </SelectInput>
          </FormField>
          <FormField label={t("releaseLabPage.targetTitle")} htmlFor="lab-target">
            <TextInput
              id="lab-target"
              value={targetTitle}
              onChange={(event) => setTargetTitle(event.target.value)}
              placeholder={t("releaseLabPage.derivedFromFirstRelease")}
            />
          </FormField>
          <FormField label={t("releaseLabPage.targetYear")} htmlFor="lab-year">
            <TextInput
              id="lab-year"
              type="number"
              min="1800"
              max="2200"
              value={targetYear}
              onChange={(event) => setTargetYear(event.target.value)}
              placeholder={t("releaseLabPage.optional")}
            />
          </FormField>
          <FormField label={t("releaseLabPage.movieRuntimeMinutesExperimentOnly")} htmlFor="lab-runtime">
            <TextInput
              id="lab-runtime"
              type="number"
              min="0.1"
              max="100000"
              step="0.1"
              value={runtimeMinutes}
              onChange={(event) => setRuntimeMinutes(event.target.value)}
              placeholder={t("releaseLabPage.unknownIfEmpty")}
            />
          </FormField>
          <FormField label={t("releaseLabPage.currentQuality")} htmlFor="lab-current">
            <SelectInput
              id="lab-current"
              value={currentQuality}
              onChange={(event) => setCurrentQuality(event.target.value)}
            >
              <option value="">{t("releaseLabPage.missingNone")}</option>
              {profiles.data?.qualities.map((quality) => (
                <option key={quality.name} value={quality.name}>
                  {quality.name}
                </option>
              ))}
            </SelectInput>
          </FormField>
          <FormField label={t("releaseLabPage.currentCfScore")} htmlFor="lab-score">
            <TextInput
              id="lab-score"
              type="number"
              value={currentFormatScore}
              onChange={(event) => setCurrentFormatScore(event.target.value)}
              placeholder={t("releaseLabPage.optional")}
            />
          </FormField>
        </div>
      </section>
      <section className="mt-6 space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-label uppercase tracking-label text-ink-3">{t("releaseLabPage.candidateTitles")}</h2>
          <span className="text-meta text-ink-3">{candidates.length} / 8</span>
        </div>
        {candidates.map((candidate, index) => (
          <div
            key={index}
            className="grid gap-2 rounded-panel border border-rule bg-raised p-3 md:grid-cols-[minmax(18rem,1fr)_8rem_7rem_7rem_auto] md:items-end"
          >
            <FormField label={t("releaseLabPage.release", { index: index + 1 })} htmlFor={`lab-title-${index}`}>
              <TextInput
                id={`lab-title-${index}`}
                value={candidate.title}
                onChange={(event) =>
                  updateCandidate(index, { ...candidate, title: event.target.value })
                }
                placeholder={t("releaseLabPage.movie20242160pWebDl")}
              />
            </FormField>
            <FormField label={t("releaseLabPage.protocol")} htmlFor={`lab-protocol-${index}`}>
              <SelectInput
                id={`lab-protocol-${index}`}
                value={candidate.protocol}
                onChange={(event) =>
                  updateCandidate(index, { ...candidate, protocol: event.target.value as Protocol })
                }
              >
                <option value="torrent">{t("releaseLabPage.torrent")}</option>
                <option value="usenet">{t("releaseLabPage.usenet")}</option>
              </SelectInput>
            </FormField>
            <FormField label={t("releaseLabPage.sizeGib")} htmlFor={`lab-size-${index}`}>
              <TextInput
                id={`lab-size-${index}`}
                type="number"
                min="0"
                step="0.1"
                value={candidate.sizeGb}
                onChange={(event) =>
                  updateCandidate(index, { ...candidate, sizeGb: event.target.value })
                }
              />
            </FormField>
            <FormField label={t("releaseLabPage.seeders")} htmlFor={`lab-seeders-${index}`}>
              <TextInput
                id={`lab-seeders-${index}`}
                type="number"
                min="0"
                value={candidate.seeders}
                onChange={(event) =>
                  updateCandidate(index, { ...candidate, seeders: event.target.value })
                }
              />
            </FormField>
            <Button
              variant="ghost"
              disabled={candidates.length === 1}
              onClick={() =>
                setCandidates((current) => current.filter((_, itemIndex) => itemIndex !== index))
              }
            >{t("releaseLabPage.remove")}</Button>
          </div>
        ))}
        <div className="flex flex-wrap gap-2 pt-2">
          <Button
            disabled={candidates.length >= 8}
            onClick={() => setCandidates((current) => [...current, emptyCandidate()])}
          >{t("releaseLabPage.addRelease")}</Button>
          <Button
            variant="primary"
            disabled={!valid || analyze.isPending}
            onClick={() => analyze.mutate()}
          >
            {analyze.isPending ? t("releaseLabPage.analyzing") : t("releaseLabPage.analyzeWithProductionPolicy")}
          </Button>
        </div>
      </section>
      {profiles.isError || analyze.isError ? (
        <p
          role="alert"
          className="mt-5 border-l-4 border-danger bg-danger/10 px-4 py-3 text-meta text-danger"
        >
          {(profiles.error ?? analyze.error)?.message ?? t("releaseLabPage.releaseLabFailed")}
        </p>
      ) : null}
      {analyze.data ? (
        <section className="mt-8 space-y-3">
          <div className="flex items-end justify-between">
            <h2 className="text-ui font-semibold">{t("releaseLabPage.results", { name: analyze.data.profile.name })}</h2>
            <span className="text-meta text-ink-3">{t("releaseLabPage.highestProductionRankFirst")}</span>
          </div>
          {analyze.data.evaluations.map((evaluation, index) => (
            <EvaluationCard
              key={evaluation.candidate.title}
              evaluation={evaluation}
              rank={index + 1}
            />
          ))}
        </section>
      ) : (
        <div className="mt-8">
          <EmptyState
            title={t("releaseLabPage.noAnalysisYet")}
            description={t("releaseLabPage.enterOneOrMoreRelease")}
          />
        </div>
      )}
    </div>
  );
}
