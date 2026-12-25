import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { mixedReadScope, useSession } from "../auth.js";
import { requireLibraryBatchAuthority } from "../lib/library-batch-authority.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import {
  activeOptInCount,
  describeUpgradeStop,
  floorGib,
  parseBonus,
  parseFloorGib,
  REVISION_PREFERENCES,
  type RevisionPreference,
  parseYears,
  readAcquisitionOptIns,
  type AcquisitionOptIns,
  type UpgradeStopRule,
} from "../lib/acquisition-opt-ins.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, QueryErrorState, SelectInput, TextInput, Toggle } from "./ui/index.js";

type Update =
  | { key: "holdGrabs"; enabled: boolean }
  | { key: "tagSubtitleProfile"; rule: { tagId: number; profileId: string } | null }
  | { key: "foreignAudioSubtitleProfile"; profileId: string | null }
  | { key: "familyDutchAudioScore"; score: number | null }
  | { key: "importMinFreeSpace"; bytes: number | null }
  | { key: "revisionPreference"; library: "movie" | "series"; value: RevisionPreference | null }
  | { key: "upgradeStop"; qualityProfileId: string; rule: UpgradeStopRule | null };

/**
 * FE014 / FE021 / FE022 / FE082 — opt-in acquisition rules. All are off until switched on here;
 * every change is an ordinary guarded settings write (refused under Observe).
 */
export function AcquisitionOptInsPanel() {
  const session = useSession();
  const [open, setOpen] = useState(false);
  const scope = mixedReadScope(session.isSuccess ? session.data : null);
  if (!scope || session.data?.user.role !== "admin") return null;
  // Read only when opened, like the add-defaults panel above it.
  return (
    <details className="mt-8 border-t border-rule py-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-ui font-semibold">{t("acquisitionOptIns.title")}</summary>
      <p className="mt-1 text-meta text-ink-3">{t("acquisitionOptIns.description")}</p>
      {open ? <AdminAcquisitionOptIns key={JSON.stringify(scope)} scope={scope} /> : null}
    </details>
  );
}

function AdminAcquisitionOptIns({ scope }: { scope: readonly [string, boolean] }) {
  const qc = useQueryClient();
  const observe = useObserveMode();
  const blocked = !observe.mutationsAllowed;
  const queryKey = ["acquisition-opt-ins", ...scope];
  const optIns = useQuery({
    queryKey,
    queryFn: async ({ signal }) => readAcquisitionOptIns(await api<unknown>("/acquisition/opt-ins", { signal })),
  });
  const save = useMutation({
    mutationFn: async (update: Update) => {
      requireLibraryBatchAuthority(qc, scope, true);
      return readAcquisitionOptIns(await api<unknown>("/acquisition/opt-ins", { method: "PUT", body: JSON.stringify(update) }));
    },
    onSuccess: (data) => qc.setQueryData(queryKey, data),
  });
  return (
    <div id="acquisition-opt-ins" className="mt-4">
      {optIns.isPending ? <p role="status">{t("common.loading")}</p> : optIns.isError ? (
          <QueryErrorState error={optIns.error} onRetry={() => void optIns.refetch()} code="OPT-INS" />
        ) : (
          <div className="space-y-6 text-meta">
            <p>{t("acquisitionOptIns.active", { count: activeOptInCount(optIns.data) })}</p>
            {blocked && <p className="border-l-4 border-warning bg-warning/10 px-3 py-2">{t("acquisitionOptIns.observeBlocked")}</p>}
            {save.isError && <p role="alert" className="text-danger">{save.error instanceof Error ? save.error.message : t("acquisitionOptIns.saveFailed")}</p>}
            <ImportFloorRule data={optIns.data} disabled={blocked || save.isPending} onSave={(update) => save.mutate(update)} />
            <RevisionPreferenceRule data={optIns.data} disabled={blocked || save.isPending} onSave={(update) => save.mutate(update)} />
            <HoldGrabsRule data={optIns.data} disabled={blocked || save.isPending} onSave={(update) => save.mutate(update)} />
            <TagSubtitleRule key={JSON.stringify([optIns.data.tagSubtitleProfile, optIns.data.tagSubtitleProfileInvalid])}
              data={optIns.data} disabled={blocked || save.isPending} onSave={(update) => save.mutate(update)} />
            <ForeignAudioRule data={optIns.data} disabled={blocked || save.isPending} onSave={(update) => save.mutate(update)} />
            <FamilyAudioRule data={optIns.data} disabled={blocked || save.isPending} onSave={(update) => save.mutate(update)} />
            <UpgradeStopRules data={optIns.data} disabled={blocked || save.isPending} onSave={(update) => save.mutate(update)} />
          </div>
        )}
    </div>
  );
}

