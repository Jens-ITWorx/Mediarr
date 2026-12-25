import { useId } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { useSession } from "../auth.js";
import { ChoiceInput, QueryErrorState, Toggle } from "./ui/index.js";
import { t } from "../i18n/messages.js";

const PRIMARY = ["Album", "EP", "Single", "Broadcast", "Other"] as const;
const SECONDARY = [
  "Compilation",
  "Soundtrack",
  "Spokenword",
  "Interview",
  "Audiobook",
  "Audio drama",
  "Live",
  "Remix",
  "DJ-mix",
  "Mixtape/Street",
  "Demo",
  "Field recording",
] as const;
type Types = { primary: string[]; secondary: string[] };

/** Lidarr "Monitor new items": add new MusicBrainz releases of this artist automatically. */
export function ArtistFollowSetting({ artistId, linked }: { artistId: string; linked: boolean }) {
  const id = useId();
  const qc = useQueryClient();
  const admin = useSession().data?.user.role === "admin";
  // The flag rides on the catalog status the panel already polls.
  const follow = useQuery({
    queryKey: ["artist-catalog-status", artistId],
    queryFn: () => api<{ followed?: boolean; activeGenerationId?: string | null; current?: { id: string } | null }>(`/music/artists/${artistId}/catalog/status`),
  });
  const types = useQuery({
    queryKey: ["music-follow-types"],
    queryFn: () => api<Types>("/music/follow/release-types"),
    enabled: follow.data?.followed === true,
  });
  const save = useMutation({
    mutationFn: (followed: boolean) =>
      api<{ followed: boolean; baseline: string | null }>(`/music/artists/${artistId}/follow`, {
        method: "PUT",
        body: JSON.stringify({ followed }),
      }).then(result => ({ ...result, previousGeneration: follow.data?.current?.id })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["artist-catalog-status", artistId] });
    },
  });
  const saveTypes = useMutation({
    mutationFn: (next: Types) =>
      api<Types>("/music/follow/release-types", { method: "PUT", body: JSON.stringify(next) }),
    onSuccess: (next) => qc.setQueryData(["music-follow-types"], next),
  });
  const toggleType = (kind: keyof Types, name: string, on: boolean) => {
    if (!types.data) return;
    const list = types.data[kind].filter((entry) => entry !== name);
    saveTypes.mutate({ ...types.data, [kind]: on ? [...list, name] : list });
  };
  if (follow.isError)
    return <QueryErrorState error={follow.error} onRetry={() => void follow.refetch()} code="ARTIST_FOLLOW" />;
  const followed = follow.data?.followed === true;
  return (
    <div className="mt-3">
      <Toggle
        id={`${id}-follow`}
        label={t("artistFollow.label")}
        checked={followed}
        disabled={!admin || (!linked && !followed) || !follow.isSuccess || save.isPending}
        onChange={(next) => save.mutate(next)}
      />
      <p className="mt-1 text-meta text-ink-3">{t("artistFollow.hint")}</p>
      {!admin && <p className="mt-1 text-meta text-ink-3">{t("artistFollow.adminOnly")}</p>}
      {save.isError && (
        <QueryErrorState error={save.error} code="ARTIST_FOLLOW_SAVE"
          {...(admin && save.variables === !followed && (linked || followed)
            ? { onRetry: () => save.mutate(!followed) } : {})} />
      )}
      {followed && save.data?.baseline === "unavailable" && !follow.data?.activeGenerationId &&
        follow.data?.current?.id === save.data.previousGeneration && (
          <p role="status" className="mt-2 text-meta">{t("artistFollow.baselineUnavailable")}</p>
        )}
      {followed && types.isError && (
        <QueryErrorState error={types.error} onRetry={() => void types.refetch()} code="FOLLOW_TYPES" />
      )}
      {followed && types.data && (
        <details className="mt-2">
          <summary className="text-meta">
            {t("artistFollow.types", { types: [...types.data.primary, ...types.data.secondary].join(", ") || t("artistFollow.none") })}
          </summary>
          <p className="mt-1 text-meta text-ink-3">{t("artistFollow.typesHint")}</p>
          <fieldset className="mt-2" disabled={!admin || saveTypes.isPending}>
            <legend className="text-meta font-semibold">{t("artistFollow.primary")}</legend>
            {PRIMARY.map((name) => (
              <label key={name} className="mr-3 inline-flex items-center gap-1 text-meta">
                <ChoiceInput
                  type="checkbox"
                  checked={types.data.primary.includes(name)}
                  onChange={(event) => toggleType("primary", name, event.target.checked)}
                />
                {name}
              </label>
            ))}
          </fieldset>
          <fieldset className="mt-2" disabled={!admin || saveTypes.isPending}>
            <legend className="text-meta font-semibold">{t("artistFollow.secondary")}</legend>
            {SECONDARY.map((name) => (
              <label key={name} className="mr-3 inline-flex items-center gap-1 text-meta">
                <ChoiceInput
                  type="checkbox"
                  checked={types.data.secondary.includes(name)}
                  onChange={(event) => toggleType("secondary", name, event.target.checked)}
                />
                {name}
              </label>
            ))}
          </fieldset>
          {saveTypes.isError && (
            <QueryErrorState error={saveTypes.error} code="FOLLOW_TYPES_SAVE"
              {...(admin && saveTypes.variables ? { onRetry: () => saveTypes.mutate(saveTypes.variables!) } : {})} />
          )}
        </details>
      )}
    </div>
  );
}
