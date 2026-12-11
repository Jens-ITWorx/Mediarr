import { hasFlemishFallback, withFlemishFallback, withFlemishPreference } from "../lib/flemish-fallback.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { Button, SelectInput, TextInput } from "./ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { UiIcon } from "./UiIcon.js";
import { subtitleScoreScale } from "../lib/subtitle-score-scale.js";

type Flag = "no" | "also" | "only";
interface Requirement {
  language: string;
  forced: Flag;
  hearingImpaired: Flag;
  minScore: number;
  cutoffScore: number;
}
interface Profile {
  id: string;
  name: string;
  requirements: Requirement[];
  audioExclusions: string[];
  equivalences: Record<string, string[]>;
  revision: string;
  isDefault: boolean;
  createdAt: string;
}
interface Draft {
  name: string;
  requirements: (Omit<Requirement, "minScore" | "cutoffScore"> & {
    minScore: string;
    cutoffScore: string;
  })[];
  audio: string;
  equivalences: { language: string; alternatives: string }[];
}
const blankRequirement = () => ({
  language: "",
  forced: "no" as Flag,
  hearingImpaired: "no" as Flag,
  minScore: "0",
  cutoffScore: "70",
});
const blank = (): Draft => ({
  name: "",
  requirements: [blankRequirement()],
  audio: "",
  equivalences: [],
});
const toDraft = (profile: Profile): Draft => ({
  name: profile.name,
  requirements: profile.requirements.map((r) => ({
    ...r,
    minScore: String(r.minScore ?? 0),
    cutoffScore: String(r.cutoffScore ?? 70),
  })),
  audio: profile.audioExclusions.join(", "),
  equivalences: Object.entries(profile.equivalences).map(([language, alternatives]) => ({
    language,
    alternatives: alternatives.join(", "),
  })),
});
const languagePattern = /^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/i;
function language(value: string): string {
  const tag = value.trim().toLowerCase();
  if (!languagePattern.test(tag))
    throw new Error(t("subtitleProfiles.invalidLanguageUseALanguage", { value }));
  return tag;
}
function tags(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[,\s]+/)
        .filter(Boolean)
        .map(language)
    ),
  ];
}
function payload(draft: Draft) {
  const name = draft.name.trim();
  if (!name || name.length > 80) throw new Error(t("subtitleProfiles.profileNameMustContain1"));
  if (!draft.requirements.length) throw new Error(t("subtitleProfiles.addAtLeastOneLanguage"));
  const requirements = draft.requirements.map((r) => {
    const minScore = Number(r.minScore),
      cutoffScore = Number(r.cutoffScore);
    if (
      !r.minScore.trim() ||
      !r.cutoffScore.trim() ||
      !Number.isFinite(minScore) ||
      !Number.isFinite(cutoffScore)
    )
      throw new Error(t("subtitleProfiles.everyRequirementNeedsFiniteMinimum"));
    if (minScore < 0 || cutoffScore > 1000)
      throw new Error(t("subtitleProfiles.scoresMustBeBetween0"));
    if (minScore > cutoffScore) throw new Error(t("subtitleProfiles.minimumScoreMustNotExceed"));
    return { ...r, language: language(r.language), minScore, cutoffScore };
  });
  if (
    new Set(requirements.map((r) => `${r.language}:${r.forced}:${r.hearingImpaired}`)).size !==
    requirements.length
  )
    throw new Error(
      t("subtitleProfiles.duplicateLanguageRequirementsNeedDiffere")
    );
  if (requirements.length > 64 || draft.equivalences.length > 64)
    throw new Error(t("subtitleProfiles.useAtMost64Requirements"));
  const equivalences: Record<string, string[]> = {};
  for (const row of draft.equivalences) {
    const key = language(row.language);
    if (Object.hasOwn(equivalences, key))
      throw new Error(t("subtitleProfiles.combineTheEquivalenceRowsFor", { key }));
    equivalences[key] = tags(row.alternatives);
    if (equivalences[key].length > 64) throw new Error(t("subtitleProfiles.useAtMost64Alternatives"));
  }
  const audioExclusions = tags(draft.audio);
  if (audioExclusions.length > 64) throw new Error(t("subtitleProfiles.useAtMost64Audio"));
  return { name, requirements, audioExclusions, equivalences };
}

