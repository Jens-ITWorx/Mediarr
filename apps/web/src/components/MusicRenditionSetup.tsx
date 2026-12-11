import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useMutation, useQuery } from "@tanstack/react-query";
import { z } from "zod";
import type { MusicRenditionSetupPreview } from "@mediarr/contracts";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import {
  musicRenditionSetupPath,
  parseRenditionSetupAlbum,
  parseRenditionSetupPreview,
  reviewedRenditionSetupChange,
} from "../lib/music-rendition-setup.js";
import {
  musicRepresentationTarget,
  parseMusicRepresentationReadiness,
} from "../lib/music-representation-readiness.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";

const subscribe = (listener: () => void) => onlineManager.subscribe(listener);
type Submission = Readonly<{
  saved: MusicRenditionSetupPreview;
  actorId: string;
  generation: number;
}>;
const profilesSchema = z
  .object({
    profiles: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            name: z.string().min(1).max(80),
            domain: z.literal("music"),
          })
          .passthrough()
      )
      .max(512),
  })
  .strict();

export function MusicRenditionSetup({
  albumId,
  onPrepared,
}: {
  albumId: string;
  onPrepared: () => Promise<unknown>;
}) {
  const session = useSession();
  const [open, setOpen] = useState(false),
    [profileId, setProfileId] = useState("");
  const [pending, setPending] = useState(0);
  const busy = pending > 0;
  const album = useQuery({
    queryKey: ["music-setup-edition", albumId],
    enabled: open,
    retry: false,
    staleTime: 0,
    queryFn: async ({ signal }) =>
      parseRenditionSetupAlbum(await api<unknown>(`/music/albums/${albumId}`, { signal }), albumId),
  });
  const profiles = useQuery({
    queryKey: ["music-setup-profiles"],
    enabled: open,
    retry: false,
    staleTime: 0,
    queryFn: async ({ signal }) =>
      profilesSchema.parse(await api<unknown>("/representation-profiles?domain=music", { signal }))
        .profiles,
  });
  if (session.data?.user.role !== "admin") return null;
  if (!open)
    return (
      <Button variant="secondary" onClick={() => setOpen(true)}>
        <UiIcon name="settings" />{t("musicRenditionSetup.prepareSetup")}</Button>
    );
  const current =
    album.isSuccess && !album.isFetching && profiles.isSuccess && !profiles.isFetching;
  return (
    <fieldset className="mt-3 min-w-0 border-t border-rule pt-3">
      <legend className="text-ui font-medium text-ink">{t("musicRenditionSetup.prepareRepresentations")}</legend>
      {(album.isPending || profiles.isPending || album.isFetching || profiles.isFetching) && (
        <p role="status" className="py-2">{t("musicRenditionSetup.loadingSetup")}</p>
      )}
      {(album.isError || profiles.isError) && (
        <div role="alert" className="py-2 text-danger">{t("musicRenditionSetup.setupCouldNotBeVerified")}
          <Button
            variant="ghost"
            onClick={() => {
              void album.refetch();
              void profiles.refetch();
            }}
          >
            <UiIcon name="refresh" />{t("musicRenditionSetup.retry")}</Button>
        </div>
      )}
      {current && (
        <>
          <p className="my-2 break-words">{t("musicRenditionSetup.edition", { name: album.data.name ?? t("residual.selected_edition_71d86b") })}</p>
          <label className="block text-ink" htmlFor={`music-setup-profile-${albumId}`}>{t("musicRenditionSetup.profile")}</label>
          <select
            id={`music-setup-profile-${albumId}`}
            value={profileId}
            disabled={busy}
            onChange={(event) => setProfileId(event.target.value)}
            className="my-2 w-full min-w-0 rounded-control border border-rule bg-raised px-2 py-2 text-ink"
          >
            <option value="">{t("musicRenditionSetup.selectProfile")}</option>
            {profiles.data.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </select>
          {profiles.data.length === 0 && <p role="status">{t("musicRenditionSetup.noMusicProfilesAvailable")}</p>}
          {profileId && profiles.data.some((profile) => profile.id === profileId) && (
            <SetupReview
              key={`${album.data.id}:${profileId}`}
              albumId={albumId}
              editionId={album.data.id}
              profileId={profileId}
              onPrepared={onPrepared}
              onBusy={(value) => setPending((count) => Math.max(0, count + (value ? 1 : -1)))}
            />
          )}
        </>
      )}
      <Button
        variant="ghost"
        disabled={busy}
        onClick={() => {
          setOpen(false);
          setProfileId("");
        }}
      >{t("musicRenditionSetup.cancel")}</Button>
    </fieldset>
  );
}

function SetupReview({
  albumId,
  editionId,
  profileId,
  onPrepared,
  onBusy,
}: {
  albumId: string;
  editionId: string;
  profileId: string;
  onPrepared: () => Promise<unknown>;
  onBusy: (value: boolean) => void;
}) {
  const session = useSession(),
    online = useSyncExternalStore(
      subscribe,
      () => onlineManager.isOnline(),
      () => true
    );
  const alive = useRef(true),
    locked = useRef(false),
    running = useRef(false),
    epoch = useRef(0);
  const submitted = useRef<Submission | null>(null);
  const live = useRef(session);
  live.current = session;
  const actorScope = `${albumId}:${editionId}:${profileId}:${session.data?.user.id ?? ""}:${session.data?.user.role ?? ""}:${session.isError}`;
  const scope = useRef(actorScope);
  if (scope.current !== actorScope) {
    scope.current = actorScope;
    epoch.current++;
  }
  const [notice, setNotice] = useState<string | null>(null),
    [uncertain, setUncertain] = useState(false),
    [inFlight, setInFlight] = useState(false);
  useEffect(() => {
    alive.current = true;
    const unsubscribe = onlineManager.subscribe(() => {
      epoch.current++;
    });
    return () => {
      alive.current = false;
      epoch.current++;
      unsubscribe();
    };
  }, []);
  const path = musicRenditionSetupPath(albumId);
  const preview = useQuery({
    queryKey: [
      "music-rendition-setup",
      albumId,
      editionId,
      profileId,
      session.data?.user.id,
      session.data?.user.role,
    ],
    networkMode: "always",
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: async ({ signal }) =>
      parseRenditionSetupPreview(
        await api<unknown>(`${path}?${new URLSearchParams({ editionId, profileId })}`, { signal }),
        albumId,
        editionId,
        profileId
      ),
  });
  const current =
    online && !session.isError && preview.isSuccess && preview.fetchStatus === "idle"
      ? preview.data
      : null;
  const save = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (ticket: Submission) => {
      if (running.current || !locked.current || submitted.current !== ticket) return;
      running.current = true;
      const { saved, actorId, generation } = ticket;
      let sent = false;
      try {
        const guard = () => {
          if (
            !alive.current ||
            epoch.current !== generation ||
            !onlineManager.isOnline() ||
            live.current.isError ||
            live.current.data?.user.id !== actorId ||
            live.current.data.user.role !== "admin"
          )
            throw new Error(t("musicRenditionSetup.accessOrConnectionChanged"));
        };
        const checkActor = async () => {
          guard();
          const actor = await session.refetch();
          guard();
          if (
            !actor.isSuccess ||
            actor.isError ||
            actor.data?.user.id !== actorId ||
            actor.data.user.role !== "admin"
          )
            throw new Error(t("musicRenditionSetup.accessChanged"));
        };
        await checkActor();
        const refreshed = await preview.refetch();
        guard();
        if (!refreshed.isSuccess || refreshed.isError || !refreshed.data)
          throw new Error(t("musicRenditionSetup.evidenceChanged"));
        const body = reviewedRenditionSetupChange(saved, refreshed.data);
        await checkActor();
        guard();
        sent = true;
        const result = parseMusicRepresentationReadiness(
          await api<unknown>(path, { method: "POST", body: JSON.stringify(body) }),
          albumId
        );
        if (
          result.editionId !== editionId ||
          result.status !== "prepared" ||
          result.slots.length !== saved.slots.length ||
          saved.slots.some(
            (slot) =>
              !result.slots.some(
                (row) =>
                  row.key === slot.key &&
                  row.root?.id === slot.root.id &&
                  row.profile?.id === profileId &&
                  JSON.stringify(row.target) === JSON.stringify(slot.target)
              )
          )
        )
          throw new Error(t("musicRenditionSetup.acknowledgementChanged"));
        if (
          alive.current &&
          live.current.data?.user.id === actorId &&
          live.current.data.user.role === "admin"
        )
          setNotice(t("residual.representations_prepared_dad5cb"));
      } catch {
        if (alive.current) {
          setNotice(
            sent
              ? t("residual.preparation_could_not_be_confirmed_refresh_represent_ff44b3")
              : t("residual.setup_or_access_changed_review_the_current_values_be_a56ad4")
          );
          setUncertain(sent);
        }
      } finally {
        if (sent && alive.current && onlineManager.isOnline())
          await onPrepared().catch(() => undefined);
        locked.current = false;
        running.current = false;
        submitted.current = null;
        setInFlight(false);
        onBusy(false);
      }
    },
  });
  const beginPrepare = () => {
    if (
      locked.current ||
      !current?.access.canPrepare ||
      uncertain ||
      !onlineManager.isOnline() ||
      session.isError ||
      session.data?.user.role !== "admin"
    )
      return;
    locked.current = true;
    const ticket: Submission = {
      saved: structuredClone(current),
      actorId: session.data.user.id,
      generation: epoch.current,
    };
    submitted.current = ticket;
    setInFlight(true);
    onBusy(true);
    save.mutate(ticket);
  };
  return (
    <div className="min-w-0 py-2">
      {(preview.isPending || preview.isFetching) && <p role="status">{t("musicRenditionSetup.checkingSetup")}</p>}
      {(!online || preview.isError) && (
        <p role="alert" className="text-danger">{t("musicRenditionSetup.setupCouldNotBeVerified2")}</p>
      )}
      {current && (
        <>
          <dl className="divide-y divide-rule">
            {current.slots.map((slot) => (
              <div key={slot.key} className="py-2 [overflow-wrap:anywhere]">
                <dt className="font-medium text-ink">
                  {slot.label}
                  {slot.required ? t("musicRenditionSetup.required") : ""}
                </dt>
                <dd>
                  {musicRepresentationTarget(slot.target)} / {slot.root.label}
                </dd>
                <dd className="mt-1 text-ink-3">{t("musicRenditionSetup.minimum", { minFormatTier: slot.policy.minFormatTier, scopeType: slot.provenance.minFormatTier.scopeType })}</dd>
              </div>
            ))}
          </dl>
          {!current.access.canPrepare && (
            <p role="status" className="py-2">
              {current.access.reason ?? t("musicRenditionSetup.preparationIsUnavailable")}
            </p>
          )}
        </>
      )}
      {notice && (
        <p role="status" className="my-2 break-words">
          {notice}
        </p>
      )}
      <div className="flex flex-wrap gap-2 py-2">
        <Button
          variant="primary"
          disabled={
            !current?.access.canPrepare ||
            !online ||
            session.data?.user.role !== "admin" ||
            inFlight ||
            uncertain
          }
          onClick={beginPrepare}
        >
          <UiIcon name="check" />
          {inFlight ? t("musicRenditionSetup.preparing") : t("musicRenditionSetup.prepare")}
        </Button>
        <Button
          variant="ghost"
          disabled={inFlight || !online || preview.isFetching}
          onClick={async () => {
            if (locked.current || !onlineManager.isOnline()) return;
            await onPrepared();
            await preview.refetch();
          }}
        >
          <UiIcon name="refresh" />{t("musicRenditionSetup.refreshSetup")}</Button>
      </div>
    </div>
  );
}
