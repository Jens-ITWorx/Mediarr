import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useQuery } from "@tanstack/react-query";
import { api, ApiRequestError } from "../lib/api.js";
import {
  canApplyArtwork,
  canReviewArtworkCandidate,
  canSelectArtworkCandidate,
  parseArtworkCandidates,
  parseArtworkObserve,
  parseArtworkSelection,
  postArtworkSelection,
  withArtworkSingleFlight,
  type ArtworkCandidate,
  type ArtworkDomain,
  type ArtworkKind,
  type ArtworkRequest,
  type ArtworkReview,
} from "../lib/artwork-selection.js";
import { useSession } from "../auth.js";
import { Button, QueryErrorState } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { t } from "../i18n/messages.js";
import { readUiLocale } from "../i18n/locale.js";
import { isLowResolution, orderArtworkByLanguage } from "../lib/artwork-order.js";
import { EmbeddedBookCover } from "./EmbeddedBookCover.js";

export type ArtworkChooserApplied = {
  kind: ArtworkKind;
  artworkUrl: string;
  sourceRevision: string;
};
export type ArtworkChooserProps = {
  domain: ArtworkDomain;
  identityId: string;
  title: string;
  initialKind?: ArtworkKind;
  onClose: () => void;
  onApplied: (result: ArtworkChooserApplied) => void;
};

type Scope = { key: string; epoch: number; connectivity: number; alive: boolean };

function allowedKinds(domain: ArtworkDomain): ArtworkKind[] {
  return domain === "audiobook" || domain === "book" ? ["poster"] : ["poster", "backdrop"];
}

function endpoint(request: ArtworkRequest, suffix: "selection" | "candidates") {
  return `/artwork/${request.domain}/${encodeURIComponent(request.id)}/${suffix}?kind=${request.kind}`;
}

