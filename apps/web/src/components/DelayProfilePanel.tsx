import { DirtyFormActions } from "./DirtyFormActions.js";
import { useId, useState, type FormEvent } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { Button, Panel, TextInput, Toggle } from "./ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { parseWaitMinutes, waitPreview } from "../lib/wait-duration.js";
import { useSettingsChangeReview } from "./SettingsChangeReview.js";
import {
  DELAY_PROFILE_DOMAINS,
  delayDomainLabel,
  delayProfileAppliesTo,
  scopeList,
} from "../lib/delay-scope.js";
import { filterRestrictionTags, parseRestrictionTagOptions } from "../lib/restriction-tag-options.js";
import { WaitingGrabsDetails } from "./HeldGrabs.js";
import { DelayTagRules, type TagProfileRule } from "./DelayTagRules.js";

export interface DelayProfile {
  id: string;
  name: string;
  preferredProtocol: "torrent" | "usenet" | "either";
  torrentDelayMinutes: number;
  usenetDelayMinutes: number;
  bypassAboveFormatScore: number | null;
  /** absent (older server) = off */
  bypassIfHighestQuality?: boolean;
  /** ST040: absent (older server), null or [] = every media type */
  mediaDomains?: string[] | null;
  /** ST040: absent (older server), null or [] = no tag needed */
  tagIds?: number[] | null;
}
const TAG_LIMIT = 50;
interface Profiles {
  profiles: DelayProfile[];
  activeProfileId: string;
  /** absent on an older server */
  tagRules?: TagProfileRule[];
  revision: string;
  createdId?: string;
}
interface Draft {
  id: string;
  revision: string;
  name: string;
  preferredProtocol: DelayProfile["preferredProtocol"];
  torrent: string;
  usenet: string;
  bypass: string;
  bypassHighest: boolean;
  domains: string[];
  tags: number[];
}
// Same canonical order the server stores, so an untouched draft is never dirty.
const sortedDomains = (values: readonly string[]) => [...new Set(values)].sort();
const sortedTags = (values: readonly number[]) => [...new Set(values)].sort((a, b) => a - b);
function draftFor(profile: DelayProfile, revision: string): Draft {
  return {
    id: profile.id,
    revision,
    name: profile.name,
    preferredProtocol: profile.preferredProtocol,
    torrent: String(profile.torrentDelayMinutes),
    usenet: String(profile.usenetDelayMinutes),
    bypass: profile.bypassAboveFormatScore == null ? "" : String(profile.bypassAboveFormatScore),
    bypassHighest: profile.bypassIfHighestQuality === true,
    domains: sortedDomains(scopeList(profile.mediaDomains)),
    tags: sortedTags(scopeList(profile.tagIds)),
  };
}
export function delayProfileChanges(draft: Draft) {
  const integer = (raw: string, label: string, min: number, max: number) => {
    const value = Number(raw);
    if (!raw.trim() || !Number.isInteger(value) || value < min || value > max)
      throw new Error(t("delayProfilePanel.mustBeAWholeNumber", { label, min, max }));
    return value;
  };
  // ST042: a wait may be typed as 90, 90m or 2u; it is stored as whole minutes
  const wait = (raw: string, label: string) => {
    const value = parseWaitMinutes(raw);
    if (value == null || value < 0 || value > 10080)
      throw new Error(t("delayProfilePanel.mustBeAWholeNumber", { label, min: 0, max: 10080 }));
    return value;
  };
  const name = draft.name.trim();
  if (!name || name.length > 100) throw new Error(t("delayProfilePanel.useAProfileNameOf"));
  return {
    name,
    preferredProtocol: draft.preferredProtocol,
    torrentDelayMinutes: wait(draft.torrent, t("residual.torrent_wait_ec2d40")),
    usenetDelayMinutes: wait(draft.usenet, t("residual.usenet_wait_10bbc5")),
    bypassAboveFormatScore:
      draft.bypass.trim() === ""
        ? null
        : integer(draft.bypass, t("residual.bypass_score_387c77"), -1000000, 1000000),
    bypassIfHighestQuality: draft.bypassHighest,
    // ST040: an empty choice is sent as null = applies everywhere
    mediaDomains: draft.domains.length ? sortedDomains(draft.domains) : null,
    tagIds: draft.tags.length ? sortedTags(draft.tags) : null,
    expectedRevision: draft.revision,
  };
}

