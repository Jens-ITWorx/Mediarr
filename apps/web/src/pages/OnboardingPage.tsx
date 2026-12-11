import { useEffect, useRef, useState, type ReactNode } from "react";
import { hiddenOnboardingSteps, readOnboardingTrack, readSeerrAnswer, resumeStep, storeOnboardingTrack, storeSeerrAnswer, type OnboardingStepKey, type OnboardingTrack, type SeerrAnswer } from "../lib/onboarding-flow.js";
import { UiIcon } from "../components/UiIcon.js";
import { OnboardingTakeoverReadiness } from "../components/OnboardingTakeoverReadiness.js";
import { OnboardingPathCheck } from "../components/OnboardingPathCheck.js";
import { OnboardingRootSuggestions } from "../components/OnboardingRootSuggestions.js";
import { OnboardingTestDrive } from "../components/OnboardingTestDrive.js";
import { PhoneQrLink } from "../components/PhoneQrLink.js";
import { Link } from "@tanstack/react-router";
import { formatDateTime } from "../lib/format.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { Button, LedgerRow, PageHeader, SectionLabel, StateChip } from "../components/ui/index.js";

interface ConnectionEvidence {
  configured: number;
  enabled: number;
  usable: number;
  untested: number;
  failed: number;
  stale?: number;
  lastEvidenceAt: string | null;
}

export interface OnboardingStatus {
  readiness?: { indexers: ConnectionEvidence; downloadClients: ConnectionEvidence };

  steps: {
    indexers: number;
    downloadClients: number;
    integrations: number;
    notificationTargets: number;
    seerrPersonas: { radarr: boolean; sonarr: boolean };
    libraryItems: number;
  };
}

/** First-run wizard (M16): a guided checklist over the real setup surfaces. */
export function OnboardingPage() {
  const session = useSession();
  if (session.isPending) return <p role="status">{t("common.loading")}</p>;
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin")
    return <p role="status" className="p-5 text-ui text-ink-3">{t("ux.settings.adminRequired")}</p>;
  return <AdminOnboarding key={JSON.stringify(scope)} scope={scope} />;
}