interface RuleProps {
  data: AcquisitionOptIns;
  disabled: boolean;
  onSave: (update: Update) => void;
}

function ImportFloorRule({ data, disabled, onSave }: RuleProps) {
  const floor = data.importMinFreeSpace;
  const shown = floor.bytes === null ? "" : floorGib(floor.bytes);
  const [raw, setRaw] = useState(shown);
  useEffect(() => setRaw(shown), [shown]);
  const parsed = parseFloorGib(raw);
  const appName = (app: string) => app.charAt(0).toUpperCase() + app.slice(1);
  return (
    <section aria-labelledby="opt-in-floor-heading">
      <h3 id="opt-in-floor-heading" className="text-ui font-semibold">{t("acquisitionOptIns.floor.title")}</h3>
      <p className="mb-2 text-ink-2">{t("acquisitionOptIns.floor.explain")}</p>
      <p className="mb-2">{floor.bytes === null
        ? t("acquisitionOptIns.floor.default", { gib: floorGib(floor.defaultBytes) })
        : t("acquisitionOptIns.floor.current", { gib: floorGib(floor.bytes) })}</p>
      <div className="flex flex-wrap items-end gap-2">
        <FormField label={t("acquisitionOptIns.floor.gib")} htmlFor="opt-in-floor-gib" hint={t("acquisitionOptIns.floor.gibHint")}
          error={parsed === "invalid" ? t("acquisitionOptIns.floor.invalid") : null}>
          <TextInput id="opt-in-floor-gib" inputMode="decimal" value={raw} disabled={disabled} onChange={(event) => setRaw(event.target.value)} />
        </FormField>
        <Button variant="secondary" disabled={disabled || parsed === "invalid" || parsed === floor.bytes}
          onClick={() => parsed !== "invalid" && onSave({ key: "importMinFreeSpace", bytes: parsed })}>{t("acquisitionOptIns.save")}</Button>
      </div>
      {floor.donors.length > 0 && (
        <ul className="mt-2 space-y-1">
          {floor.donors.map((donor) => (
            <li key={`${donor.app}:${donor.location}`} className="flex flex-wrap items-center gap-2 text-ink-2">
              <span>{t("acquisitionOptIns.floor.donor", { app: appName(donor.app), gib: floorGib(donor.bytes) })}</span>
              {donor.bytes !== floor.bytes && (
                <Button variant="secondary" disabled={disabled}
                  aria-label={t("acquisitionOptIns.floor.adoptFrom", { app: appName(donor.app) })}
                  onClick={() => onSave({ key: "importMinFreeSpace", bytes: donor.bytes })}>{t("acquisitionOptIns.floor.adopt")}</Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const DONOR_LIBRARY: Record<string, "movie" | "series"> = { radarr: "movie", sonarr: "series" };

function RevisionPreferenceRule({ data, disabled, onSave }: RuleProps) {
  const setting = data.revisionPreference;
  const appName = (app: string) => app.charAt(0).toUpperCase() + app.slice(1);
  return (
    <section aria-labelledby="opt-in-revision-heading">
      <h3 id="opt-in-revision-heading" className="text-ui font-semibold">{t("acquisitionOptIns.revision.title")}</h3>
      <p className="mb-2 text-ink-2">{t("acquisitionOptIns.revision.explain")}</p>
      <div className="flex flex-wrap items-end gap-4">
        {(["movie", "series"] as const).map((library) => (
          <FormField key={library} label={t(`acquisitionOptIns.revision.${library}`)} htmlFor={`opt-in-revision-${library}`}>
            <SelectInput id={`opt-in-revision-${library}`} value={setting[library] ?? "preferAndUpgrade"} disabled={disabled}
              onChange={(event) => onSave({ key: "revisionPreference", library, value: event.target.value as RevisionPreference })}>
              {REVISION_PREFERENCES.map((value) => <option key={value} value={value}>{t(`acquisitionOptIns.revision.value.${value}`)}</option>)}
            </SelectInput>
          </FormField>
        ))}
      </div>
      {setting.donors.length > 0 && (
        <ul className="mt-2 space-y-1">
          {setting.donors.map((donor) => {
            const library = DONOR_LIBRARY[donor.app];
            if (!library) return null;
            return (
              <li key={`${donor.app}:${donor.location}`} className="flex flex-wrap items-center gap-2 text-ink-2">
                <span>{t("acquisitionOptIns.revision.donor", { app: appName(donor.app), value: t(`acquisitionOptIns.revision.value.${donor.value}`) })}</span>
                {donor.value !== (setting[library] ?? "preferAndUpgrade") && (
                  <Button variant="secondary" disabled={disabled}
                    aria-label={t("acquisitionOptIns.revision.adoptFrom", { app: appName(donor.app) })}
                    onClick={() => onSave({ key: "revisionPreference", library, value: donor.value })}>{t("acquisitionOptIns.floor.adopt")}</Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function HoldGrabsRule({ data, disabled, onSave }: RuleProps) {
  return (
    <section aria-labelledby="opt-in-hold-heading">
      <h3 id="opt-in-hold-heading" className="text-ui font-semibold">{t("acquisitionOptIns.hold.title")}</h3>
      <p className="mb-2 text-ink-2">{t("acquisitionOptIns.hold.explain")}</p>
      <Toggle id="opt-in-hold" label={t("acquisitionOptIns.hold.toggle")} checked={data.holdGrabs} disabled={disabled}
        onChange={(enabled) => onSave({ key: "holdGrabs", enabled })} />
    </section>
  );
}

export function TagSubtitleRule({ data, disabled, onSave }: RuleProps) {
  const saved = data.tagSubtitleProfile;
  const invalid = data.tagSubtitleProfileInvalid;
  const [tag, setTag] = useState(String(saved?.tagId ?? ""));
  const [profile, setProfile] = useState(saved?.profileId ?? "");
  const tagId = data.subtitleTags.find((row) => String(row.id) === tag)?.id;
  const profileId = data.languageProfiles.find((row) => row.id === profile)?.id;
  const changed = invalid || tagId !== saved?.tagId || profileId !== saved?.profileId;
  return (
    <section aria-labelledby="opt-in-tag-heading">
      <h3 id="opt-in-tag-heading" className="text-ui font-semibold">{t("acquisitionOptIns.tag.title")}</h3>
      <p className="mb-2 text-ink-2">{t("acquisitionOptIns.tag.explain")}</p>
      {invalid && <p role="alert" className="mb-2 text-warning">{t("acquisitionOptIns.tag.invalid")}</p>}
      {(!data.subtitleTags.length || !data.languageProfiles.length) &&
        <p className="mb-2 text-ink-2">{t("acquisitionOptIns.tag.empty")}</p>}
      <div className="flex flex-wrap items-end gap-2">
        <FormField label={t("acquisitionOptIns.tag.label")} htmlFor="opt-in-tag">
          <SelectInput id="opt-in-tag" value={tagId ?? ""} disabled={disabled || !data.subtitleTags.length}
            onChange={(event) => setTag(event.target.value)}>
            <option value="">{t("acquisitionOptIns.tag.chooseTag")}</option>
            {data.subtitleTags.map((row) => <option key={row.id} value={row.id}>{row.label}</option>)}
          </SelectInput>
        </FormField>
        <FormField label={t("acquisitionOptIns.tag.profile")} htmlFor="opt-in-tag-profile">
          <SelectInput id="opt-in-tag-profile" value={profileId ?? ""} disabled={disabled || !data.languageProfiles.length}
            onChange={(event) => setProfile(event.target.value)}>
            <option value="">{t("acquisitionOptIns.tag.chooseProfile")}</option>
            {data.languageProfiles.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
          </SelectInput>
        </FormField>
        <Button variant="secondary" disabled={disabled || !tagId || !profileId || !changed}
          onClick={() => tagId && profileId && onSave({ key: "tagSubtitleProfile", rule: { tagId, profileId } })}>
          {t("acquisitionOptIns.save")}
        </Button>
        {(saved || invalid) && <Button variant="secondary" disabled={disabled}
          onClick={() => onSave({ key: "tagSubtitleProfile", rule: null })}>{t("acquisitionOptIns.tag.disable")}</Button>}
      </div>
    </section>
  );
}

function ForeignAudioRule({ data, disabled, onSave }: RuleProps) {
  const [choice, setChoice] = useState(data.foreignAudioSubtitleProfile?.id ?? "");
  useEffect(() => setChoice(data.foreignAudioSubtitleProfile?.id ?? ""), [data.foreignAudioSubtitleProfile?.id]);
  return (
    <section aria-labelledby="opt-in-foreign-heading">
      <h3 id="opt-in-foreign-heading" className="text-ui font-semibold">{t("acquisitionOptIns.foreign.title")}</h3>
      <p className="mb-2 text-ink-2">{t("acquisitionOptIns.foreign.explain")}</p>
      {data.foreignAudioSubtitleProfile?.missing && <p role="alert" className="mb-2 text-warning">{t("acquisitionOptIns.foreign.missing")}</p>}
      <div className="flex flex-wrap items-end gap-2">
        <FormField label={t("acquisitionOptIns.foreign.profile")} htmlFor="opt-in-foreign-profile">
          <SelectInput id="opt-in-foreign-profile" value={choice} disabled={disabled} onChange={(event) => setChoice(event.target.value)}>
            <option value="">{t("acquisitionOptIns.foreign.off")}</option>
            {data.languageProfiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
          </SelectInput>
        </FormField>
        <Button variant="secondary" disabled={disabled || choice === (data.foreignAudioSubtitleProfile?.id ?? "")}
          onClick={() => onSave({ key: "foreignAudioSubtitleProfile", profileId: choice || null })}>{t("acquisitionOptIns.save")}</Button>
      </div>
    </section>
  );
}

function FamilyAudioRule({ data, disabled, onSave }: RuleProps) {
  const [raw, setRaw] = useState(data.familyDutchAudioScore === null ? "" : String(data.familyDutchAudioScore));
  useEffect(() => setRaw(data.familyDutchAudioScore === null ? "" : String(data.familyDutchAudioScore)), [data.familyDutchAudioScore]);
  const parsed = parseBonus(raw);
  return (
    <section aria-labelledby="opt-in-family-heading">
      <h3 id="opt-in-family-heading" className="text-ui font-semibold">{t("acquisitionOptIns.family.title")}</h3>
      <p className="mb-2 text-ink-2">{t("acquisitionOptIns.family.explain")}</p>
      <div className="flex flex-wrap items-end gap-2">
        <FormField label={t("acquisitionOptIns.family.score")} htmlFor="opt-in-family-score" hint={t("acquisitionOptIns.family.scoreHint")}
          error={parsed === "invalid" ? t("acquisitionOptIns.family.invalid") : null}>
          <TextInput id="opt-in-family-score" inputMode="numeric" value={raw} disabled={disabled} onChange={(event) => setRaw(event.target.value)} />
        </FormField>
        <Button variant="secondary" disabled={disabled || parsed === "invalid" || parsed === data.familyDutchAudioScore}
          onClick={() => parsed !== "invalid" && onSave({ key: "familyDutchAudioScore", score: parsed })}>{t("acquisitionOptIns.save")}</Button>
      </div>
    </section>
  );
}

function UpgradeStopRules({ data, disabled, onSave }: RuleProps) {
  return (
    <section aria-labelledby="opt-in-upgrade-heading">
      <h3 id="opt-in-upgrade-heading" className="text-ui font-semibold">{t("acquisitionOptIns.upgrade.title")}</h3>
      <p className="mb-2 text-ink-2">{t("acquisitionOptIns.upgrade.explain")}</p>
      {data.qualityProfiles.length === 0 ? <p>{t("acquisitionOptIns.upgrade.noProfiles")}</p> : (
        <ul className="space-y-3">
          {data.qualityProfiles.map((profile) => (
            <UpgradeStopRow key={profile.id} profile={profile} rule={data.upgradeStop[profile.id]} disabled={disabled} onSave={onSave} />
          ))}
        </ul>
      )}
    </section>
  );
}

function UpgradeStopRow({ profile, rule, disabled, onSave }: { profile: { id: string; name: string }; rule: UpgradeStopRule | undefined; disabled: boolean; onSave: (update: Update) => void }) {
  const [watched, setWatched] = useState(rule?.watched ?? false);
  const [years, setYears] = useState(rule?.afterYears ? String(rule.afterYears) : "");
  useEffect(() => {
    setWatched(rule?.watched ?? false);
    setYears(rule?.afterYears ? String(rule.afterYears) : "");
  }, [rule?.watched, rule?.afterYears]);
  const parsedYears = parseYears(years);
  const unchanged = watched === (rule?.watched ?? false) && parsedYears === (rule?.afterYears ?? null);
  const id = `opt-in-upgrade-${profile.id}`;
  return (
    <li className="rounded-control border border-rule p-2">
      <p className="font-medium">{profile.name}</p>
      <p className="text-ink-2">{describeUpgradeStop(rule)}</p>
      <div className="mt-1 flex flex-wrap items-end gap-3">
        <Toggle id={`${id}-watched`} label={t("acquisitionOptIns.upgrade.watched")} checked={watched} disabled={disabled} onChange={setWatched} />
        <FormField label={t("acquisitionOptIns.upgrade.years")} htmlFor={`${id}-years`} hint={t("acquisitionOptIns.upgrade.yearsHint")}
          error={parsedYears === "invalid" ? t("acquisitionOptIns.upgrade.yearsInvalid") : null}>
          <TextInput id={`${id}-years`} inputMode="numeric" value={years} disabled={disabled} onChange={(event) => setYears(event.target.value)} />
        </FormField>
        <Button variant="secondary" disabled={disabled || parsedYears === "invalid" || unchanged}
          aria-label={t("acquisitionOptIns.upgrade.saveFor", { name: profile.name })}
          onClick={() => parsedYears !== "invalid" && onSave({ key: "upgradeStop", qualityProfileId: profile.id, rule: !watched && parsedYears === null ? null : { watched, afterYears: parsedYears } })}>
          {t("acquisitionOptIns.save")}
        </Button>
      </div>
    </li>
  );
}
