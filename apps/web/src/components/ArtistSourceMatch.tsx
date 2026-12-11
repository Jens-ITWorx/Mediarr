import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Button, QueryErrorState } from "./ui/index.js";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
type Hit = {
  mbid: string;
  name: string;
  country: string | null;
  type: string | null;
  disambiguation: string | null;
  artistId: string | null;
};
type Preview = {
  artistId: string;
  localName: string;
  localAlbums: string[];
  source: Hit & { releaseGroups: string[] };
  fingerprint: string;
  alreadyLinked: boolean;
};
type Evidence = { scope: string; scopeEpoch: number; connectivity: number };

export function ArtistSourceMatch({
  artistId,
  artistName,
}: {
  artistId: string;
  artistName: string;
}) {
  const session = useSession();
  const online = useSyncExternalStore(
    (listener) => onlineManager.subscribe(listener),
    () => onlineManager.isOnline(),
    () => onlineManager.isOnline()
  );
  const scope = JSON.stringify([
    artistId,
    artistName,
    session.data?.user.id,
    session.data?.user.role,
  ]);
  const live = useRef({ scope, scopeEpoch: 0, connectivity: 0, alive: true });
  if (live.current.scope !== scope) {
    live.current.scope = scope;
    live.current.scopeEpoch++;
  }
  const qc = useQueryClient(),
    [query, setQuery] = useState(artistName),
    [confirmed, setConfirmed] = useState(false);
  useEffect(() => {
    live.current.alive = true;
    const unsubscribe = onlineManager.subscribe((connected) => {
      if (!connected) {
        live.current.connectivity++;
        setConfirmed(false);
      }
    });
    return () => {
      live.current.alive = false;
      live.current.scopeEpoch++;
      unsubscribe();
    };
  }, []);
  useEffect(() => {
    setQuery(artistName);
    setConfirmed(false);
  }, [artistId, artistName]);
  const admin = session.isSuccess && !session.isError && session.data?.user.role === "admin";
  function sameScope(evidence: Pick<Evidence, "scope" | "scopeEpoch">) {
    return (
      live.current.alive &&
      live.current.scope === evidence.scope &&
      live.current.scopeEpoch === evidence.scopeEpoch
    );
  }
  function current(evidence: Evidence) {
    return (
      sameScope(evidence) &&
      onlineManager.isOnline() &&
      live.current.connectivity === evidence.connectivity
    );
  }
  const search = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async () => {
      const evidence = { ...live.current },
        text = query.trim();
      if (!current(evidence)) throw new Error(t("artistSourceMatch.currentConnectionRequiredToSearch"));
      const result = await api<{ results: Hit[] }>(
        `/music/search/artists?q=${encodeURIComponent(text)}&limit=10`
      );
      if (!current(evidence)) throw new Error(t("artistSourceMatch.connectionOrArtistChangedSearch"));
      return { ...result, ...evidence, query: text };
    },
  });
  const preview = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (mbid: string) => {
      const evidence = { ...live.current };
      if (!current(evidence)) throw new Error(t("artistSourceMatch.currentConnectionRequiredToReview"));
      const result = await api<Preview>(
        `/music/artists/${artistId}/source-match?mbid=${encodeURIComponent(mbid)}`
      );
      if (!current(evidence) || result.artistId !== artistId || result.source.mbid !== mbid)
        throw new Error(t("artistSourceMatch.connectionOrSelectedArtistChanged"));
      return { ...result, ...evidence };
    },
    onSuccess: () => setConfirmed(false),
  });
  const apply = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (review: Preview & Evidence) => {
      if (!admin || !confirmed || !current(review) || preview.data !== review)
        throw new Error(t("artistSourceMatch.currentAdministratorConfirmationRequired"));
      const actorId = session.data?.user.id;
      const fresh = await session.refetch();
      if (
        !current(review) ||
        !fresh.isSuccess ||
        fresh.isError ||
        fresh.data?.user.role !== "admin" ||
        fresh.data.user.id !== actorId
      )
        throw new Error(t("artistSourceMatch.administratorOrConnectionChangedReview"));
      const result = await api<{ linked: boolean; alreadyLinked: boolean; artistId: string }>(
        `/music/artists/${artistId}/source-link`,
        {
          method: "POST",
          body: JSON.stringify({
            mbid: review.source.mbid,
            fingerprint: review.fingerprint,
            confirm: true,
          }),
        }
      );
      if (
        result?.linked !== true ||
        result.artistId !== artistId ||
        typeof result.alreadyLinked !== "boolean"
      )
        throw new Error(t("artistSourceMatch.unverifiedArtistLinkAcknowledgementReloa"));
      if (!sameScope(review)) throw new Error(t("artistSourceMatch.artistContextChangedReloadArtist"));
      return { ...result, scope: review.scope, scopeEpoch: review.scopeEpoch };
    },
    onError: (_error, review) => {
      if (!sameScope(review)) return;
      setConfirmed(false);
      preview.reset();
    },
    onSuccess: (result) => {
      if (!sameScope(result)) return;
      setConfirmed(false);
      const offline = onlineManager.isOnline() ? {} : { refetchType: "none" as const };
      void qc.invalidateQueries({ queryKey: ["artist", artistId], ...offline });
      void qc.invalidateQueries({ queryKey: ["artist-catalog-status", artistId], ...offline });
    },
  });
  const currentSearch =
    search.data && current(search.data) && search.data.query === query.trim() ? search.data : null;
  const currentPreview = preview.data && current(preview.data) ? preview.data : null;
  const linked = apply.data && sameScope(apply.data);
  const busy = search.isPending || preview.isPending || apply.isPending;
  return (
    <div className="mt-3 border border-rule p-3">
      <h3 className="text-ui font-semibold">{t("artistSourceMatch.linkThisExistingArtistTo")}</h3>
      {!online && (
        <p role="status" className="mt-1 text-meta">{t("artistSourceMatch.connectionLostReviewTheArtist")}</p>
      )}
      <form
        className="mt-3 flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          preview.reset();
          apply.reset();
          setConfirmed(false);
          if (online && admin) search.mutate();
        }}
      >
        <label className="min-w-0 flex-1 text-meta">{t("artistSourceMatch.artistName")}<input
            className="mt-1 block w-full rounded-control border border-rule bg-interactive px-3 py-2"
            value={query}
            maxLength={120}
            disabled={busy}
            onChange={(e) => {
              setQuery(e.target.value);
              search.reset();
              preview.reset();
              apply.reset();
              setConfirmed(false);
            }}
          />
        </label>
        <Button
          type="submit"
          variant="secondary"
          disabled={!online || !admin || busy || query.trim().length < 2}
        >
          {search.isPending ? t("artistSourceMatch.searching") : t("artistSourceMatch.findArtistMatches")}
        </Button>
      </form>
      {search.isError && (
        <QueryErrorState
          error={search.error}
          onRetry={() => search.mutate()}
          code="ARTIST_MATCH_SEARCH"
        />
      )}
      {currentSearch?.results.length === 0 && (
        <p role="status" className="mt-2 text-meta">{t("artistSourceMatch.noArtistMatchesFoundTry")}</p>
      )}
      {currentSearch && (
        <ul className="mt-2 divide-y divide-rule">
          {currentSearch.results.map((hit) => (
            <li
              key={hit.mbid}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-meta"
            >
              <div className="min-w-0">
                <p className="font-medium">{hit.name}</p>
                <p className="text-ink-3">
                  {[hit.type, hit.country, hit.disambiguation].filter(Boolean).join(" / ") ||
                    t("artistSourceMatch.noDisambiguationSupplied")}
                </p>
                {hit.artistId && hit.artistId !== artistId && (
                  <p className="text-warning">{t("artistSourceMatch.alreadyLinkedToAnotherLibrary")}</p>
                )}
              </div>
              <Button
                variant="ghost"
                disabled={
                  !online || !admin || busy || Boolean(hit.artistId && hit.artistId !== artistId)
                }
                onClick={() => {
                  apply.reset();
                  setConfirmed(false);
                  preview.mutate(hit.mbid);
                }}
              >{t("artistSourceMatch.review", { name: hit.name })}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {preview.isPending && (
        <p role="status" className="mt-2 text-meta">{t("artistSourceMatch.loadingTheSelectedIdentity")}</p>
      )}
      {preview.isError && (
        <QueryErrorState
          error={preview.error}
          onRetry={() => preview.reset()}
          code="ARTIST_MATCH_PREVIEW"
        />
      )}
      {currentPreview && !preview.isPending && !preview.isError && (
        <div className="mt-3 border-l-2 border-accent pl-3 text-meta">
          <p className="font-semibold">{t("artistSourceMatch.linkTo", { localName: currentPreview.localName, name: currentPreview.source.name })}
          </p>
          <p className="mt-1 text-ink-3">
            {[
              currentPreview.source.type,
              currentPreview.source.country,
              currentPreview.source.disambiguation,
            ]
              .filter(Boolean)
              .join(" / ")}
          </p>
          <a
            className="mt-1 inline-block break-all text-accent underline"
            href={`https://musicbrainz.org/artist/${currentPreview.source.mbid}`}
            target="_blank"
            rel="noreferrer"
          >{t("artistSourceMatch.viewSelectedMusicbrainzArtist")}</a>
          <div className="mt-2 grid gap-3 sm:grid-cols-2">
            <div>
              <p className="font-medium">{t("artistSourceMatch.yourReleasesSample")}</p>
              <p className="text-ink-3">
                {currentPreview.localAlbums.join(", ") || t("artistSourceMatch.noLocalAlbums")}
              </p>
            </div>
            <div>
              <p className="font-medium">{t("artistSourceMatch.musicbrainzReleasesSample")}</p>
              <p className="text-ink-3">
                {currentPreview.source.releaseGroups.join(", ") || t("artistSourceMatch.noSampleReleasesSupplied")}
              </p>
            </div>
          </div>
          <label className="mt-3 flex items-start gap-2">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={!online || !admin || apply.isPending}
              onChange={(e) => setConfirmed(e.target.checked)}
            />{t("artistSourceMatch.iReviewedTheIdentityAnd")}</label>
          <Button
            className="mt-2"
            disabled={!online || !admin || !confirmed || busy || !!linked}
            onClick={() => {
              if (confirmed && currentPreview) apply.mutate(currentPreview);
            }}
          >
            {apply.isPending ? t("artistSourceMatch.linkingArtist") : t("artistSourceMatch.linkReviewedArtist")}
          </Button>
        </div>
      )}
      {apply.isError && (
        <QueryErrorState
          error={apply.error}
          onRetry={() => {
            apply.reset();
            preview.reset();
            setConfirmed(false);
          }}
          code="ARTIST_SOURCE_LINK"
        />
      )}
      {linked && (
        <p role="status" className="mt-2 text-meta">{t("artistSourceMatch.artistLinkedReloadingTheArtist")}</p>
      )}
    </div>
  );
}