function AdminOnboarding({ scope }: { scope: readonly [string, boolean] }) {
  const status = useQuery({
    queryKey: ["onboarding", scope[0], scope[1] ? "adult-onboarding" : "public", "admin"],
    queryFn: ({ signal }) => api<OnboardingStatus>("/system/onboarding", { signal }),
    staleTime: 10_000,
    refetchInterval: 10_000,
  });
  const s = status.data?.steps;
  const evidence = status.data?.readiness;
  // SN073: the Seerr step only appears once the household says it uses Seerr
  const [seerr, setSeerr] = useState<SeerrAnswer>(() => readSeerrAnswer());
  const answerSeerr = (answer: "yes" | "no") => {
    storeSeerrAnswer(answer);
    setSeerr(answer);
  };
  // SN070: the chosen track hides steps that do not apply to it
  const [track, setTrack] = useState<OnboardingTrack | null>(() => readOnboardingTrack());
  const [showAllSteps, setShowAllSteps] = useState(false);
  const chooseTrack = (next: OnboardingTrack | null) => {
    storeOnboardingTrack(next);
    setTrack(next);
    setShowAllSteps(false);
  };
  const hidden = hiddenOnboardingSteps(track, showAllSteps);
  const hiddenByTrack = hiddenOnboardingSteps(track);
  const shows = (key: OnboardingStepKey) => !hidden.includes(key);
  // SN077: come back to the first unfinished required step, scrolled into view once
  const resumeAt = s
    ? resumeStep([
        { key: "indexers", done: (evidence?.indexers.usable ?? 0) > 0 },
        { key: "clients", done: (evidence?.downloadClients.usable ?? 0) > 0 },
        { key: "library", done: (s.libraryItems ?? 0) > 0 },
      ])
    : null;
  const resumed = useRef(false);
  useEffect(() => {
    if (!resumeAt || resumed.current) return;
    resumed.current = true;
    document.getElementById(`onboarding-step-${resumeAt}`)?.scrollIntoView({ block: "center" });
  }, [resumeAt]);
  const resumeMark = (key: string) =>
    resumeAt === key ? (
      <p className="mt-2 text-label font-medium uppercase tracking-label text-accent">{t("onboarding.resume")}</p>
    ) : null;
  // SN067: test a connection step right here; the evidence refreshes the checklist
  const qc = useQueryClient();
  const refreshEvidence = () => void qc.invalidateQueries({ queryKey: ["onboarding"] });
  const testIndexers = useMutation({
    mutationFn: () =>
      api<{ tested: number; passed: number; failed: number; skipped?: number }>("/indexers/test-all", { method: "POST" }),
    onSettled: refreshEvidence,
  });
  const testClients = useMutation({
    mutationFn: async () => {
      const { clients } = await api<{ clients: { id: string; enabled: boolean }[] }>("/download-clients");
      let passed = 0;
      let failed = 0;
      for (const client of clients.filter((entry) => entry.enabled)) {
        try {
          const result = await api<{ ok: boolean }>(`/download-clients/${encodeURIComponent(client.id)}/test`, {
            method: "POST",
          });
          if (result.ok) passed++;
          else failed++;
        } catch {
          failed++;
        }
      }
      return { tested: passed + failed, passed, failed };
    },
    onSettled: refreshEvidence,
  });
  const testControl = (
    test: { mutate: () => void; isPending: boolean; isError: boolean; error: Error | null; data?: { tested: number; passed: number; failed: number; skipped?: number } | undefined },
    count: number
  ) =>
    count > 0 ? (
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <Button variant="secondary" disabled={test.isPending} onClick={() => test.mutate()}>
          {test.isPending ? t("onboardingTest.running") : t("onboardingTest.button")}
        </Button>
        {test.data && (
          <span role="status" className={`text-meta ${test.data.failed > 0 || test.data.skipped ? "text-warning" : "text-success"}`}>
            {t("onboardingTest.result", { tested: test.data.tested, passed: test.data.passed, failed: test.data.failed })}
            {!!test.data.skipped && <> · {t("indexers.testAll.needsSearch", { count: test.data.skipped })}</>}
          </span>
        )}
        {test.isError && <span role="alert" className="text-meta text-danger">{test.error?.message}</span>}
      </div>
    ) : null;

  // VI109: each step carries a small glyph from one set, so the checklist is scanned by picture too
  const stepGlyph = (icon: string, done: boolean) => (
    <span
      aria-hidden="true"
      className={`mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-control border ${done ? "border-success/40 bg-success/10 text-success" : "border-rule bg-raised text-ink-3"}`}
    >
      <UiIcon name={icon} className="text-ui" />
    </span>
  );
  const step = (done: boolean, title: string, hint: string, to: string, hash?: string, optional = false, icon = "check_box_outline_blank") => (
    <LedgerRow
      state={
        done ? (
          <StateChip tone="success">{t("onboarding.done")}</StateChip>
        ) : (
          <StateChip tone={optional ? "neutral" : "wanted"}>{optional ? t("onboarding.optional") : t("onboarding.todo")}</StateChip>
        )
      }
    >
      <div className="flex items-start gap-2.5">
        {stepGlyph(icon, done)}
        <div>
          <Link to={to} {...(hash ? { hash } : {})} className="text-ui font-medium underline decoration-rule underline-offset-4 hover:decoration-accent">
            {title}
          </Link>
          <p className="text-meta text-ink-3">{hint}</p>
        </div>
      </div>
    </LedgerRow>
  );

  const connectionStep = (stored: ConnectionEvidence | undefined, count: number, title: string, to: string, hash?: string, test?: ReactNode, icon = "link") => (
    <LedgerRow state={<StateChip tone={stored && stored.usable > 0 ? "success" : count > 0 ? "warning" : "wanted"}>
      {stored && stored.usable > 0 ? t("onboarding.tested") : count > 0 ? t("onboarding.configured") : t("onboarding.todo")}
    </StateChip>}>
      <div className="flex items-start gap-2.5">
        {stepGlyph(icon, Boolean(stored && stored.usable > 0))}
        <div>
        <Link to={to} {...(hash ? { hash } : {})} className="text-ui font-medium underline decoration-rule underline-offset-4 hover:decoration-accent">{title}</Link>
        {/* SN068: the stored checks as short chips; a failure links to where it can be fixed */}
        {stored ? (
          <>
            <p className="mt-1 flex flex-wrap items-center gap-1.5 text-meta">
              <span className={`rounded-control border px-1.5 py-0.5 ${stored.usable > 0 ? "border-success/50 text-success" : "border-rule text-ink-3"}`}>
                {t("onboarding.evidence.usable", { count: stored.usable })}
              </span>
              {stored.failed > 0 && (
                <Link to={to} {...(hash ? { hash } : {})} className="rounded-control border border-danger/50 px-1.5 py-0.5 text-danger hover:underline">
                  {t("onboarding.evidence.failed", { count: stored.failed })}
                </Link>
              )}
              {stored.untested > 0 && (
                <span className="rounded-control border border-rule px-1.5 py-0.5 text-ink-2">{t("onboarding.evidence.untested", { count: stored.untested })}</span>
              )}
              {(stored.stale ?? 0) > 0 && (
                <span className="rounded-control border border-warning/50 px-1.5 py-0.5 text-warning">{t("onboarding.evidence.stale", { count: stored.stale ?? 0 })}</span>
              )}
            </p>
            <p className="mt-1 text-meta text-ink-3">{t("onboarding.evidence.counts", { configured: stored.configured, enabled: stored.enabled })}</p>
          </>
        ) : (
          <p className="text-meta text-ink-3">{t("onboarding.healthUnavailable")}</p>
        )}
        {stored?.lastEvidenceAt && <p className="text-meta text-ink-3">{t("onboarding.evidenceAt", { at: formatDateTime(stored.lastEvidenceAt) })}</p>}
        {test}
        </div>
      </div>
    </LedgerRow>
  );

  return (
    <div className="mx-auto max-w-3xl px-5 pb-16 md:px-8">
      <PageHeader
        eyebrow={t("onboardingPage.guidedSetup")}
        title={t("onboarding.title")}
        subtitle={t("onboarding.subtitle")}
      />
      <section className="mt-6">
        <SectionLabel>{t("onboarding.firstRun")}</SectionLabel>
        <p className="mt-2 text-meta text-ink-3">{t("onboarding.firstRun.hint")}</p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {(
            [
              ["new", null, "onboarding.firstRun.new", "onboarding.firstRun.new.hint"],
              ["restore", "/system", "onboarding.firstRun.restore", "onboarding.firstRun.restore.hint"],
              ["migrate", "/migration", "onboarding.firstRun.migrate", "onboarding.firstRun.migrate.hint"],
              [
                "rebuild",
                "/restore-rebuild",
                "onboarding.firstRun.rebuild",
                "onboarding.firstRun.rebuild.hint",
              ],
            ] as const
          ).map(([key, to, label, hint]) => (
            <article
              key={key}
              aria-label={t(label)}
              className={`rounded-panel border bg-raised p-3.5 hover:border-accent/50 hover:bg-interactive/35 ${track === key ? "border-accent ring-1 ring-inset ring-accent" : "border-rule"}`}
            >
              {to ? (
                <Link
                  to={to}
                  className="text-ui font-medium underline decoration-rule underline-offset-4 hover:decoration-accent"
                >
                  {t(label)}
                </Link>
              ) : <h3 className="text-ui font-medium">{t(label)}</h3>}
              <p className="mt-1 text-meta text-ink-3">{t(hint)}</p>
              <Button
                variant={track === key ? "primary" : "ghost"}
                className="mt-2"
                aria-pressed={track === key}
                onClick={() => chooseTrack(track === key ? null : key)}
              >
                {track === key ? t("sn070.chosen") : t("sn070.choose")}
              </Button>
            </article>
          ))}
        </div>
        {track && (
          <p role="status" className="mt-2 text-meta text-ink-2">
            {t("sn070.trackNote", { track: t(`sn070.track.${track}`) })}
          </p>
        )}
      </section>
      <section className="mt-6">
        <SectionLabel>{t("onboarding.steps")}</SectionLabel>
        <div className="mt-2">
          {status.isPending ? (
            <p role="status" aria-live="polite" className="py-3 text-meta text-ink-3">
              {t("onboarding.loading")}
            </p>
          ) : status.isError ? (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border-l-2 border-danger bg-danger/5 px-3 py-3 text-meta text-danger">
              <span>{t("onboarding.error")}</span>
              <Button variant="secondary" onClick={() => void status.refetch()}>
                {t("onboarding.retry")}
              </Button>
            </div>
          ) : s ? (
            <>
              <p className="mb-2 text-meta text-ink-3" aria-live="polite">
                {t("onboarding.coreEvidenceProgress", {
                  done: [(evidence?.indexers.usable ?? 0) > 0, (evidence?.downloadClients.usable ?? 0) > 0, s.libraryItems > 0].filter(Boolean).length,
                  total: 3,
                })}
              </p>
              {/* VI109: the three core steps as a bar, filled per finished step */}
              <div aria-hidden="true" className="mb-3 grid grid-cols-3 gap-1">
                {[(evidence?.indexers.usable ?? 0) > 0, (evidence?.downloadClients.usable ?? 0) > 0, s.libraryItems > 0].map((done, index) => (
                  <span key={index} className={`h-1.5 rounded-full ${done ? "bg-success" : "bg-interactive"}`} />
                ))}
              </div>
              <div id="onboarding-step-indexers" className="scroll-mt-24">{resumeMark("indexers")}</div>
              {connectionStep(
                evidence?.indexers,
                s.indexers ?? 0,
                t("onboarding.indexers"),
                "/indexers",
                undefined,
                testControl(testIndexers, s.indexers ?? 0),
                "travel_explore"
              )}
              <div id="onboarding-step-clients" className="scroll-mt-24">{resumeMark("clients")}</div>
              {connectionStep(
                evidence?.downloadClients,
                s.downloadClients ?? 0,
                t("onboarding.clients"),
                "/settings",
                "download-clients",
                testControl(testClients, s.downloadClients ?? 0),
                "download"
              )}
              {!shows("seerr") ? null : seerr === "yes" || s.seerrPersonas.radarr || s.seerrPersonas.sonarr ? (
                step(
                  s.seerrPersonas.radarr || s.seerrPersonas.sonarr,
                  t("onboarding.seerr"),
                  t("onboarding.seerr.hint"),
                  "/integrations",
                  undefined,
                  true,
                  "person_add"
                )
              ) : seerr === null ? (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule py-2.5">
                  <span className="text-ui text-ink-2">{t("onboarding.seerr.question")}</span>
                  <span className="flex gap-1.5">
                    <Button variant="secondary" onClick={() => answerSeerr("yes")}>{t("onboarding.seerr.yes")}</Button>
                    <Button variant="ghost" onClick={() => answerSeerr("no")}>{t("onboarding.seerr.no")}</Button>
                  </span>
                </div>
              ) : null}
              {shows("integrations") && step(
                (s.integrations ?? 0) > 0,
                t("onboarding.integrations"),
                t("onboarding.integrations.hint"),
                "/integrations",
                undefined,
                true,
                "hub"
              )}
              <div id="onboarding-step-library" className="scroll-mt-24">{resumeMark("library")}</div>
              {step((s.libraryItems ?? 0) > 0, t("onboarding.library"), t("onboarding.library.hint"), "/library", undefined, false, "video_library")}
              <OnboardingRootSuggestions />
              {shows("notifications") && step(
                (s.notificationTargets ?? 0) > 0,
                t("onboarding.notifications"),
                t("onboarding.notifications.hint"),
                "/integrations",
                undefined,
                true,
                "notifications"
              )}
              {/* SN070: what the chosen track left out, one click away */}
              {hiddenByTrack.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule py-2.5 text-meta text-ink-3">
                  <span>
                    {showAllSteps
                      ? t("sn070.showingAll")
                      : t("sn070.hidden", { steps: hiddenByTrack.map((key) => t(`sn070.step.${key}`)).join(", ") })}
                  </span>
                  <Button variant="ghost" aria-pressed={showAllSteps} onClick={() => setShowAllSteps((value) => !value)}>
                    {showAllSteps ? t("sn070.hideAgain") : t("sn070.showAll")}
                  </Button>
                </div>
              )}
              <PhoneQrLink />
              <p className="mt-3 text-meta text-ink-3">{t("onboarding.optionalHint")}</p>
            </>
          ) : null}
        </div>
        <p className="mt-4 text-meta text-ink-3">{t("onboarding.migration.hint")}</p>
      </section>
      <OnboardingPathCheck />
      <OnboardingTestDrive />
      <OnboardingTakeoverReadiness />
    </div>
  );
}
