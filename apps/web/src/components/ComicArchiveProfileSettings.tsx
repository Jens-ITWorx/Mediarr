import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  readComicArchiveProfile,
  type ComicArchiveProfile,
} from "../lib/domain-profile-startpoints.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { revalidateSessionAfterReadRefusal } from "../lib/query-client.js";
import { ApiRequestError } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { Button, FormField, QueryErrorState, SelectInput } from "./ui/index.js";

export function ComicArchiveProfileSettings({ seriesId }: { seriesId: string }) {
  const read = useSettingsClientRead(),
    [opened, setOpened] = useState(false);
  if (!read.allowed) return null;
  return (
    <details
      className="my-3 rounded-control border border-rule p-3"
      onToggle={(event) => {
        if (event.currentTarget.open) setOpened(true);
      }}
    >
      <summary className="min-h-11 cursor-pointer text-ui font-medium">
        {t("comicArchiveProfile.title")}
      </summary>
      {opened && (
        <ArchiveProfileEditor key={JSON.stringify([seriesId, read.scope])} seriesId={seriesId} />
      )}
    </details>
  );
}
function ArchiveProfileEditor({ seriesId }: { seriesId: string }) {
  const read = useSettingsClientRead(),
    qc = useQueryClient(),
    mode = useObserveMode(),
    id = useId(),
    write = useSettingsWrite(`comic-archive-profile:${seriesId}`),
    lock = useRef(false),
    pending = useRef<{ profileId: string | null; expectedRevision: string } | null>(null);
  const [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [draft, setDraft] = useState<string | null>(null),
    [baseline, setBaseline] = useState<ComicArchiveProfile | null>(null),
    [conflict, setConflict] = useState(false),
    [savedNotice, setSavedNotice] = useState(false),
    after = pages.at(-1);
  const prefix = ["comic-archive-profile", seriesId, ...(read.scope ?? [])],
    key = [...prefix, after],
    current = () =>
      read.current() &&
      qc.getQueryState(["session"])?.fetchStatus === "idle" &&
      !qc.getQueryState(["session"])?.isInvalidated;
  const query = useQuery({
    queryKey: key,
    enabled: current(),
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const value = readComicArchiveProfile(
        await read.read<unknown>(
          `/comics/series/${seriesId}/archive-profile${after ? `?after=${encodeURIComponent(after)}` : ""}`,
          signal
        ),
        seriesId
      );
      if (!current() || !value || (after && value.nextAfter !== null && value.nextAfter <= after))
        throw new Error();
      return value;
    },
  });
  const known =
      current() && query.isSuccess && !query.isFetching && !qc.getQueryState(key)?.isInvalidated,
    saved = baseline ?? (known ? query.data : null),
    value = draft ?? saved?.profileId ?? "",
    dirty = saved !== null && value !== (saved.profileId ?? ""),
    picked = known ? query.data.options.find((option) => option.id === value) : null,
    valid = value === "" || (picked !== undefined && picked !== null);
  const ready = () =>
    current() &&
    mode.mutationsAllowed &&
    write.readReady &&
    qc.getQueryState(key)?.status === "success" &&
    qc.getQueryState(key)?.fetchStatus === "idle" &&
    !qc.getQueryState(key)?.isInvalidated;
  const save = useMutation({
    mutationFn: async () => {
      const request = pending.current;
      pending.current = null;
      if (
        !request ||
        !ready() ||
        qc.getQueryData<ComicArchiveProfile>(key)?.revision !== request.expectedRevision
      )
        throw new Error();
      const value = await write.request(
        `/comics/series/${seriesId}/archive-profile`,
        { method: "PUT", body: JSON.stringify(request) },
        (input): input is ComicArchiveProfile => {
          const p = readComicArchiveProfile(input, seriesId);
          return (
            p !== null &&
            p.profileId === request.profileId &&
            p.revision !== request.expectedRevision &&
            !p.policyInvalid &&
            (request.profileId === null ? p.policy === null : p.policy !== null)
          );
        }
      );
      return value;
    },
    onSuccess: () => {
      if (!current()) return;
      setDraft(null);
      setBaseline(null);
      setConflict(false);
      setSavedNotice(true);
      void qc.invalidateQueries({ queryKey: prefix });
      void qc.invalidateQueries({ queryKey: ["comics", "series", seriesId] });
    },
    onError: (error) => {
      setConflict(error instanceof ApiRequestError && error.status === 409);
      revalidateSessionAfterReadRefusal(qc, error, key);
      void qc.invalidateQueries({ queryKey: prefix });
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const busy = save.isPending || write.pending || write.uncertain;
  useEffect(() => {
    if (!current()) pending.current = null;
  });
  return (
    <form
      className="space-y-3 pt-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (
          lock.current ||
          busy ||
          !known ||
          !saved ||
          !dirty ||
          !valid ||
          conflict ||
          !ready() ||
          saved.revision !== query.data?.revision
        )
          return;
        lock.current = true;
        pending.current = { profileId: value || null, expectedRevision: saved.revision };
        save.mutate();
      }}
    >
      <p className="text-meta text-ink-3">{t("comicArchiveProfile.scope")}</p>
      {query.isFetching && <p role="status">{t("common.loading")}</p>}
      {query.isError && (
        <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
      )}
      {known && query.data.policyInvalid && (
        <p role="alert" className="text-meta text-warning">
          {t("comicArchiveProfile.invalid")}
        </p>
      )}
      {known && query.data.policy && (
        <p className="text-meta">
          {t("comicArchiveProfile.currentFormats", {
            formats: query.data.policy.allowedFormats
              .map((format) => format.toUpperCase())
              .join(", "),
          })}
        </p>
      )}
      <FormField htmlFor={`${id}-profile`} label={t("comicArchiveProfile.profile")}>
        <SelectInput
          id={`${id}-profile`}
          value={value}
          disabled={!known || busy}
          onChange={(event) => {
            if (!baseline && query.data) setBaseline(query.data);
            setDraft(event.target.value);
            setSavedNotice(false);
          }}
        >
          <option value="">{t("comicArchiveProfile.none")}</option>
          {value && !query.data?.options.some((option) => option.id === value) && (
            <option value={value} disabled>
              {t("comicArchiveProfile.savedOtherPage")}
            </option>
          )}
          {known &&
            query.data.options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.name} ·{" "}
                {option.policy.allowedFormats.map((format) => format.toUpperCase()).join(", ")}
              </option>
            ))}
        </SelectInput>
      </FormField>
      {picked && (
        <p className="text-meta text-ink-3">
          {t("comicArchiveProfile.proposedFormats", {
            formats: picked.policy.allowedFormats.map((format) => format.toUpperCase()).join(", "),
          })}
        </p>
      )}
      {known && query.data.options.length === 0 && (
        <p className="text-meta text-ink-3">{t("comicArchiveProfile.emptyPage")}</p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="ghost"
          disabled={!known || busy || dirty || pages.length === 1}
          onClick={() => {
            setBaseline(null);
            setPages((old) => old.slice(0, -1));
          }}
        >
          {t("comicArchiveProfile.previous")}
        </Button>
        <Button
          variant="ghost"
          disabled={!known || busy || dirty || !query.data?.nextAfter}
          onClick={() => {
            const next = query.data?.nextAfter;
            if (next) {
              setBaseline(null);
              setPages((old) => [...old, next]);
            }
          }}
        >
          {t("comicArchiveProfile.more")}
        </Button>
      </div>
      {conflict && (
        <>
          <p role="alert" className="text-meta text-warning">
            {t("comicArchiveProfile.conflict")}
          </p>
          <Button
            variant="secondary"
            disabled={!known || busy}
            onClick={() => {
              if (!query.data || !current()) return;
              setBaseline(query.data);
              setConflict(false);
              save.reset();
            }}
          >
            {t("comicArchiveProfile.rebase")}
          </Button>
        </>
      )}
      <DirtyFormActions
        dirty={dirty}
        busy={busy}
        onCancel={() => {
          setDraft(null);
          setBaseline(null);
          setConflict(false);
          save.reset();
          void query.refetch();
        }}
      >
        <Button type="submit" disabled={!known || !dirty || !valid || busy || conflict || !ready()}>
          {t(save.isPending ? "comicArchiveProfile.saving" : "comicArchiveProfile.save")}
        </Button>
      </DirtyFormActions>
      {!mode.mutationsAllowed && (
        <p className="text-meta text-ink-3">{t("comicArchiveProfile.modeBlocked")}</p>
      )}
      {save.isError && <QueryErrorState error={save.error} />}
      {write.uncertain && (
        <p role="alert" className="text-meta text-warning">
          {t("comicArchiveProfile.uncertain")}
        </p>
      )}
      {savedNotice && (
        <p role="status" className="text-meta text-success">
          {t("comicArchiveProfile.saved")}
        </p>
      )}
    </form>
  );
}
