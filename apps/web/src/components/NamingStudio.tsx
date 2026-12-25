import { DefaultDeviation } from "./DefaultDeviation.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { onlineManager, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { api } from "../lib/api.js";
import { NamingRenameImpact } from "./NamingRenameImpact.js";
import { NamingColonSetting } from "./NamingColonSetting.js";
import { useNamingTokenAssist, type NamingToken } from "./NamingTokenAssist.js";
import { t } from "../i18n/messages.js";
import { Button, SectionLabel } from "./ui/index.js";
import { useSession } from "../auth.js";
import { useObserveMode } from "../lib/observe-mode.js";
const inputClass = "rounded-control border border-rule bg-interactive px-3 py-2 text-ui outline-none focus:border-accent";
const NAMING_FIELDS = () => [
  ["movieFile", t("residual.movie_filename_ab7886"), "movie"],
  ["movieFolder", t("residual.movie_folder_bfcf11"), "movie"],
  ["episodeFile", t("residual.episode_filename_ddda2b"), "episode"],
  ["dailyEpisodeFile", t("residual.daily_episode_filename_44e8cc"), "episode"],
  ["animeEpisodeFile", t("residual.anime_episode_filename_67020e"), "episode"],
  ["seriesFolder", t("residual.series_folder_b6037b"), "episode"],
  ["seasonFolder", t("residual.season_folder_5284e5"), "episode"],
  ["specialsFolder", t("namingColon.specialsFolder"), "episode"],
  ["artistFolder", t("residual.music_artist_folder_f8dd98"), "music"],
  ["albumFolder", t("residual.music_album_folder_925542"), "music"],
  ["trackFile", t("residual.music_track_filename_5a8d89"), "music"],
  ["multiDiscTrackFile", t("namingMultiDisc.trackFile"), "music"],
  ["authorFolder", t("residual.book_author_folder_ad338a"), "book"],
  ["bookFile", t("residual.book_filename_77382b"), "book"],
] as const;
type NamingKey = ReturnType<typeof NAMING_FIELDS>[number][0];
interface NamingTemplates {
  defaults: Record<string, string>;
  overrides: Record<string, string>;
  /** token registry per domain (absent on servers older than the autocomplete) */
  tokens?: Partial<Record<"movie" | "episode" | "music" | "book", NamingToken[]>>;
}

