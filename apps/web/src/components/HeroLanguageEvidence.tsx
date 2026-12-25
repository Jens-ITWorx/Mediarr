import { HeroProfileIntent, useHeroProfileCatalogs } from "./HeroProfileIntent.js";
import { SubtitleProfileChoice } from "./SubtitleProfileChoice.js";
import { plainQualityLine, plainSubtitleLine } from "../lib/add-profile-plain.js";
import { type ReactNode } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { HERO_LANGUAGE_MAX_PAGES, heroLanguageLabel, heroLanguageNextCursor, heroLanguageWindow, readHeroLanguageEvidence } from "../lib/hero-language-evidence.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState } from "./ui/index.js";

interface Props { kind: "movie" | "series"; id: string; assignment: string | null | undefined; settingsAction: ReactNode }
export function HeroLanguageEvidence(props: Props) {
  const session = useSession(), scope = mixedReadScope(session.data), role = session.data?.user.role;
  if (!scope || !role) return session.isError ? <QueryErrorState error={session.error} onRetry={() => void session.refetch()} code="HERO-LANGUAGE-SESSION" /> : <p role="status">{t("heroLanguage.loading")}</p>;
  return <ScopedHeroLanguageEvidence key={JSON.stringify([props.kind, props.id, ...scope, role])} {...props} scope={scope} role={role} sessionReady={session.isSuccess} sessionError={session.isError ? session.error : null} retrySession={() => void session.refetch()} />;
}
function ScopedHeroLanguageEvidence({ kind, id, assignment, settingsAction, scope, role, sessionReady, sessionError, retrySession }: Props & {
  scope: readonly [string, boolean]; role: string; sessionReady: boolean; sessionError: Error | null; retrySession: () => void;
}) {
  const qc = useQueryClient(), key = ["hero-language-evidence", kind, id, assignment, ...scope, role];
  const catalogs = useHeroProfileCatalogs(kind, assignment, scope, role, sessionReady);
  const current = () => sessionReady && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const query = useInfiniteQuery({ queryKey: key, enabled: sessionReady, initialPageParam: null as string | null, maxPages: HERO_LANGUAGE_MAX_PAGES,
    queryFn: async ({ signal, pageParam }) => {
      if (!current()) throw new Error(t("heroLanguage.invalidEvidence"));
      const params = new URLSearchParams({ limit: "200" }); if (pageParam !== null) params.set("cursor", pageParam);
      const page = readHeroLanguageEvidence(await api<unknown>(`/library/${kind}/${encodeURIComponent(id)}/language-evidence?${params}`, { signal }), kind, id, pageParam);
      if (!current()) throw new Error(t("heroLanguage.invalidEvidence"));
      return page;
    }, getNextPageParam: heroLanguageNextCursor, retry: false, staleTime: Infinity, refetchOnMount: "always", refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const scan = heroLanguageWindow(query.data?.pages ?? []), visible = sessionReady && query.isSuccess && !query.isRefetching;
  const restart = () => { if (current()) { void qc.resetQueries({ queryKey: key, exact: true }); void catalogs.refetch(); } };
  const profile = (value: { id: string; name: string | null } | null) => value ? value.name ?? t("heroLanguage.unknownProfile", { id: value.id }) : t("heroLanguage.noProfile");
  return <section aria-label={t("heroLanguage.title")} className="basis-full min-w-0 space-y-2 border-t border-rule pt-3 text-meta text-ink-2">
    <div className="flex flex-wrap items-center gap-2"><h2 className="font-medium">{t("heroLanguage.title")}</h2><Button variant="ghost" disabled={!sessionReady || query.isFetching} onClick={restart}>{t("heroLanguage.refresh")}</Button></div>
    <HeroProfileIntent kind={kind} assignment={assignment} catalogs={sessionReady && !catalogs.isFetching && !catalogs.isError ? catalogs.data : undefined} pending={!sessionReady || catalogs.isFetching} error={catalogs.isError ? catalogs.error : null} retry={() => void catalogs.refetch()} />
    <h3 className="font-medium">{t("videoClarity.currentBindings")}</h3>
    <p className="text-ink-3">{t("heroLanguage.recorded")}</p>
    {sessionError ? <QueryErrorState error={sessionError} onRetry={retrySession} code="HERO-LANGUAGE-SESSION" /> : query.isError ? <QueryErrorState error={query.error} onRetry={restart} code="HERO-LANGUAGE" /> : !visible ? <p role="status">{t("heroLanguage.loading")}</p> : <>
      <p role="status">{t("heroLanguage.progress", { count: scan.scanned })}</p>
      <p>{t("heroLanguage.version", { profile: profile(scan.versionProfile) })}</p>
      {scan.groups.length === 0 && <p>{t("heroLanguage.empty")}</p>}
      <div role="region" aria-label={t("videoClarity.currentBindings")} tabIndex={0} className="max-h-96 space-y-3 overflow-y-auto">{scan.groups.map(group => <div key={group.id} className="min-w-0 space-y-1 rounded-control border border-rule p-2">
        <h3 className="break-words font-medium">{t("heroLanguage.slot", { slot: group.slot, count: group.counts.targets })}</h3>
        <p>{t("heroLanguage.quality", { profile: profile(group.qualityProfile) })}</p>
        <p>{sessionReady && catalogs.isSuccess && !catalogs.isFetching && !catalogs.isError ? plainQualityLine(catalogs.data.qualities.find(value => value.id === group.qualityProfile?.id)) ?? t("videoClarity.profileUnknown") : t("videoClarity.profileUnknown")}</p>
        <p>{t("heroLanguage.media", { present: group.counts.presentMediaTargets, missing: group.counts.missingMediaTargets })}</p>
        <p>{t("heroLanguage.audio")}: {group.audio.length ? group.audio.map(audio => `${heroLanguageLabel(audio.language)} (${audio.recordedTargets})`).join(", ") : t("heroLanguage.noAudio")}</p>
        <p className="text-ink-3">{t("heroLanguage.unknown", { audio: group.counts.audioUnknownTargets, analysis: group.counts.analysisUnknownTargets, stale: group.counts.staleAnalysisTargets })}</p>
        <p>{t("heroLanguage.policy", { profile: `${t(`heroLanguage.policy.${group.subtitlePolicy.state}`)}${group.subtitlePolicy.profile ? ` · ${group.subtitlePolicy.profile.name}` : ""}` })}</p>
        <p>{t("videoClarity.subtitleIntent")}</p>
        {group.subtitlePolicy.state === "configured" && <p>{sessionReady && catalogs.isSuccess && !catalogs.isFetching && !catalogs.isError ? plainSubtitleLine(catalogs.data.subtitles.find(value => value.id === group.subtitlePolicy.profile?.id)) ?? t("videoClarity.subtitleUnknown") : t("videoClarity.subtitleUnknown")}</p>}
        <ul className="space-y-1">{group.requirements.map(requirement => <li key={JSON.stringify([requirement.language, requirement.forced, requirement.hearingImpaired])} className="break-words">
          <strong>{heroLanguageLabel(requirement.language)}</strong> — {t("heroLanguage.requirement", { present: requirement.presentTargets, missing: requirement.missingTargets, unknown: requirement.unknownTargets, excluded: requirement.audioExcludedTargets, below: requirement.belowCutoffTargets })}
          <span className="block text-ink-3">{t("heroLanguage.variants", { forced: t(`heroLanguage.mode.${requirement.forced}`), hearing: t(`heroLanguage.mode.${requirement.hearingImpaired}`) })}</span>
        </li>)}</ul>
      </div>)}</div>
      <p className="text-ink-3">{t(scan.complete ? "heroLanguage.complete" : "heroLanguage.incomplete")}</p>
      {scan.windowed && <p className="text-ink-3">{t("heroLanguage.windowed")}</p>}
      {!scan.complete && <Button disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>{t(query.isFetchingNextPage ? "heroLanguage.loading" : "heroLanguage.more")}</Button>}
    </>}
    {role === "admin" && sessionReady && <SubtitleProfileChoice kind={kind} id={id} />}
    <div className="flex flex-wrap items-center gap-2"><Link to="/subtitles" className="text-accent underline">{t("heroLanguage.subtitles")}</Link>
      {role === "admin" && <div hidden={!sessionReady} className="flex flex-wrap items-center gap-2">{settingsAction}<Link to="/settings/profiles" className="text-accent underline">{t("heroLanguage.manageQuality")}</Link></div>}
    </div>
    <p className="text-ink-3">{t("heroLanguage.preference")}</p>
  </section>;
}