export function ArtworkChooser({
  domain,
  identityId,
  title,
  initialKind = "poster",
  onClose,
  onApplied,
}: ArtworkChooserProps) {
  const session = useSession();
  const actorId = session.data?.user.id ?? null;
  const role = session.data?.user.role ?? null;
  const [kind, setKind] = useState<ArtworkKind>(() =>
    allowedKinds(domain).includes(initialKind) ? initialKind : "poster"
  );
  const [gallery, setGallery] = useState<ReturnType<typeof parseArtworkCandidates> | null>(null);
  const [selected, setSelected] = useState<ArtworkCandidate | null>(null);
  const [review, setReview] = useState<ArtworkReview | null>(null);
  const [replaceLocked, setReplaceLocked] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [imageFailed, setImageFailed] = useState(false);
  const online = useSyncExternalStore(
    (listener) => onlineManager.subscribe(listener),
    () => onlineManager.isOnline(),
    () => onlineManager.isOnline()
  );
  const observeQuery = useQuery({
    queryKey: ["operations-observe"],
    // The shared cache entry holds the raw response (audit W4); the strict parse is a per-observer
    // projection, so this panel never stores a bare boolean where other panels read `.observe`.
    queryFn: () => api<unknown>("/operations/observe"),
    select: parseArtworkObserve,
    staleTime: 0,
    refetchInterval: 10_000,
    retry: false,
  });
  const request: ArtworkRequest = { domain, id: identityId, kind };
  const scopeKey = JSON.stringify([domain, identityId, title, kind, actorId, role]);
  const scope = useRef<Scope>({ key: scopeKey, epoch: 0, connectivity: 0, alive: true });
  if (scope.current.key !== scopeKey) {
    scope.current.key = scopeKey;
    scope.current.epoch++;
  }
  const evidence = {
    key: scopeKey,
    epoch: scope.current.epoch,
    connectivity: scope.current.connectivity,
  };
  const current = useCallback(
    (captured: typeof evidence) =>
      scope.current.alive &&
      scope.current.key === captured.key &&
      scope.current.epoch === captured.epoch &&
      scope.current.connectivity === captured.connectivity &&
      onlineManager.isOnline() &&
      document.visibilityState === "visible",
    []
  );

  useEffect(() => {
    scope.current.alive = true;
    const interruptDiscovery = () => {
      scope.current.connectivity++;
      setReview(null);
      setLoading(false);
      setLoadError(new Error(t("artworkChooser.connectionChangedRefreshArtworkBefore")));
    };
    const unsubscribe = onlineManager.subscribe((connected) => {
      if (!connected) interruptDiscovery();
      else setReloadNonce((value) => value + 1);
    });
    const onVisibility = () => {
      if (document.visibilityState !== "visible") interruptDiscovery();
      else setReloadNonce((value) => value + 1);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      scope.current.alive = false;
      scope.current.epoch++;
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    setKind(allowedKinds(domain).includes(initialKind) ? initialKind : "poster");
  }, [domain, identityId, initialKind]);

  useEffect(() => {
    let active = true;
    const captured = { ...evidence };
    const req = { ...request };
    setLoading(true);
    setLoadError(null);
    setGallery(null);
    setSelected(null);
    setReview(null);
    setReplaceLocked(false);
    setImageFailed(false);
    void api<unknown>(endpoint(req, "candidates"))
      .then((value) => parseArtworkCandidates(value, req))
      .then((value) => {
        if (!active || !current(captured)) return;
        setGallery(value);
      })
      .catch((error: unknown) => {
        if (active && current(captured)) setLoadError(error);
      })
      .finally(() => {
        if (active && current(captured)) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [domain, identityId, kind, reloadNonce, actorId, role, scopeKey, current]);

  const sourceUnchanged = !!gallery && !!review && gallery.sourceRevision === review.sourceRevision;
  const access = canApplyArtwork({
    sessionReady: session.isSuccess && !session.isError,
    actorId,
    role,
    observeReady: observeQuery.isSuccess && !observeQuery.isError,
    observe: observeQuery.data ?? null,
    fetching: observeQuery.isFetching,
    online,
    sourceUnchanged,
  });
  const chosenCandidate = selected;
  const alreadySelected = chosenCandidate?.selected === true;
  const busy = applying || loading;

  function chooseKind(value: ArtworkKind) {
    if (busy || applying || value === kind || !allowedKinds(domain).includes(value)) return;
    setLoading(true);
    setGallery(null);
    setSelected(null);
    setReview(null);
    setApplyError(null);
    setKind(value);
  }

  function chooseCandidate(candidate: ArtworkCandidate) {
    if (busy || !canSelectArtworkCandidate(candidate)) return;
    setSelected(candidate);
    setReview(null);
    setApplyError(null);
  }

  function makeReview() {
    if (
      !gallery ||
      !selected ||
      !canReviewArtworkCandidate(selected, gallery.current.locked, replaceLocked)
    )
      return;
    setReview(
      Object.freeze({
        actorId: actorId!,
        request: Object.freeze({ ...request }),
        target: Object.freeze({ ...gallery.target }),
        current: Object.freeze({ ...gallery.current }),
        sourceRevision: gallery.sourceRevision,
        candidate: Object.freeze({ ...selected }),
        replaceLocked: gallery.current.locked && replaceLocked,
      })
    );
    setApplyError(null);
  }

  async function applyReview() {
    const reviewed = review;
    const captured = { ...evidence };
    if (
      !reviewed ||
      reviewed.actorId !== actorId ||
      reviewed.request.domain !== domain ||
      reviewed.request.id !== identityId ||
      reviewed.request.kind !== kind ||
      reviewed.sourceRevision !== gallery?.sourceRevision ||
      !access ||
      !current(captured)
    )
      return;
    setApplying(true);
    setApplyError(null);
    let postAttempted = false;
    try {
      await withArtworkSingleFlight(reviewed.request, async () => {
        const freshSession = await session.refetch();
        if (
          !current(captured) ||
          !freshSession.isSuccess ||
          freshSession.isError ||
          freshSession.data?.user.role !== "admin" ||
          freshSession.data.user.id !== reviewed.actorId
        )
          throw new Error(t("artworkChooser.administratorOrConnectionChangedReview"));
        const freshObserve = parseArtworkObserve(await api<unknown>("/operations/observe"));
        if (!current(captured) || freshObserve !== false)
          throw new Error(t("artworkChooser.observeModeOrConnectionChanged"));
        const before = parseArtworkSelection(
          await api<unknown>(endpoint(reviewed.request, "selection")),
          reviewed.request
        );
        if (!current(captured) || before.sourceRevision !== reviewed.sourceRevision)
          throw new Error(t("artworkChooser.artworkSourceChangedRefreshCandidates"));
        if (
          before.target.parentId !== reviewed.target.parentId ||
          before.target.title !== reviewed.target.title ||
          before.current.url !== reviewed.current.url ||
          before.current.locked !== reviewed.current.locked
        )
          throw new Error(t("artworkChooser.artworkTargetChangedRefreshCandidates"));
        const body = {
          reviewToken: reviewed.candidate.reviewToken,
          expectedSourceRevision: reviewed.sourceRevision,
          ...(reviewed.replaceLocked ? { replaceLocked: true } : {}),
        };
        postAttempted = true;
        const ack = await postArtworkSelection(reviewed.request, body);
        if (
          ack.sourceRevision === reviewed.sourceRevision ||
          ack.selection.id !== reviewed.candidate.id ||
          ack.selection.provider !== reviewed.candidate.provider ||
          ack.target.parentId !== reviewed.target.parentId ||
          ack.target.title !== reviewed.target.title
        )
          throw new Error(t("artworkChooser.artworkAcknowledgementDoesNotConfirm"));
        const confirmed = parseArtworkSelection(
          await api<unknown>(endpoint(reviewed.request, "selection")),
          reviewed.request
        );
        if (
          confirmed.sourceRevision !== ack.sourceRevision ||
          confirmed.current.url !== ack.artworkUrl ||
          confirmed.current.locked !== true ||
          confirmed.target.parentId !== ack.target.parentId ||
          confirmed.target.title !== ack.target.title
        )
          throw new Error(
            t("artworkChooser.savedArtworkCouldNotBe")
          );
        if (!current(captured))
          throw new Error(t("artworkChooser.connectionOrArtworkTargetChanged"));
        onApplied({
          kind: reviewed.request.kind,
          artworkUrl: ack.artworkUrl,
          sourceRevision: ack.sourceRevision,
        });
        return ack;
      });
      setReview(null);
      setReloadNonce((value) => value + 1);
    } catch (error) {
      const status = error instanceof ApiRequestError ? error.status : 0;
      setApplyError(
        status === 409
          ? t("artworkChooser.theArtworkSourceChangedOr")
          : error instanceof Error
            ? error.message
            : t("artworkChooser.artworkWasNotConfirmedRefresh")
      );
      if (
        postAttempted ||
        status === 409 ||
        /administrator|observe mode|connection changed|source changed|target changed|acknowledgement|confirm|expired/iu.test(
          String(error)
        )
      ) {
        setReview(null);
        setReloadNonce((value) => value + 1);
      }
    } finally {
      setApplying(false);
    }
  }

  const ratioClass = kind === "poster" ? "aspect-[2/3]" : "aspect-[16/9]";
  const imageBoxClass = kind === "poster" ? "w-28" : "w-40 sm:w-56";
  const titleForDialog = t("artworkChooser.chooseArtworkFor", { title });

  return (
    <WorkspaceDialog
      open
      onClose={onClose}
      title={titleForDialog}
      width="4xl"
      closeDisabled={applying}
    >
      <div
        aria-label={t("artworkChooser.artworkField")}
        role="tablist"
        className="mb-4 flex gap-1 border-b border-rule"
      >
        {allowedKinds(domain).map((value) => (
          <button
            key={value}
            id={`artwork-tab-${value}`}
            type="button"
            role="tab"
            aria-selected={kind === value}
            aria-controls="artwork-field-panel"
            disabled={busy}
            onClick={() => chooseKind(value)}
            onKeyDown={(event) => {
              const tabs = Array.from(
                event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                  '[role="tab"]'
                ) ?? []
              );
              const index = tabs.indexOf(event.currentTarget);
              const next =
                event.key === "ArrowRight"
                  ? (index + 1) % tabs.length
                  : event.key === "ArrowLeft"
                    ? (index - 1 + tabs.length) % tabs.length
                    : event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? tabs.length - 1
                        : -1;
              if (next >= 0) {
                event.preventDefault();
                tabs[next]?.focus();
                chooseKind(tabs[next]?.id.endsWith("backdrop") ? "backdrop" : "poster");
              }
            }}
            className={`min-h-10 border-b-2 px-3 text-meta font-medium ${kind === value ? "border-accent text-ink" : "border-transparent text-ink-3 hover:text-ink"}`}
          >
            {value === "poster" ? t("artworkChooser.poster") : t("artworkChooser.backdrop")}
          </button>
        ))}
      </div>
      <section id="artwork-field-panel" role="tabpanel" aria-labelledby={`artwork-tab-${kind}`}>
        {domain === "book" && <EmbeddedBookCover workId={identityId} {...{ title }} />}
        {gallery?.current.url ? (
          <div className="mb-4 flex items-center gap-3 border-b border-rule pb-4">
            <div
              className={`${imageBoxClass} ${ratioClass} shrink-0 overflow-hidden bg-interactive`}
            >
              {!imageFailed && (
                <img
                  src={gallery.current.url}
                  alt={t("artworkChooser.currentFor", { kind, title })}
                  className="h-full w-full object-cover"
                  onError={() => setImageFailed(true)}
                />
              )}
            </div>
            <div className="min-w-0 text-meta">
              <p className="font-medium">{t("artworkChooser.currentArtwork")}</p>
              <p className="mt-1 text-ink-3">
                {gallery.current.locked ? t("artworkChooser.manualSelection") : t("artworkChooser.automaticArtwork")}
              </p>
              {imageFailed && (
                <p role="status" className="mt-1 text-danger">{t("artworkChooser.currentImageIsUnavailable")}</p>
              )}
            </div>
          </div>
        ) : (
          <p className="mb-4 border-b border-rule pb-4 text-meta text-ink-3">{t("artworkChooser.noCurrent", { kind })}</p>
        )}
        {gallery?.current.locked && (
          <label className="mb-3 flex min-h-10 items-center gap-2 text-meta">
            <input
              type="checkbox"
              checked={replaceLocked}
              disabled={busy}
              onChange={(event) => {
                setReplaceLocked(event.currentTarget.checked);
                setReview(null);
              }}
            />{t("artworkChooser.replaceTheCurrentManualArtwork")}</label>
        )}
        {loading && (
          <p role="status" className="py-6 text-meta text-ink-3">{t("artworkChooser.loadingArtwork")}</p>
        )}
        {loadError != null && (
          <QueryErrorState
            error={loadError}
            code="ARTWORK_CHOOSER"
            onRetry={() => setReloadNonce((value) => value + 1)}
          />
        )}
        {!loading && !loadError && gallery?.notice && (
          <p role="status" className="mb-3 text-meta text-ink-3">
            {gallery.notice}
          </p>
        )}
        {!loading && !loadError && gallery?.candidates.length === 0 && (
          <p role="status" className="py-5 text-meta text-ink-3">{t("artworkChooser.noArtworkCandidatesAreAvailable")}</p>
        )}
        {!loading && !loadError && gallery && gallery.candidates.length > 0 && (
          <fieldset disabled={busy}>
            <legend className="mb-2 text-meta font-medium">{t("artworkChooser.availableArtwork")}</legend>
            <div
              role="radiogroup"
              aria-label={t("artworkChooser.candidates", { kind })}
              className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4"
            >
              {orderArtworkByLanguage(gallery.candidates, readUiLocale()).map((candidate) => {
                const checked = selected?.id === candidate.id;
                return (
                  <label
                    key={`${candidate.provider}:${candidate.id}`}
                    className={`min-w-0 cursor-pointer border p-2 ${checked ? "border-accent bg-raised" : "border-rule hover:border-rule-strong"} ${candidate.selected ? "cursor-not-allowed opacity-65" : ""}`}
                  >
                    <div className="mb-2 flex items-center gap-2 text-meta">
                      <input
                        type="radio"
                        name={`artwork-${domain}-${identityId}-${kind}`}
                        checked={checked}
                        disabled={candidate.selected || busy}
                        onChange={() => chooseCandidate(candidate)}
                        aria-label={t("residual.value0_artwork_value1_value2_value3_13577a", { value0: candidate.provider === "tmdb" ? "TMDB" : t("artworkChooser.openLibrary"), value1: candidate.width && candidate.height ? `, ${t("artworkChooser.dimensions", { width: candidate.width, height: candidate.height })}` : "", value2: candidate.language ? `, ${candidate.language}` : "", value3: candidate.selected ? t("residual.already_selected_055f30") : "" })}
                      />
                      <span className="truncate font-medium">
                        {candidate.provider === "tmdb" ? t("artworkChooser.tmdb") : t("artworkChooser.openLibrary")}
                      </span>
                    </div>
                    <div className={`${ratioClass} overflow-hidden bg-interactive`}>
                      <img
                        src={candidate.previewUrl}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        className="h-full w-full object-cover"
                      />
                    </div>
                    <div className="mt-2 flex flex-wrap justify-between gap-x-2 text-meta text-ink-3">
                      <span>
                        {candidate.width && candidate.height
                          ? `${candidate.width} x ${candidate.height}`
                          : t("artworkChooser.dimensionsUnavailable")}
                      </span>
                      {candidate.language && <span>{candidate.language}</span>}
                    </div>
                    {isLowResolution(candidate.width) && (
                      <p className="mt-1 inline-flex items-center gap-1 text-meta text-warning">
                        <UiIcon name="photo_size_select_small" className="text-meta" />
                        {t("artworkChooser.lowResolution")}
                      </p>
                    )}
                    {candidate.selected && (
                      <p className="mt-1 text-meta text-ink-3">{t("artworkChooser.alreadySelectedAndLocked")}</p>
                    )}
                  </label>
                );
              })}
            </div>
          </fieldset>
        )}
      </section>
      {applyError && (
        <p role="alert" className="mt-3 text-meta text-danger">
          {applyError}
        </p>
      )}
      {gallery && selected && <ArtworkResultPreview kind={kind} imageUrl={selected.previewUrl} name={title} />}
      {gallery && selected && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-rule pt-3">
          <div className="min-w-0 text-meta text-ink-3">
            <span>{selected.provider === "tmdb" ? t("artworkChooser.tmdb") : t("artworkChooser.openLibrary")}</span>
            {selected.width && selected.height ? (
              <span>
                {" "}
                · {selected.width} x {selected.height}
              </span>
            ) : null}
            {selected.language ? <span> · {selected.language}</span> : null}
            {alreadySelected ? <span>{t("artworkChooser.alreadySelected")}</span> : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              disabled={
                busy ||
                alreadySelected ||
                !canReviewArtworkCandidate(selected, gallery.current.locked, replaceLocked)
              }
              onClick={makeReview}
            >
              <UiIcon name="fact_check" className="mr-1 align-middle" />{t("artworkChooser.reviewSelection")}</Button>
            {review && (
              <Button
                variant="primary"
                disabled={
                  busy ||
                  !access ||
                  alreadySelected ||
                  (gallery.current.locked && !review.replaceLocked)
                }
                onClick={() => void applyReview()}
              >
                <UiIcon name="check" className="mr-1 align-middle" />{t("artworkChooser.applyArtwork")}</Button>
            )}
          </div>
        </div>
      )}
      {review && !access && !busy && (
        <p role="status" className="mt-2 text-meta text-ink-3">{t("artworkChooser.applyRequiresAFreshAdministrator")}</p>
      )}
    </WorkspaceDialog>
  );
}

/**
 * VI104: the chosen artwork as it will look: a poster in a library grid card, a backdrop in a small
 * detail hero with the title over it. Shown before anything is applied; nothing here saves.
 */
function ArtworkResultPreview({ kind, imageUrl, name }: { kind: ArtworkKind; imageUrl: string; name: string }) {
  return (
    <figure className="mt-4 border-t border-rule pt-3">
      <figcaption className="mb-2 text-meta font-medium text-ink-2">{t("vima.artworkPreview.caption")}</figcaption>
      {kind === "poster" ? (
        <div className="w-32">
          <div className="aspect-[2/3] overflow-hidden rounded-poster bg-interactive shadow-e1 ring-1 ring-inset ring-black/12 dark:ring-white/8">
            <img src={imageUrl} alt="" decoding="async" className="h-full w-full object-cover" />
          </div>
          <p className="mt-2 line-clamp-2 px-0.5 text-ui font-medium leading-tight">{name}</p>
        </div>
      ) : (
        <div className="relative aspect-[16/7] w-full max-w-md overflow-hidden rounded-panel bg-interactive">
          <img src={imageUrl} alt="" decoding="async" className="hero-backdrop h-full w-full object-cover object-top opacity-80" />
          <div className="hero-wash-bottom absolute inset-0 bg-gradient-to-t from-canvas from-5% via-canvas/35 via-45% to-transparent" />
          <p className="absolute inset-x-3 bottom-2 line-clamp-2 text-title font-bold text-ink [text-wrap:balance]">{name}</p>
        </div>
      )}
    </figure>
  );
}