const bookNamingPreviewSchema = z.discriminatedUnion("valid", [
  z
    .object({
      valid: z.literal(true),
      unknownTokens: z.array(z.string()).max(0),
      sample: z
        .object({
          folders: z.array(z.string().max(1000)).length(1),
          fileName: z.string().min(1).max(4096),
          path: z.string().min(1).max(16384),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      valid: z.literal(false),
      unknownTokens: z.array(z.string().max(1000)).max(1000),
      sample: z.null(),
    })
    .strict(),
]);

/** A draft belongs to its template key, including while another key is selected. */
function namingValue(
  key: NamingKey,
  templates: NamingTemplates | undefined,
  drafts: Partial<Record<NamingKey, string>>
): string {
  return drafts[key] ?? templates?.overrides[key] ?? templates?.defaults[key] ?? "";
}

function musicNamingProjection(
  templates: NamingTemplates | undefined,
  key: NamingKey,
  template: string
) {
  return JSON.stringify(
    ["artistFolder", "albumFolder", "trackFile", "multiDiscTrackFile"].map((name) =>
      name === key ? template : namingValue(name as NamingKey, templates, {})
    )
  );
}

function bookNamingProjection(
  templates: NamingTemplates | undefined,
  key: NamingKey,
  template: string
) {
  return JSON.stringify(
    ["authorFolder", "bookFile"].map((name) =>
      name === key ? template : namingValue(name as NamingKey, templates, {})
    )
  );
}

export function NamingStudio() {
  const online = useSyncExternalStore(
    (listener) => onlineManager.subscribe(listener),
    () => onlineManager.isOnline(),
    () => onlineManager.isOnline()
  );
  const connectivity = useRef(0),
    alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    const unsubscribe = onlineManager.subscribe((connected) => {
      if (!connected) connectivity.current++;
    });
    return () => {
      alive.current = false;
      unsubscribe();
    };
  }, []);
  const qc = useQueryClient();
  const session = useSession();
  const actor = useRef(session.data?.user);
  actor.current = session.data?.user;
  const connected = (epoch: number) =>
    alive.current && onlineManager.isOnline() && connectivity.current === epoch;
  const observe = useObserveMode();
  const templates = useQuery({
    queryKey: ["naming-templates"],
    queryFn: () => api<NamingTemplates>("/naming/templates"),
  });
  const [key, setKey] = useState<NamingKey>("movieFile");
  const [drafts, setDrafts] = useState<Partial<Record<NamingKey, string>>>({});
  const field = NAMING_FIELDS().find((entry) => entry[0] === key)!;
  const value = namingValue(key, templates.data, drafts);
  const templateInput = useRef<HTMLInputElement>(null);
  const tokenAssist = useNamingTokenAssist({
    tokens: templates.data?.tokens?.[field[2]] ?? [],
    value,
    inputRef: templateInput,
    onChange: (next) => setDrafts((current) => ({ ...current, [key]: next })),
  });
  const saved = namingValue(key, templates.data, {});
  const defaultValue = templates.data?.defaults[key];
  const loaded = online && templates.isSuccess && !templates.isError;
  const denied =
    session.isError || session.isPending || session.data?.user.role !== "admin"
      ? t("studioPage.administratorAccessIsRequiredTo")
      : !observe.isSuccess || observe.isError || typeof observe.data?.observe !== "boolean"
        ? t("studioPage.runtimeModeMustBeLoaded")
        : observe.data.observe
          ? t("studioPage.observeModeAllowsPreviewsSaving")
          : null;
  const preview = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (body: {
      key: NamingKey;
      template: string;
      domain: "movie" | "episode" | "music" | "book";
    }) => {
      const epoch = connectivity.current;
      if (!connected(epoch)) throw new Error(t("studioPage.currentNetworkConnectionRequired"));
      const musicProjection =
        body.domain === "music"
          ? musicNamingProjection(templates.data, body.key, body.template)
          : null;
      const bookProjection =
        body.domain === "book"
          ? bookNamingProjection(templates.data, body.key, body.template)
          : null;
      const result = await api<{
        valid: boolean;
        unknownTokens: string[];
        sample: { fileName: string; path: string } | null;
      }>("/naming/preview", {
        method: "POST",
        body: JSON.stringify({
          domain: body.domain,
          template: body.template,
          ...(body.domain === "music" || body.domain === "book" ? { key: body.key } : {}),
        }),
      });
      if (!connected(epoch))
        throw new Error(t("studioPage.connectionChangedPreviewTheCurrent"));
      if (body.domain === "book" && !bookNamingPreviewSchema.safeParse(result).success)
        throw new Error(t("studioPage.bookNamingPreviewCouldNot"));
      return {
        ...result,
        key: body.key,
        template: body.template,
        connectivity: epoch,
        musicProjection,
        bookProjection,
      };
    },
  });
  const save = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (body: { key: NamingKey; template: string }) => {
      const epoch = connectivity.current,
        expectedActor = actor.current?.id;
      const current = () =>
        connected(epoch) &&
        !!expectedActor &&
        actor.current?.id === expectedActor &&
        actor.current?.role === "admin";
      if (!current()) throw new Error(t("studioPage.currentAdministratorConnectionRequired"));
      const freshSession = await session.refetch();
      if (
        !current() ||
        !freshSession.isSuccess ||
        freshSession.data?.user.id !== expectedActor ||
        freshSession.data?.user.role !== "admin"
      )
        throw new Error(t("studioPage.administratorAccessChangedReloadNaming"));
      const freshMode = await observe.refetch();
      if (!current() || !freshMode.isSuccess || freshMode.data?.observe !== false)
        throw new Error(t("studioPage.currentExecutionModeRequiredTo"));
      if (body.key === "authorFolder" || body.key === "bookFile") {
        const reviewed = preview.data;
        if (
          !reviewed?.valid ||
          reviewed.key !== body.key ||
          reviewed.template !== body.template ||
          !reviewed.bookProjection
        )
          throw new Error(t("studioPage.previewTheCurrentBookTemplate"));
        const latest = await api<NamingTemplates>("/naming/templates");
        if (!current()) throw new Error(t("studioPage.administratorConnectionChangedPreviewAga"));
        if (bookNamingProjection(latest, body.key, body.template) !== reviewed.bookProjection) {
          qc.setQueryData(["naming-templates"], latest);
          throw new Error(t("studioPage.savedBookTemplatesChangedPreview"));
        }
      }
      const result = await api<{ ok?: boolean }>(`/naming/templates/${body.key}`, {
        method: "PUT",
        body: JSON.stringify({ template: body.template }),
      });
      if (result?.ok !== true)
        throw new Error(t("studioPage.unverifiedNamingSaveAcknowledgementReloa"));
      return body;
    },
    onSuccess: async (body) => {
      qc.setQueryData<NamingTemplates>(["naming-templates"], (current) =>
        current
          ? {
              ...current,
              overrides: { ...current.overrides, [body.key]: body.template },
            }
          : current
      );
      setDrafts((current) => {
        const next = { ...current };
        // Preserve an edit made while a previous save was in flight.
        if (next[body.key] === body.template) delete next[body.key];
        return next;
      });
      await qc.invalidateQueries({
        queryKey: ["naming-templates"],
        ...(onlineManager.isOnline() ? {} : { refetchType: "none" }),
      });
    },
  });
  const currentPreview =
    online &&
    preview.data?.connectivity === connectivity.current &&
    preview.data.key === key &&
    preview.data.template === value &&
    (field[2] !== "music" ||
      preview.data.musicProjection === musicNamingProjection(templates.data, key, value)) &&
    (field[2] !== "book" ||
      preview.data.bookProjection === bookNamingProjection(templates.data, key, value))
      ? preview.data
      : null;
  const changed = value !== saved;
  return (
    <section
      id="media-management"
      className="mt-3 scroll-mt-6 border-t border-rule py-4"
    >
      <SectionLabel as="h2">{t("studio.naming")}</SectionLabel>
      {!online && (
        <p role="status" className="py-1 text-sm text-ink">{t("studioPage.connectionLostSavingIsUnavailable")}</p>
      )}
      {templates.isPending && <p role="status">{t("studioPage.loadingNamingSettings")}</p>}
      {templates.isError && (
        <p role="alert">{t("studioPage.couldNotLoadNamingSettings", { message: templates.error.message })}
          <Button onClick={() => void templates.refetch()}>{t("studioPage.retry")}</Button>
        </p>
      )}
      <form
        className="flex flex-wrap gap-2 py-2"
        onSubmit={(e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          if (loaded && value.trim()) preview.mutate({ key, domain: field[2], template: value });
        }}
      >
        <select
          value={key}
          onChange={(e) => setKey(e.target.value as NamingKey)}
          aria-label={t("studioPage.namingTemplateType")}
          className={`${inputClass} min-w-0 max-w-full`}
        >
          {NAMING_FIELDS().map(([name, label]) => (
            <option key={name} value={name}>
              {templates.data && namingValue(name, templates.data, {}) !== templates.data.defaults[name]
                ? t("st007.optionChanged", { label })
                : label}
            </option>
          ))}
        </select>
        <div className="relative w-[28rem] max-w-full">
          <input
            ref={templateInput}
            name="template"
            value={value}
            onChange={(e) => setDrafts((current) => ({ ...current, [key]: e.target.value }))}
            disabled={!loaded}
            aria-label={t("studio.naming.template")}
            autoComplete="off"
            spellCheck={false}
            className={`w-full ${inputClass}`}
            {...tokenAssist.inputProps}
          />
          <div className="absolute left-0 right-0 top-full">{tokenAssist.suggestions}</div>
        </div>
        <DirtyFormActions dirty={changed} revision={value} busy={save.isPending || preview.isPending} label={field[1]} className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!loaded || !value.trim() || preview.isPending}>
          {t("studio.naming.preview")}
        </Button>
        <Button
          type="button"
          variant="primary"
          disabled={
            !loaded ||
            !!denied ||
            !changed ||
            !value.trim() ||
            save.isPending ||
            (field[2] === "book" && !currentPreview?.valid)
          }
          onClick={() => save.mutate({ key, template: value })}
        >
          {save.isPending ? t("studioPage.saving") : t("studioPage.saveTemplate")}
        </Button>
        <Button
          type="button"
          disabled={
            !loaded || defaultValue === undefined || value === defaultValue || save.isPending
          }
          onClick={() => setDrafts((current) => ({ ...current, [key]: defaultValue! }))}
        >{t("studioPage.useDefault")}</Button>
        <Button
          type="button"
          disabled={!changed || save.isPending}
          onClick={() =>
            setDrafts((current) => {
              const next = { ...current };
              delete next[key];
              return next;
            })
          }
        >{t("studioPage.discardChanges")}</Button>
        </DirtyFormActions>
      </form>
      {loaded && tokenAssist.chips}
      {/* ST007: the saved template differs from the shipped one */}
      {loaded && defaultValue !== undefined && saved !== defaultValue && (
        <DefaultDeviation
          fieldLabel={field[1]}
          standard={defaultValue}
          disabled={value === defaultValue || save.isPending}
          onReset={() => setDrafts((current) => ({ ...current, [key]: defaultValue }))}
        />
      )}
      {denied && <p className="text-meta text-warning">{denied}</p>}
      {changed && (
        <p role="status" className="text-meta">{t("studioPage.unsavedChangesFor", { toLowerCase: field[1].toLowerCase() })}</p>
      )}
      {save.isError && save.variables?.key === key && save.variables.template === value && (
        <p role="alert" className="text-danger">{t("studioPage.couldNotSave", { message: save.error.message })}
        </p>
      )}
      {save.isSuccess && save.data.key === key && save.data.template === value && !changed && (
        <p role="status" className="text-success">{t("studioPage.templateSaved")}</p>
      )}
      {preview.isError &&
        preview.variables?.key === key &&
        preview.variables.template === value && (
          <p role="alert" className="text-danger">{t("studioPage.previewFailed", { message: preview.error.message })}
          </p>
        )}
      {currentPreview &&
        (currentPreview.valid ? (
          <p
            role="status"
            className="break-all border-l-4 border-success bg-success/10 px-3 py-2 font-mono text-ui"
          >{t("studioPage.validTokensSample", { value: field[2] === "music" ? t("studioPage.path") : t("studioPage.filename"), value2: field[2] === "music" ? currentPreview.sample?.path : currentPreview.sample?.fileName })}
          </p>
        ) : (
          <p role="alert" className="border-l-4 border-danger bg-danger/10 px-3 py-2 text-ui">
            {t("studio.naming.unknown")}: {currentPreview.unknownTokens.join(", ")}
          </p>
        ))}
      {currentPreview?.valid &&
        (field[2] === "movie" || field[2] === "episode") &&
        value !== saved && <NamingRenameImpact templateKey={key} template={value} />}
      {loaded && <NamingColonSetting overrides={templates.data?.overrides} disabledReason={denied} />}
    </section>
  );
}
