import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api.js";
import { formatNumber } from "../lib/format.js";
import { useDebouncedValue } from "../lib/library-list.js";
import {
  TEST_DRIVE_ENDPOINTS,
  movieFileTemplate,
  namingPreviewBody,
  targetPath,
  testDriveOutcome,
  testDriveStreamUrl,
  type TestDriveCandidate,
} from "../lib/test-drive.js";
import { t } from "../i18n/messages.js";
import { Button, LedgerRow, SectionLabel, StateChip, TextInput } from "./ui/index.js";

interface MovieHit {
  id: string;
  title: string;
  year: number | null;
}

type DriveState =
  | { phase: "idle" }
  | { phase: "running"; indexers: number | null }
  | { phase: "done"; candidates: TestDriveCandidate[]; winnerGroupKey: string | null; fromCache: boolean }
  | { phase: "blocked" }
  | { phase: "failed"; message: string };

/**
 * SN071: pick one existing movie and see what Mediarr would do, without doing it. It runs the
 * existing interactive search (read-only toward media and clients: no acquire, no grab) and shows
 * the releases found, the release Mediarr would choose with why, and the target path from the
 * naming preview. Without a configured indexer it says so instead of pretending to search.
 */
export function OnboardingTestDrive() {
  const [typed, setTyped] = useState("");
  const q = useDebouncedValue(typed.trim(), 250);
  const [movie, setMovie] = useState<MovieHit | null>(null);
  const [drive, setDrive] = useState<DriveState>({ phase: "idle" });
  const sourceRef = useRef<EventSource | null>(null);
  useEffect(() => () => sourceRef.current?.close(), []);

  const onboarding = useQuery({
    queryKey: ["onboarding"],
    queryFn: () => api<{ steps?: { indexers?: number } }>(TEST_DRIVE_ENDPOINTS.onboarding),
  });
  const indexerCount = onboarding.data?.steps?.indexers;
  const noIndexers = onboarding.isSuccess && (indexerCount ?? 0) === 0;
  const hits = useQuery({
    queryKey: ["test-drive", "movies", q],
    enabled: q.length >= 2 && !movie,
    queryFn: ({ signal }) =>
      api<{ movies: MovieHit[] }>(`${TEST_DRIVE_ENDPOINTS.movies}?q=${encodeURIComponent(q)}&limit=6`, { signal }),
  });

  const start = (picked: MovieHit) => {
    sourceRef.current?.close();
    setDrive({ phase: "running", indexers: null });
    const source = new EventSource(testDriveStreamUrl(picked.id));
    sourceRef.current = source;
    let terminal = false;
    const current = () => sourceRef.current === source;
    const finish = (next: DriveState) => {
      if (!current()) return;
      terminal = true;
      setDrive(next);
      source.close();
    };
    source.addEventListener("planned", (event) => {
      if (!current()) return;
      const data = JSON.parse((event as MessageEvent).data) as { plan?: { skipped: unknown }[] };
      setDrive({ phase: "running", indexers: (data.plan ?? []).filter((item) => !item.skipped).length });
    });
    source.addEventListener("evaluated", (event) => {
      const data = JSON.parse((event as MessageEvent).data) as {
        candidates?: TestDriveCandidate[];
        winnerGroupKey?: string | null;
        fromCache?: boolean;
      };
      finish({
        phase: "done",
        candidates: Array.isArray(data.candidates) ? data.candidates : [],
        winnerGroupKey: data.winnerGroupKey ?? null,
        fromCache: data.fromCache === true,
      });
    });
    source.addEventListener("blocked", () => finish({ phase: "blocked" }));
    source.addEventListener("failed", (event) => {
      let message = t("testDrive.failed");
      try {
        const data = JSON.parse((event as MessageEvent).data) as { message?: unknown };
        if (typeof data.message === "string" && data.message) message = data.message;
      } catch {
        /* the generic message stays */
      }
      finish({ phase: "failed", message });
    });
    source.onerror = () => {
      if (!terminal) finish({ phase: "failed", message: t("testDrive.streamEnded") });
    };
  };

  const done = drive.phase === "done" ? drive : null;
  const outcome = done ? testDriveOutcome(done.candidates, done.winnerGroupKey) : null;
  const preview = useQuery({
    queryKey: ["test-drive", "naming", movie?.id ?? null, outcome?.winner?.groupKey ?? null],
    enabled: Boolean(movie && done),
    retry: false,
    queryFn: async ({ signal }) => {
      const [templates, roots] = await Promise.all([
        api<unknown>(TEST_DRIVE_ENDPOINTS.namingTemplates, { signal }),
        api<{ rootFolders: { path?: unknown }[] }>(TEST_DRIVE_ENDPOINTS.movieRoots, { signal }),
      ]);
      const template = movieFileTemplate(templates);
      if (!template || !movie) throw new Error(t("testDrive.pathUnavailable"));
      const result = await api<{ valid: boolean; sample: { path: string } | null }>(TEST_DRIVE_ENDPOINTS.namingPreview, {
        method: "POST",
        body: JSON.stringify(namingPreviewBody(template, movie, outcome?.winner ?? null)),
        signal,
      });
      if (!result.valid || !result.sample) throw new Error(t("testDrive.pathUnavailable"));
      return targetPath(
        result.sample.path,
        roots.rootFolders.flatMap((root) => (typeof root.path === "string" ? [root.path] : []))
      );
    },
  });

  return (
    <section id="onboarding-step-test-drive" className="mt-6 scroll-mt-24">
      <SectionLabel>{t("testDrive.title")}</SectionLabel>
      <p className="mt-2 text-meta text-ink-3">{t("testDrive.hint")}</p>
      {noIndexers ? (
        <p role="status" className="mt-2 border-l-2 border-warning pl-2 text-meta text-ink">
          {t("testDrive.noIndexers")}{" "}
          <Link to="/indexers" className="underline decoration-rule underline-offset-4 hover:decoration-accent">
            {t("testDrive.openIndexers")}
          </Link>
        </p>
      ) : movie ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="text-ui font-medium text-ink">{movie.title}</span>
          {movie.year ? <span className="text-meta text-ink-3">{movie.year}</span> : null}
          <Button variant="secondary" disabled={drive.phase === "running"} onClick={() => start(movie)}>
            {drive.phase === "running" ? t("testDrive.running") : drive.phase === "idle" ? t("testDrive.start") : t("testDrive.again")}
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              sourceRef.current?.close();
              sourceRef.current = null;
              setMovie(null);
              setDrive({ phase: "idle" });
            }}
          >
            {t("testDrive.otherMovie")}
          </Button>
        </div>
      ) : (
        <div className="mt-2">
          <label className="grid gap-1 text-meta text-ink-2">
            <span>{t("testDrive.pick")}</span>
            <TextInput value={typed} onChange={(event) => setTyped(event.target.value)} placeholder={t("testDrive.pickPlaceholder")} />
          </label>
          {hits.data && hits.data.movies.length === 0 && <p className="mt-1 text-meta text-ink-3">{t("testDrive.noMovies")}</p>}
          {hits.isError && <p role="alert" className="mt-1 text-meta text-danger">{hits.error.message}</p>}
          {hits.data && hits.data.movies.length > 0 && (
            <ul className="mt-1 grid gap-0.5">
              {hits.data.movies.map((hit) => (
                <li key={hit.id}>
                  <Button
                    variant="ghost"
                    className="w-full justify-start text-left"
                    onClick={() => {
                      setMovie(hit);
                      setDrive({ phase: "idle" });
                    }}
                  >
                    <span className="font-medium text-ink">{hit.title}</span>
                    {hit.year ? <span className="ml-2 text-meta text-ink-3">{hit.year}</span> : null}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {drive.phase === "running" && (
        <p role="status" aria-live="polite" className="mt-2 text-meta text-ink-3">
          {drive.indexers === null ? t("testDrive.searching") : t("testDrive.searchingIndexers", { count: drive.indexers })}
        </p>
      )}
      {drive.phase === "blocked" && <p role="status" className="mt-2 text-meta text-ink">{t("testDrive.blocked")}</p>}
      {drive.phase === "failed" && <p role="alert" className="mt-2 text-meta text-danger">{drive.message}</p>}
      {done && outcome && (
        <div role="status" className="mt-2">
          <p className="text-meta text-ink-2">
            {t("testDrive.found", { total: formatNumber(outcome.total), accepted: formatNumber(outcome.accepted), rejected: formatNumber(outcome.rejected) })}
            {done.fromCache ? ` ${t("testDrive.fromCache")}` : ""}
          </p>
          <LedgerRow state={<StateChip tone={outcome.winner ? "success" : "neutral"}>{outcome.winner ? t("testDrive.chosen") : t("testDrive.noneChosen")}</StateChip>}>
            {outcome.winner ? (
              <div className="grid gap-0.5">
                <span className="break-all text-ui font-medium text-ink">{outcome.winner.title}</span>
                <ul className="text-meta text-ink-2">
                  {outcome.reasons.map((reason) => (
                    <li key={reason.key}>{t(reason.key, reason.vars)}</li>
                  ))}
                </ul>
              </div>
            ) : (
              <div className="grid gap-0.5 text-meta text-ink-2">
                <span>{outcome.total === 0 ? t("testDrive.nothingFound") : t("testDrive.nothingAccepted")}</span>
                {outcome.topRejections.length > 0 && (
                  <ul className="text-ink-3">
                    {outcome.topRejections.map((item) => (
                      <li key={item.reason}>{t("testDrive.rejection", { reason: item.reason, count: item.count })}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </LedgerRow>
          <LedgerRow state={<StateChip tone="info">{t("testDrive.target")}</StateChip>}>
            {preview.isPending ? (
              <span className="text-meta text-ink-3">{t("testDrive.pathLoading")}</span>
            ) : preview.isError || !preview.data ? (
              <span className="text-meta text-ink-3">{t("testDrive.pathUnavailable")}</span>
            ) : (
              <div className="grid gap-0.5">
                <span className="break-all text-meta text-ink">{preview.data.path}</span>
                {!preview.data.rooted && <span className="text-meta text-ink-3">{t("testDrive.pathRelative")}</span>}
              </div>
            )}
          </LedgerRow>
          {done.candidates.length > 0 && (
            <details className="mt-2 text-meta">
              <summary className="cursor-pointer text-ink-2 underline decoration-rule underline-offset-4">
                {t("testDrive.showReleases", { count: formatNumber(done.candidates.length) })}
              </summary>
              <ul className="mt-1 grid max-h-80 gap-1 overflow-y-auto">
                {done.candidates.slice(0, 50).map((candidate) => (
                  <li key={candidate.groupKey} className="grid gap-0.5 border-l-2 border-rule pl-2">
                    <span className="break-all text-ink">{candidate.title}</span>
                    <span className="text-ink-3">
                      {candidate.quality} · {t("testDrive.score", { score: candidate.formatScore })}
                      {candidate.indexers.length > 0 ? ` · ${candidate.indexers.join(", ")}` : ""}
                      {!candidate.accepted && candidate.rejections.length > 0 ? ` · ${candidate.rejections.join("; ")}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <p className="mt-2 text-meta text-ink-3">{t("testDrive.nothingDone")}</p>
        </div>
      )}
    </section>
  );
}
