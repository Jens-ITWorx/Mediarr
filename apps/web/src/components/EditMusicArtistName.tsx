import { DirtyFormActions } from "./DirtyFormActions.js";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useMutation, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";

const nameSchema = z
  .string()
  .min(1)
  .max(1000)
  .refine((value) => !!value.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
const snapshotSchema = z.object({
  artistId: z.string().uuid(),
  name: nameSchema,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  albumCount: z.number().int().min(0).max(256),
  field: z
    .object({
      value: nameSchema,
      sourceProvider: z.string().min(1).max(256),
      sourceId: z.string().max(1024).nullable(),
      fetchedAt: z.string().max(64),
      confidence: z.number().min(0).max(1),
      locked: z.boolean(),
      stale: z.boolean(),
    })
    .nullable(),
  access: z.object({ canEdit: z.boolean(), reason: z.string().nullable() }),
});
type Snapshot = z.infer<typeof snapshotSchema>;
type Evidence = { scope: string; generation: number; connection: number };
type Review = Snapshot & Evidence & { runtimeNormal: boolean };

export function EditMusicArtistName({
  artistId,
  artistName,
  disabled = false,
  detailReady,
  onBusyChange,
}: {
  artistId: string;
  artistName: string;
  disabled?: boolean;
  detailReady?: () => boolean;
  onBusyChange?: (busy: boolean) => void;
}) {
  const session = useSession();
  const qc = useQueryClient();
  const online = useSyncExternalStore(
    (listener) => onlineManager.subscribe(listener),
    () => onlineManager.isOnline(),
    () => true
  );
  const scope = JSON.stringify([
    artistId,
    artistName,
    session.data?.user.id,
    session.data?.user.role,
  ]);
  const live = useRef({
    scope,
    generation: 0,
    connection: 0,
    alive: true,
    disabled,
    detailReady,
    onBusyChange,
    sessionValid: session.isSuccess && !session.isError && session.data !== null,
  });
  if (live.current.scope !== scope) {
    live.current.scope = scope;
    live.current.generation++;
  }
  live.current.disabled = disabled;
  live.current.detailReady = detailReady;
  live.current.onBusyChange = onBusyChange;
  live.current.sessionValid = session.isSuccess && !session.isError && session.data !== null;
  const [open, setOpen] = useState(false),
    [review, setReview] = useState<Review | null>(null),
    [draft, setDraft] = useState(artistName),
    [notice, setNotice] = useState<string | null>(null);
  const pending = useRef(false),
    input = useRef<HTMLInputElement>(null),
    opener = useRef<HTMLButtonElement>(null);
  const dirty = useRef(false);
  const draftArtist = useRef(artistId);
  useEffect(() => {
    setReview(null);
    if (draftArtist.current !== artistId) {
      draftArtist.current = artistId;
      dirty.current = false;
      setDraft(artistName);
    } else if (!dirty.current) setDraft(artistName);
  }, [artistId, artistName]);
  useEffect(() => {
    live.current.alive = true;
    const unsubscribe = onlineManager.subscribe((connected) => {
      if (!connected) {
        live.current.connection++;
        setReview(null);
      }
    });
    return () => {
      live.current.alive = false;
      live.current.generation++;
      unsubscribe();
      live.current.onBusyChange?.(false);
    };
  }, []);
  function sameScope(value: Evidence) {
    return (
      live.current.alive &&
      live.current.scope === value.scope &&
      live.current.generation === value.generation
    );
  }
  function current(value: Evidence) {
    return (
      sameScope(value) &&
      onlineManager.isOnline() &&
      live.current.connection === value.connection &&
      live.current.sessionValid &&
      !live.current.disabled &&
      (!live.current.detailReady || live.current.detailReady())
    );
  }
  const path = `/music/artists/${artistId}/name`;
  async function runtimeNormal() {
    const [mode, observe] = await Promise.all([
      api<{ semantics?: { mode?: unknown } }>("/operations/mode"),
      api<{ observe?: unknown }>("/operations/observe"),
    ]);
    return mode?.semantics?.mode === "normal" && observe?.observe === false;
  }
  const load = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (evidence: Evidence) => {
      if (!current(evidence)) throw new Error(t("editMusicArtistName.currentConnectionAndArtistDetail"));
      const [raw, normal] = await Promise.all([api<unknown>(path), runtimeNormal()]);
      const parsed = snapshotSchema.safeParse(raw);
      if (
        !current(evidence) ||
        !parsed.success ||
        parsed.data.artistId !== artistId ||
        parsed.data.name !== artistName
      )
        throw new Error(t("editMusicArtistName.artistReviewChangedOrCould"));
      return { ...parsed.data, ...evidence, runtimeNormal: normal };
    },
    onSuccess: (value) => {
      if (!current(value)) return;
      setReview(value);
      if (!dirty.current) setDraft(value.name);
      setNotice(null);
      requestAnimationFrame(() => input.current?.focus());
    },
    onError: (error, evidence) => {
      if (!sameScope(evidence)) return;
      setReview(null);
      setNotice(error instanceof Error ? error.message : t("residual.artist_review_unavailable_0bc96b"));
    },
  });
  const save = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (value: { review: Review; action: "save" | "unlock"; name: string }) => {
      const evidence = value.review,
        actorId = session.data?.user.id;
      if (
        pending.current ||
        !current(evidence) ||
        !evidence.access.canEdit ||
        !evidence.runtimeNormal ||
        !session.isSuccess ||
        session.data?.user.role !== "admin" ||
        review !== evidence
      )
        throw new Error(t("editMusicArtistName.currentAdministratorReviewRequiredNo"));
      if (value.action === "save" && !nameSchema.safeParse(value.name).success)
        throw new Error(t("editMusicArtistName.artistNameMustContain1"));
      pending.current = true;
      live.current.onBusyChange?.(true);
      try {
        const fresh = await session.refetch();
        if (
          !current(evidence) ||
          !fresh.isSuccess ||
          fresh.isError ||
          fresh.data?.user.id !== actorId ||
          fresh.data?.user.role !== "admin"
        )
          throw new Error(t("editMusicArtistName.administratorOrConnectionChangedNo"));
        const normal = await runtimeNormal();
        if (!current(evidence) || !normal)
          throw new Error(t("editMusicArtistName.currentNormalModeRequiredNo"));
        const freshReview = snapshotSchema.safeParse(await api<unknown>(path));
        if (
          !current(evidence) ||
          !freshReview.success ||
          freshReview.data.artistId !== artistId ||
          !freshReview.data.access.canEdit ||
          freshReview.data.revision !== evidence.revision
        )
          throw new Error(t("editMusicArtistName.artistNameReviewChangedReload"));
        const body =
          value.action === "save"
            ? { action: value.action, expectedRevision: evidence.revision, name: value.name.trim() }
            : { action: value.action, expectedRevision: evidence.revision };
        const raw = await api<unknown>(path, { method: "PUT", body: JSON.stringify(body) });
        const ack = snapshotSchema.safeParse(raw);
        if (
          !ack.success ||
          ack.data.artistId !== artistId ||
          !ack.data.field ||
          (value.action === "save" &&
            (ack.data.name !== value.name.trim() ||
              ack.data.field.value !== value.name.trim() ||
              ack.data.field.sourceProvider !== "manual" ||
              ack.data.field.locked !== true)) ||
          (value.action === "unlock" &&
            (ack.data.name !== evidence.name || ack.data.field.locked !== false))
        )
          throw new Error(
            t("editMusicArtistName.unverifiedNameAcknowledgementReloadArtis")
          );
        if (!sameScope(evidence))
          throw new Error(t("editMusicArtistName.artistContextChangedReloadIts"));
        return {
          ...ack.data,
          scope: evidence.scope,
          generation: evidence.generation,
          connection: evidence.connection,
          action: value.action,
        };
      } finally {
        pending.current = false;
        live.current.onBusyChange?.(false);
      }
    },
    onSuccess: (value) => {
      if (!sameScope(value)) return;
      setReview(null);
      setNotice(value.action === "save" ? t("residual.artist_name_saved_460f5a") : t("residual.name_evidence_unlocked_722645"));
      const offline = onlineManager.isOnline() ? {} : { refetchType: "none" as const };
      void qc.invalidateQueries({ queryKey: ["artist", artistId], ...offline });
      void qc.invalidateQueries({ queryKey: ["music"], ...offline });
      void qc.invalidateQueries({ queryKey: ["media-history", `artist:${artistId}`], ...offline });
    },
    onError: (error, value) => {
      if (!sameScope(value.review)) return;
      setReview(null);
      setNotice(
        error instanceof Error ? error.message : t("residual.name_was_not_verified_reload_current_details_e265d4")
      );
    },
  });
  const active = review && current(review) ? review : null;
  const busy = load.isPending || save.isPending;
  function reload() {
    live.current.generation++;
    setReview(null);
    load.mutate({ ...live.current });
  }
  function close() {
    if (busy) return;
    live.current.generation++;
    setOpen(false);
    setReview(null);
    setNotice(null);
    requestAnimationFrame(() => opener.current?.focus());
  }
  return (
    <div className="mt-3 min-w-0">
      {!open ? (
        <Button
          ref={opener}
          variant="secondary"
          disabled={disabled || !online}
          title={t("editMusicArtistName.editArtistName")}
          onClick={() => {
            dirty.current = false;
            setDraft(artistName);
            setOpen(true);
            setNotice(null);
            reload();
          }}
        >
          <UiIcon name="edit" />{t("editMusicArtistName.editName")}</Button>
      ) : (
        <section aria-label={t("editMusicArtistName.editArtistName")} className="min-w-0 border-t border-rule py-4">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-base font-semibold">{t("editMusicArtistName.artistName")}</h2>
            <Button
              variant="ghost"
              title={t("editMusicArtistName.closeNameEditor")}
              aria-label={t("editMusicArtistName.closeNameEditor")}
              disabled={busy}
              onClick={close}
            >
              <UiIcon name="close" />
            </Button>
          </div>
          {!online && (
            <p role="status" className="mt-2 text-sm text-ink">{t("editMusicArtistName.offlineReloadTheReviewAfter")}</p>
          )}
          {notice && (
            <p role="status" className="mt-2 break-words text-sm">
              {notice}
            </p>
          )}
          {active ? (
            <form
              className="mt-3 max-w-xl"
              onSubmit={(event) => {
                event.preventDefault();
                if (!busy) save.mutate({ review: active, action: "save", name: draft });
              }}
            >
              <label className="block text-sm" htmlFor={`artist-name-${artistId}`}>{t("editMusicArtistName.name")}</label>
              <input
                ref={input}
                id={`artist-name-${artistId}`}
                value={draft}
                maxLength={1000}
                className="mt-1 w-full min-w-0 rounded-control border border-rule bg-base px-3 py-2 text-sm"
                disabled={busy || !active.access.canEdit || !active.runtimeNormal}
                onChange={(event) => {
                  dirty.current = true;
                  setDraft(event.target.value);
                }}
              />
              <p className="mt-2 break-words text-xs text-ink-3">
                {t("editMusicArtistName.albums", { value: active.field
                  ? `${active.field.sourceProvider} · ${active.field.locked ? t("residual.locked_a424e3") : t("residual.unlocked_531c7b")}`
                  : t("residual.no_name_provenance_593320"), albumCount: active.albumCount })}</p>
              {(!active.access.canEdit || !active.runtimeNormal) && (
                <p role="status" className="mt-2 text-sm text-ink">
                  {active.access.reason ?? t("editMusicArtistName.currentNormalModeRequired")}
                </p>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                <DirtyFormActions dirty={draft !== active.name} revision={draft} busy={busy} label={t("editMusicArtistName.editArtistName")} onCancel={close} className="flex flex-wrap gap-2"><Button
                  type="submit"
                  disabled={
                    busy ||
                    !active.access.canEdit ||
                    !active.runtimeNormal ||
                    !nameSchema.safeParse(draft).success ||
                    session.data?.user.role !== "admin"
                  }
                >
                  <UiIcon name="save" />{t("editMusicArtistName.saveName")}</Button></DirtyFormActions>
                {active.field?.locked && (
                  <Button
                    variant="secondary"
                    disabled={
                      busy ||
                      !active.access.canEdit ||
                      !active.runtimeNormal ||
                      session.data?.user.role !== "admin"
                    }
                    onClick={() =>
                      save.mutate({ review: active, action: "unlock", name: active.name })
                    }
                  >
                    <UiIcon name="lock_open" />{t("editMusicArtistName.unlockEvidence")}</Button>
                )}
              </div>
            </form>
          ) : (
            <Button
              variant="secondary"
              className="mt-3"
              disabled={busy || !online || disabled}
              onClick={reload}
            >
              <UiIcon name="refresh" /> {busy ? t("editMusicArtistName.loading") : t("editMusicArtistName.reloadReview")}
            </Button>
          )}
        </section>
      )}
    </div>
  );
}