/** Drafts are snapshots; background query refreshes never overwrite unsaved edits. */
export function SubtitleProfiles() {
  const qc = useQueryClient();
  const session = useSession();
  const profiles = useQuery({
    queryKey: ["subtitle-profiles"],
    queryFn: () => api<{ profiles: Profile[] }>("/subtitles/profiles"),
  });
  const observe = useObserveMode({ enabled: session.data?.user.role === "admin" });
  const canMutate =
    session.data?.user.role === "admin" && observe.isSuccess && !observe.data.observe;
  const [selected, setSelected] = useState<Profile | null>(null);
  const [draft, setDraft] = useState<Draft>(blank);
  const flemishPreference = withFlemishPreference(draft.requirements, draft.equivalences);
  const [cloneName, setCloneName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [committed, setCommitted] = useState<{ id: string; revision: string } | null>(null);
  async function savedProfile(result: { id: string; revision: string }) {
    // The write has succeeded. Until its saved row is reconciled, retry only this read.
    setCommitted(result);
    try {
      const response = await api<{ profiles: Profile[] }>("/subtitles/profiles");
      qc.setQueryData(["subtitle-profiles"], response);
      const profile = response.profiles.find((p) => p.id === result.id);
      if (!profile) throw new Error(t("subtitleProfiles.savedProfileNotFound"));
      return profile;
    } catch {
      throw new Error(
        t("subtitleProfiles.theChangeWasSavedBut")
      );
    }
  }
  function select(profile: Profile | null) {
    setSelected(profile);
    setDraft(profile ? toDraft(profile) : blank());
    setCloneName(profile ? t("residual.value0_copy_2957e5", { value0: profile.name }) : "");
    setError(null);
    setNotice(null);
  }
  const mutation = useMutation({
    mutationFn: async (action: "save" | "clone") => {
      if (committed)
        throw new Error(t("subtitleProfiles.reloadTheAlreadySavedProfile"));
      if (!canMutate)
        throw new Error(t("subtitleProfiles.anAdministratorInAnAuthorized"));
      if (action === "clone") {
        if (!selected) throw new Error(t("subtitleProfiles.selectASavedProfileTo"));
        const name = cloneName.trim();
        if (!name || name.length > 80) throw new Error(t("subtitleProfiles.cloneNameMustContain1"));
        return savedProfile(
          await api<{ id: string; revision: string }>(`/subtitles/profiles/${selected.id}/clone`, {
            method: "POST",
            body: JSON.stringify({ name, expectedRevision: selected.revision }),
          })
        );
      }
      const body = payload(draft);
      return savedProfile(
        await api<{ id: string; revision: string }>(
          selected ? `/subtitles/profiles/${selected.id}` : "/subtitles/profiles",
          {
            method: selected ? "PUT" : "POST",
            body: JSON.stringify({
              ...body,
              ...(selected ? { expectedRevision: selected.revision } : {}),
            }),
          }
        )
      );
    },
    onSuccess: (profile, action) => {
      select(profile);
      setCommitted(null);
      setNotice(
        action === "clone"
          ? t("residual.saved_profile_cloned_the_clone_is_selected_aa20e4")
          : t("residual.subtitle_profile_saved_e97253")
      );
      void qc.invalidateQueries({ queryKey: ["subtitle-profiles"] });
      void qc.invalidateQueries({ queryKey: ["subtitle-targets"] });
    },
    onError: (e: Error) => setError(e.message),
  });
  const busy = mutation.isPending || reloading || committed !== null;
  async function reconcileSaved() {
    if (!committed || mutation.isPending || reloading) return;
    setReloading(true);
    try {
      const saved = await savedProfile(committed);
      select(saved);
      setCommitted(null);
      setNotice(t("residual.saved_profile_reloaded_the_committed_change_is_selec_81490d"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setReloading(false);
    }
  }
  async function reload() {
    if (!selected || busy) return;
    setReloading(true);
    try {
      const result = await profiles.refetch();
      if (result.error) throw result.error;
      const saved = result.data?.profiles.find((p) => p.id === selected.id);
      if (!saved) throw new Error(t("subtitleProfiles.theSavedProfileIsNo"));
      select(saved);
      setNotice(t("residual.saved_profile_reloaded_unsaved_edits_were_discarded_c404af"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setReloading(false);
    }
  }
  function updateRequirement(index: number, patch: Partial<Draft["requirements"][number]>) {
    setDraft((d) => ({
      ...d,
      requirements: d.requirements.map((r, i) => (i === index ? { ...r, ...patch } : r)),
    }));
  }
  return (
    <div className="mt-4 space-y-4">
      <h3 className="font-semibold">{t("subtitleProfiles.subtitleProfiles")}</h3>
      {committed && (
        <div className="space-y-2 rounded-control border border-rule p-3">
          <p role="status">{t("subtitleProfiles.theProfileChangeIsSaved")}</p>
          <Button disabled={mutation.isPending || reloading} onClick={() => void reconcileSaved()}>
            {reloading ? t("subtitleProfiles.reloadingSavedProfile") : t("subtitleProfiles.retrySavedProfileReload")}
          </Button>
        </div>
      )}
      {profiles.isPending && <p role="status">{t("subtitleProfiles.loadingSubtitleProfiles")}</p>}
      {observe.error && (
        <p role="alert">{t("subtitleProfiles.couldNotVerifyExecutionMode", { message: observe.error.message })}</p>
      )}
      {profiles.error && <p role="alert">{t("subtitleProfiles.couldNotLoadProfiles", { message: profiles.error.message })}</p>}
      <Button disabled={busy || profiles.isFetching} onClick={() => void profiles.refetch()}>{t("subtitleProfiles.refreshProfileDirectory")}</Button>
      <div className="flex flex-wrap items-end gap-3">
        <label className="min-w-0 flex-1">{t("subtitleProfiles.savedProfile")}<SelectInput
            className="mt-1 w-full"
            value={selected?.id ?? ""}
            disabled={busy}
            onChange={(e) =>
              select(profiles.data?.profiles.find((p) => p.id === e.target.value) ?? null)
            }
          >
            <option value="">{t("subtitleProfiles.newProfile")}</option>
            {profiles.data?.profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.isDefault ? t("subtitleProfiles.default") : ""}
              </option>
            ))}
          </SelectInput>
        </label>
        <Button disabled={busy} onClick={() => select(null)}>{t("subtitleProfiles.newProfile")}</Button>
        {selected && (
          <Button disabled={busy} onClick={() => void reload()}>{t("subtitleProfiles.reloadSaved")}</Button>
        )}
      </div>
      {selected?.isDefault && (
        <p className="text-sm text-ink-3">{t("subtitleProfiles.defaultProfileUsedWhenNo")}</p>
      )}
      <p className="text-sm text-ink-3">{t("subtitleProfiles.selectingAProfileOrReloading")}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && canMutate) {
            setError(null);
            setNotice(null);
            mutation.mutate("save");
          }
        }}
      >
        <fieldset disabled={busy || !canMutate} className="min-w-0 space-y-4">
          <label className="block">{t("subtitleProfiles.profileName")}<TextInput
              className="mt-1 w-full"
              value={draft.name}
              maxLength={80}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </label>
          <div className="space-y-3">
            {draft.requirements.map((r, index) => (
              <fieldset key={index} className="min-w-0 rounded-control border border-rule p-3">
                <legend className="px-1 text-sm">{t("subtitleProfiles.requirement", { index: index + 1 })}</legend>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  <label>{t("subtitleProfiles.language")}<TextInput
                      className="mt-1 w-full"
                      placeholder="en"
                      value={r.language}
                      onChange={(e) => updateRequirement(index, { language: e.target.value })}
                    />
                  </label>
                  {(["forced", "hearingImpaired"] as const).map((flag) => (
                    <label key={flag}>
                      {flag === "forced" ? t("subtitleProfiles.forcedSubtitles") : t("subtitleProfiles.hearingImpairedSubtitles")}
                      <SelectInput
                        className="mt-1 w-full"
                        value={r[flag]}
                        onChange={(e) =>
                          updateRequirement(index, { [flag]: e.target.value as Flag })
                        }
                      >
                        <option value="no">{t("subtitleProfiles.exclude")}</option>
                        <option value="also">{t("subtitleProfiles.either")}</option>
                        <option value="only">{t("subtitleProfiles.require")}</option>
                      </SelectInput>
                    </label>
                  ))}
                  <label>{t("subtitleProfiles.minimumScorePoints")}<TextInput
                      className="mt-1 w-full"
                      type="number"
                      step="any"
                      value={r.minScore}
                      onChange={(e) => updateRequirement(index, { minScore: e.target.value })}
                    />
                  </label>
                  <label>{t("subtitleProfiles.upgradeCutoffScorePoints")}<TextInput
                      className="mt-1 w-full"
                      type="number"
                      step="any"
                      value={r.cutoffScore}
                      onChange={(e) => updateRequirement(index, { cutoffScore: e.target.value })}
                    />
                  </label>
                </div>
                {/* ST076: a scale of typical scores, so the minimum is not a number in the dark */}
                <div className="mt-3">
                  <p className="text-meta font-medium text-ink-2">{t("subtitleScale.heading")}</p>
                  <ul className="mt-1 grid gap-1 sm:grid-cols-2">
                    {subtitleScoreScale(r.minScore).map((row) => (
                      <li key={row.label} className="flex items-center gap-1.5 text-meta text-ink-3">
                        <UiIcon name={row.passes ? "check" : "close"} className={`text-meta ${row.passes ? "text-success" : "text-ink-3"}`} />
                        <span className="text-ink-2">{row.label}</span>
                        <span>· {t("subtitleScale.points", { points: row.points })}</span>
                        <span>· {row.passes ? t("subtitleScale.passes") : t("subtitleScale.rejected")}</span>
                      </li>
                    ))}
                  </ul>
                </div>
                <Button
                  type="button"
                  className="mt-3"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      requirements: draft.requirements.filter((_, i) => i !== index),
                    })
                  }
                >{t("subtitleProfiles.removeRequirement", { index: index + 1 })}
                </Button>
              </fieldset>
            ))}
            <Button
              type="button"
              onClick={() =>
                setDraft({ ...draft, requirements: [...draft.requirements, blankRequirement()] })
              }
            >{t("subtitleProfiles.addLanguageRequirement")}</Button>
          </div>
          <label className="block">{t("subtitleProfiles.audioExclusions")}<TextInput
              className="mt-1 w-full"
              placeholder={t("subtitleProfiles.enNl")}
              value={draft.audio}
              onChange={(e) => setDraft({ ...draft, audio: e.target.value })}
            />
            <span className="text-sm text-ink-3">{t("subtitleProfiles.commaSeparatedAudioLanguageTags")}</span>
          </label>
          <div className="space-y-2">
            <h4 className="font-medium">{t("flemishPreference.title")}</h4>
            <p className="text-sm text-ink-3">{t("flemishPreference.hint")}</p>
            <p className="text-sm text-ink-3">{t("flemishPreference.boundary")}</p>
            <Button type="button" disabled={flemishPreference.state !== "ready" || !flemishPreference.changed} onClick={() => {
              if (flemishPreference.state === "ready" && flemishPreference.changed) { setDraft({ ...draft, requirements: flemishPreference.requirements, equivalences: flemishPreference.equivalences }); setError(null); setNotice(t("flemishPreference.draftOnly")); }
            }}>{t("flemishPreference.use")}</Button>
            <p className="text-meta text-ink-3">{t(flemishPreference.state === "ready" ? flemishPreference.changed ? "flemishPreference.reviewSave" : "flemishPreference.present" : `flemishPreference.${flemishPreference.state}`)}</p>
          </div>
          <div className="space-y-3">
            <h4 className="font-medium">{t("subtitleProfiles.languageEquivalences")}</h4>
            <p className="text-sm text-ink-3">{t("subtitleProfiles.allowAlternativesToSatisfyA")}</p>
            {draft.equivalences.map((row, index) => (
              <div key={index} className="grid gap-3 rounded-control border border-rule p-3 sm:grid-cols-2">
                <label>{t("subtitleProfiles.requiredLanguage")}<TextInput
                    className="mt-1 w-full"
                    placeholder="pt"
                    value={row.language}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        equivalences: draft.equivalences.map((r, i) =>
                          i === index ? { ...r, language: e.target.value } : r
                        ),
                      })
                    }
                  />
                </label>
                <label>{t("subtitleProfiles.acceptedAlternatives")}<TextInput
                    className="mt-1 w-full"
                    placeholder={t("subtitleProfiles.ptBrPtPt")}
                    value={row.alternatives}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        equivalences: draft.equivalences.map((r, i) =>
                          i === index ? { ...r, alternatives: e.target.value } : r
                        ),
                      })
                    }
                  />
                </label>
                <Button
                  type="button"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      equivalences: draft.equivalences.filter((_, i) => i !== index),
                    })
                  }
                >{t("subtitleProfiles.removeEquivalence", { index: index + 1 })}
                </Button>
              </div>
            ))}
            <Button
              type="button"
              onClick={() =>
                setDraft({
                  ...draft,
                  equivalences: [...draft.equivalences, { language: "", alternatives: "" }],
                })
              }
            >{t("subtitleProfiles.addEquivalence")}</Button>
            {/* ST077: Flemish next to Dutch, each the fallback of the other */}
            {hasFlemishFallback(draft.equivalences) ? (
              <p className="text-meta text-ink-3">{t("flemish.present")}</p>
            ) : (
              <Button
                type="button"
                variant="ghost"
                onClick={() => setDraft({ ...draft, equivalences: withFlemishFallback(draft.equivalences) })}
              >{t("flemish.add")}</Button>
            )}
          </div>
          <DirtyFormActions dirty={JSON.stringify(draft) !== JSON.stringify(selected ? toDraft(selected) : blank())} revision={JSON.stringify(draft)} busy={busy} label={draft.name || t("subtitleProfiles.saveProfile")} onCancel={() => select(selected)} className="flex flex-wrap gap-2"><Button type="submit">
            {mutation.isPending ? t("subtitleProfiles.saving") : selected ? t("subtitleProfiles.saveProfile") : t("subtitleProfiles.createProfile")}
          </Button></DirtyFormActions>
        </fieldset>
      </form>
      {selected && (
        <fieldset
          disabled={busy || !canMutate}
          className="min-w-0 space-y-2 rounded-control border border-rule p-3"
        >
          <legend className="px-1">{t("subtitleProfiles.cloneSavedProfile")}</legend>
          <p className="text-sm text-ink-3">{t("subtitleProfiles.cloningCopiesTheSavedVersion")}</p>
          <label className="block">{t("subtitleProfiles.cloneName")}<TextInput
              className="mt-1 w-full"
              value={cloneName}
              maxLength={80}
              onChange={(e) => setCloneName(e.target.value)}
            />
          </label>
          <Button
            onClick={() => {
              if (!busy && canMutate) {
                setError(null);
                setNotice(null);
                mutation.mutate("clone");
              }
            }}
          >{t("subtitleProfiles.cloneProfile")}</Button>
        </fieldset>
      )}
      {!canMutate && (
        <p className="text-sm text-ink-3">{t("subtitleProfiles.anAdministratorInAnAuthorized2")}</p>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {t("subtitleProfiles.yourDraftIsPreserved", { error, selected: selected &&
            !committed &&
            t("residual.use_reload_saved_to_discard_edits_and_load_the_lates_6312fd") })}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
    </div>
  );
}