export function DelayProfilePanel() {
  const qc = useQueryClient();
  const session = useSession();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [newName, setNewName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [tagSearch, setTagSearch] = useState("");
  const scopeId = useId();
  const mode = useObserveMode();
  const profiles = useQuery({
    queryKey: ["delay-profiles"],
    queryFn: () => api<Profiles>("/studio/delay-profiles"),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    enabled: draft === null,
  });
  const selected =
    profiles.data?.profiles.find((p) => p.id === (selectedId ?? profiles.data.activeProfileId)) ??
    profiles.data?.profiles[0];
  // Tag names are only needed to edit a non-default profile or to name tags already in use.
  const tagOptions = useQuery({
    queryKey: ["delay-profile-tags"],
    queryFn: async ({ signal }) => {
      const snapshot = parseRestrictionTagOptions(
        await api<unknown>("/policy/release-restrictions/scopes", { signal })
      );
      if (!snapshot) throw new Error(t("restrictionTags.invalid"));
      return snapshot;
    },
    enabled:
      !!profiles.data &&
      ((!!selected && selected.id !== profiles.data.activeProfileId) ||
        profiles.data.profiles.some((p) => scopeList(p.tagIds).length > 0)),
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const tagLabel = (id: number) =>
    tagOptions.data?.tags.find((tag) => tag.id === id)?.label ?? t("delayScope.unknownTag", { id });
  const value =
    draft ?? (selected && profiles.data ? draftFor(selected, profiles.data.revision) : null);
  const dirty = !!(
    draft &&
    selected &&
    profiles.data &&
    JSON.stringify(draft) !== JSON.stringify(draftFor(selected, profiles.data.revision))
  );
  const blocked =
    session.data?.user.role !== "admin"
      ? t("delayProfilePanel.administratorAccessIsRequiredTo")
      : !mode.isSuccess || mode.isError
        ? t("delayProfilePanel.executionModeIsUnavailableSaving")
        : mode.data.observe
          ? t("delayProfilePanel.observeModePermitsInspectionDelay")
          : null;
  const mutate = useMutation({
    onMutate: () => {
      setMessage(null);
      setError(null);
    },
    mutationFn: ({ path = "", method, body }: { path?: string; method: string; body: unknown }) =>
      api<Profiles>(`/studio/delay-profiles${path}`, { method, body: JSON.stringify(body) }),
    onSuccess: (data, variables) => {
      qc.setQueryData(["delay-profiles"], data);
      setDraft(null);
      setError(null);
      setConfirmDelete(false);
      if (data.createdId) {
        setSelectedId(data.createdId);
        setNewName("");
      }
      if (variables.method === "DELETE") setSelectedId(data.activeProfileId);
      setMessage(
        variables.path === "/active"
          ? t("residual.active_delay_profile_changed_pending_targets_will_be_2d0aea")
          : variables.method === "DELETE"
            ? t("residual.inactive_delay_profile_deleted_56c84d")
            : t("residual.delay_profile_saved_65e18c")
      );
      void qc.invalidateQueries({ queryKey: ["resources", "waiting"] });
    },
  });
  const edit = (patch: Partial<Draft>) => {
    if (value) setDraft({ ...value, ...patch });
    setMessage(null);
    setError(null);
    mutate.reset();
    setConfirmDelete(false);
  };
  const reload = async () => {
    const result = await profiles.refetch();
    if (result.isSuccess) {
      setDraft(null);
      setError(null);
      setMessage(null);
      mutate.reset();
      setConfirmDelete(false);
    }
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!value || blocked || mutate.isPending) return;
    setError(null);
    try {
      delayProfileChanges(value);
      review.requestReview();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  // The review shows scope as readable names, not ids.
  const reviewView = (draft: Draft) => ({
    ...draft,
    domains: draft.domains.length
      ? draft.domains.map(delayDomainLabel).join(", ")
      : t("delayScope.everywhere"),
    tags: draft.tags.length ? draft.tags.map(tagLabel).join(", ") : t("delayScope.everywhere"),
  });
  const reviewBaseline =
    selected && profiles.data ? reviewView(draftFor(selected, profiles.data.revision)) : {};
  const review = useSettingsChangeReview({
    baseline: reviewBaseline,
    current: value ? reviewView(value) : {},
    authority: { actor: session.data?.user.id, role: session.data?.user.role },
    revision: [
      selected?.id,
      profiles.data?.revision,
      session.data?.user.id,
      session.data?.user.role,
      mode.data?.observe,
      JSON.stringify(value),
      blocked,
      mutate.isPending,
      profiles.isFetching,
    ],
    canConfirm:
      !blocked &&
      session.data?.user.role === "admin" &&
      mode.isSuccess &&
      mode.data.observe === false &&
      !!value &&
      !!selected &&
      value.id === selected.id &&
      dirty &&
      !mutate.isPending &&
      !profiles.isFetching,
    submit: () => {
      if (!value || !selected || value.id !== selected.id) return;
      try {
        mutate.mutate({
          path: `/${encodeURIComponent(value.id)}`,
          method: "PUT",
          body: delayProfileChanges(value),
        });
      } catch (err) {
        setError((err as Error).message);
      }
    },
    labels: {
      name: t("delayProfilePanel.delayProfileName"),
      preferredProtocol: t("delayProfilePanel.preferredProtocol"),
      torrent: t("residual.torrent_wait_ec2d40"),
      usenet: t("residual.usenet_wait_10bbc5"),
      bypass: t("residual.bypass_score_387c77"),
      bypassHighest: t("delayProfilePanel.bypassHighest"),
      domains: t("delayScope.domainsLegend"),
      tags: t("delayScope.tagsLegend"),
    },
    title: t("settings.changeReview.title"),
    confirmLabel: t("settings.changeReview.confirm"),
    cancelLabel: t("settings.changeReview.cancel"),
    unchangedLabel: t("settings.changeReview.unchanged"),
  });
  const create = (clone: boolean) => {
    if (!profiles.data || blocked || dirty || mutate.isPending || profiles.isFetching) return;
    if (!newName.trim()) {
      setError(t("residual.enter_a_name_for_the_new_profile_f6f3f5"));
      return;
    }
    mutate.mutate({
      method: "POST",
      body: {
        name: newName.trim(),
        expectedRevision: profiles.data.revision,
        ...(clone && selected ? { cloneId: selected.id } : {}),
      },
    });
  };
  return (
    <section id="delay-profiles" className="mt-6 scroll-mt-6">
      <Panel
        title={t("delayProfilePanel.delayProfiles")}
        description={t("delayProfilePanel.waitForAlternativeReleasesBefore")}
      >
        <p className="text-sm text-ink-3">{t("delayProfilePanel.waitingIsMeasuredFromThe")}</p>
        {review.dialog}
        {profiles.isPending && <p role="status">{t("delayProfilePanel.loadingDelayProfiles")}</p>}
        {profiles.isError && (
          <p role="alert">
            {t("delayProfilePanel.delayProfilesUnavailable", { message: profiles.error.message })}
          </p>
        )}
        {blocked && <p className="mt-2 text-sm">{blocked}</p>}
        <Button
          type="button"
          onClick={() => void reload()}
          disabled={mutate.isPending || profiles.isFetching || dirty}
        >
          {t("delayProfilePanel.reloadDelayProfiles")}
        </Button>
        {dirty && (
          <p className="mt-2 text-sm">
            {t("delayProfilePanel.unsavedChangesSaveBeforeSwitching")}
            <button
              type="button"
              className="underline"
              disabled={mutate.isPending || profiles.isFetching}
              onClick={() => void reload()}
            >
              {t("delayProfilePanel.discardDelayChanges")}
            </button>
            .
          </p>
        )}
        {profiles.data && selected && value && (
          <>
            <p className="mt-3 text-sm">
              {t("delayProfilePanel.activeGlobally")}
              <strong>
                {profiles.data.profiles.find((p) => p.id === profiles.data.activeProfileId)?.name ??
                  t("delayProfilePanel.unavailable")}
              </strong>
            </p>
            <section aria-labelledby={`${scopeId}-applies`} className="mt-3">
              <h3 id={`${scopeId}-applies`} className="text-ui font-medium">
                {t("delayScope.listTitle")}
              </h3>
              <p className="text-sm text-ink-3">{t("delayScope.order")}</p>
              <ul className="mt-1 space-y-0.5 text-sm">
                {profiles.data.profiles.map((p) => (
                  <li key={p.id} className="break-words">
                    <strong>{p.name}</strong>
                    {": "}
                    {delayProfileAppliesTo(p, p.id === profiles.data.activeProfileId, tagLabel)}
                  </li>
                ))}
              </ul>
            </section>
            <label className="mt-3 block text-sm">
              {t("delayProfilePanel.delayProfile")}
              <select
                aria-label={t("delayProfilePanel.delayProfile")}
                className="mt-1 block w-full rounded-control border border-rule bg-interactive p-2"
                value={selected.id}
                disabled={dirty || mutate.isPending || profiles.isFetching}
                onChange={(event) => {
                  setSelectedId(event.target.value);
                  setDraft(null);
                  setMessage(null);
                  setError(null);
                  mutate.reset();
                  setConfirmDelete(false);
                }}
              >
                {profiles.data.profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.id === profiles.data!.activeProfileId ? t("delayProfilePanel.active") : ""}
                  </option>
                ))}
              </select>
            </label>
            <form onSubmit={save} className="mt-3 space-y-3">
              <fieldset
                disabled={!!blocked || mutate.isPending || profiles.isFetching}
                className="grid gap-3 sm:grid-cols-2"
              >
                <label className="text-sm">
                  {t("delayProfilePanel.delayProfileName")}
                  <TextInput
                    value={value.name}
                    maxLength={100}
                    required
                    onChange={(event) => edit({ name: event.target.value })}
                  />
                </label>
                <label className="text-sm">
                  {t("delayProfilePanel.preferredProtocol")}
                  <select
                    aria-label={t("delayProfilePanel.preferredProtocol")}
                    className="mt-1 block w-full rounded-control border border-rule bg-interactive p-2"
                    value={value.preferredProtocol}
                    onChange={(event) =>
                      edit({
                        preferredProtocol: event.target.value as DelayProfile["preferredProtocol"],
                      })
                    }
                  >
                    <option value="either">{t("delayProfilePanel.either")}</option>
                    <option value="torrent">{t("delayProfilePanel.torrent")}</option>
                    <option value="usenet">{t("delayProfilePanel.usenet")}</option>
                  </select>
                </label>
                <label className="text-sm">
                  {t("delayProfilePanel.torrentWaitMinutes")}
                  <TextInput
                    value={value.torrent}
                    inputMode="text"
                    required
                    onChange={(event) => edit({ torrent: event.target.value })}
                  />
                  {waitPreview(value.torrent) && (
                    <span className="mt-0.5 block text-meta text-ink-3">
                      {waitPreview(value.torrent)}
                    </span>
                  )}
                </label>
                <label className="text-sm">
                  {t("delayProfilePanel.usenetWaitMinutes")}
                  <TextInput
                    value={value.usenet}
                    inputMode="text"
                    required
                    onChange={(event) => edit({ usenet: event.target.value })}
                  />
                  {waitPreview(value.usenet) && (
                    <span className="mt-0.5 block text-meta text-ink-3">
                      {waitPreview(value.usenet)}
                    </span>
                  )}
                </label>
                <label className="text-sm">
                  {t("delayProfilePanel.bypassAtCustomFormatScore")}
                  <TextInput
                    value={value.bypass}
                    type="number"
                    min={-1000000}
                    max={1000000}
                    step={1}
                    placeholder={t("delayProfilePanel.noScoreBypass")}
                    onChange={(event) => edit({ bypass: event.target.value })}
                  />
                </label>
              </fieldset>
              <p className="text-sm text-ink-3">{t("delayProfilePanel.aScoreAtOrAbove")}</p>
              <Toggle
                id={`${scopeId}-bypass-highest`}
                label={t("delayProfilePanel.bypassHighest")}
                checked={value.bypassHighest}
                disabled={!!blocked || mutate.isPending || profiles.isFetching}
                onChange={(on) => edit({ bypassHighest: on })}
              />
              <p className="text-sm text-ink-3">{t("delayProfilePanel.bypassHighestHint")}</p>
              {value.id === profiles.data.activeProfileId &&
              !value.domains.length &&
              !value.tags.length ? (
                <p className="text-sm text-ink-3">{t("delayScope.defaultLocked")}</p>
              ) : (
                <fieldset
                  disabled={!!blocked || mutate.isPending || profiles.isFetching}
                  className="space-y-3"
                >
                  <fieldset aria-describedby={`${scopeId}-domains-hint`}>
                    <legend className="text-sm font-medium">{t("delayScope.domainsLegend")}</legend>
                    <p id={`${scopeId}-domains-hint`} className="text-sm text-ink-3">
                      {t("delayScope.domainsHint")}
                    </p>
                    <div className="mt-1 flex flex-wrap gap-x-4 gap-y-2">
                      {DELAY_PROFILE_DOMAINS.map((domain) => (
                        <Toggle
                          key={domain}
                          id={`${scopeId}-domain-${domain}`}
                          label={delayDomainLabel(domain)}
                          checked={value.domains.includes(domain)}
                          onChange={(on) =>
                            edit({
                              domains: sortedDomains(
                                on
                                  ? [...value.domains, domain]
                                  : value.domains.filter((d) => d !== domain)
                              ),
                            })
                          }
                        />
                      ))}
                    </div>
                  </fieldset>
                  <fieldset aria-describedby={`${scopeId}-tags-hint`}>
                    <legend className="text-sm font-medium">{t("delayScope.tagsLegend")}</legend>
                    <p id={`${scopeId}-tags-hint`} className="text-sm text-ink-3">
                      {t("delayScope.tagsHint")}
                    </p>
                    {tagOptions.isPending && (
                      <p role="status" className="text-sm">
                        {t("delayScope.tagsLoading")}
                      </p>
                    )}
                    {tagOptions.isError && (
                      <p role="alert" className="text-sm">
                        {t("delayScope.tagsUnavailable", { message: tagOptions.error.message })}
                      </p>
                    )}
                    {tagOptions.data?.tags.length === 0 && (
                      <p className="text-sm">{t("delayScope.noTags")}</p>
                    )}
                    {(tagOptions.data?.tags.length ?? 0) > 0 && (
                      <label className="mt-1 block text-sm">
                        {t("delayScope.tagSearch")}
                        <TextInput
                          type="search"
                          value={tagSearch}
                          onChange={(event) => setTagSearch(event.target.value)}
                        />
                      </label>
                    )}
                    {(() => {
                      const all = tagOptions.data?.tags ?? [];
                      const matches = filterRestrictionTags(all, tagSearch);
                      // Chosen tags stay visible (also removed ones) so they can be cleared.
                      const chosen = value.tags.map(
                        (id) => all.find((tag) => tag.id === id) ?? { id, label: tagLabel(id) }
                      );
                      const shown = [
                        ...chosen,
                        ...matches.filter((tag) => !value.tags.includes(tag.id)),
                      ].slice(0, Math.max(TAG_LIMIT, chosen.length));
                      return (
                        <>
                          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
                            {shown.map((tag) => (
                              <Toggle
                                key={tag.id}
                                id={`${scopeId}-tag-${tag.id}`}
                                label={tag.label}
                                checked={value.tags.includes(tag.id)}
                                onChange={(on) =>
                                  edit({
                                    tags: sortedTags(
                                      on
                                        ? [...value.tags, tag.id]
                                        : value.tags.filter((id) => id !== tag.id)
                                    ),
                                  })
                                }
                              />
                            ))}
                          </div>
                          {matches.length + chosen.length > shown.length && (
                            <p role="status" className="mt-1 text-sm">
                              {t("delayScope.moreTags", {
                                shown: shown.length,
                                total: all.length,
                              })}
                            </p>
                          )}
                        </>
                      );
                    })()}
                  </fieldset>
                </fieldset>
              )}
              <DirtyFormActions
                dirty={dirty}
                revision={JSON.stringify(draft)}
                busy={mutate.isPending}
                label={value.name}
                onCancel={() => {
                  setDraft(null);
                  setError(null);
                  setMessage(null);
                  mutate.reset();
                  setConfirmDelete(false);
                }}
                className="flex flex-wrap gap-2"
              >
                <Button
                  type="submit"
                  variant="primary"
                  disabled={!!blocked || !dirty || mutate.isPending || profiles.isFetching}
                >
                  {t("delayProfilePanel.saveDelayProfile")}
                </Button>
              </DirtyFormActions>
            </form>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                type="button"
                disabled={
                  !!blocked ||
                  dirty ||
                  mutate.isPending ||
                  profiles.isFetching ||
                  selected.id === profiles.data.activeProfileId ||
                  scopeList(selected.mediaDomains).length > 0 ||
                  scopeList(selected.tagIds).length > 0
                }
                onClick={() =>
                  mutate.mutate({
                    path: "/active",
                    method: "PUT",
                    body: { profileId: selected.id, expectedRevision: profiles.data!.revision },
                  })
                }
              >
                {t("delayProfilePanel.useThisProfileGlobally")}
              </Button>
              <Button
                type="button"
                disabled={
                  !!blocked ||
                  dirty ||
                  mutate.isPending ||
                  profiles.isFetching ||
                  selected.id === profiles.data.activeProfileId
                }
                onClick={() => setConfirmDelete(true)}
              >
                {t("delayProfilePanel.deleteInactiveProfile")}
              </Button>
            </div>
            {(scopeList(selected.mediaDomains).length > 0 ||
              scopeList(selected.tagIds).length > 0) && (
              <p className="mt-1 text-sm text-ink-3">{t("delayScope.scopedCannotBeDefault")}</p>
            )}
            {confirmDelete && (
              <div className="mt-3 rounded-control border border-rule p-3">
                <p>
                  {t("delayProfilePanel.deleteThisRemovesTheInactive", { name: selected.name })}
                </p>
                <div className="mt-2 flex gap-2">
                  <Button
                    disabled={!!blocked || mutate.isPending || profiles.isFetching}
                    onClick={() =>
                      mutate.mutate({
                        path: `/${encodeURIComponent(selected.id)}`,
                        method: "DELETE",
                        body: { expectedRevision: profiles.data!.revision },
                      })
                    }
                  >
                    {t("delayProfilePanel.confirmDeleteDelayProfile")}
                  </Button>
                  <Button disabled={mutate.isPending} onClick={() => setConfirmDelete(false)}>
                    {t("delayProfilePanel.keepProfile")}
                  </Button>
                </div>
              </div>
            )}
            <fieldset
              disabled={!!blocked || dirty || mutate.isPending || profiles.isFetching}
              className="mt-4 space-y-2"
            >
              <label className="block text-sm">
                {t("delayProfilePanel.newDelayProfileName")}
                <TextInput
                  value={newName}
                  maxLength={100}
                  onChange={(event) => {
                    setNewName(event.target.value);
                    setError(null);
                    setMessage(null);
                    mutate.reset();
                  }}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => create(false)}>
                  {t("delayProfilePanel.createDelayProfile")}
                </Button>
                <Button onClick={() => create(true)}>
                  {t("delayProfilePanel.cloneSavedDelayProfile")}
                </Button>
              </div>
            </fieldset>
          </>
        )}
        {(error || mutate.isError) && (
          <p role="alert" className="mt-3">
            {error ?? mutate.error?.message}
          </p>
        )}
        {message && (
          <p role="status" className="mt-3">
            {message}
          </p>
        )}
        {profiles.data && !draft && (
          <DelayTagRules
            rules={profiles.data.tagRules ?? []}
            revision={profiles.data.revision}
            blocked={blocked}
          />
        )}
        {/* ST041: what the delay profiles currently hold back, read only when opened */}
        <WaitingGrabsDetails />
      </Panel>
    </section>
  );
}
