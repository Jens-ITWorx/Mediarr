import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { parseRestrictionTagOptions } from "../lib/restriction-tag-options.js";
import { Button, SelectInput } from "./ui/index.js";

export interface TagProfileRule {
  tagId: number;
  qualityProfileId: string;
}

/**
 * Automatic tags (Radarr/Sonarr "Auto Tagging" on a quality profile): every item using the quality
 * profile counts as carrying the tag when a delay profile is chosen, also items added later.
 */
export function DelayTagRules({
  rules,
  revision,
  blocked,
}: {
  rules: TagProfileRule[];
  revision: string;
  blocked: string | null;
}) {
  const id = useId();
  const qc = useQueryClient();
  const [tagId, setTagId] = useState("");
  const [profileId, setProfileId] = useState("");
  const tags = useQuery({
    queryKey: ["delay-profile-tags"],
    queryFn: async ({ signal }) => {
      const snapshot = parseRestrictionTagOptions(
        await api<unknown>("/policy/release-restrictions/scopes", { signal })
      );
      if (!snapshot) throw new Error(t("restrictionTags.invalid"));
      return snapshot;
    },
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const profiles = useQuery({
    queryKey: ["delay-tag-rule-profiles"],
    queryFn: () => api<{ profiles: { id: string; name: string }[] }>("/policy/profiles"),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const save = useMutation({
    mutationFn: (next: TagProfileRule[]) =>
      api<unknown>("/studio/delay-profiles/tag-rules", {
        method: "PUT",
        body: JSON.stringify({ rules: next, expectedRevision: revision }),
      }),
    onSuccess: (data) => {
      qc.setQueryData(["delay-profiles"], data);
      setTagId("");
      setProfileId("");
      void qc.invalidateQueries({ queryKey: ["resources", "waiting"] });
    },
  });
  const tagLabel = (value: number) =>
    tags.data?.tags.find((tag) => tag.id === value)?.label ?? t("delayScope.unknownTag", { id: value });
  const profileName = (value: string) =>
    profiles.data?.profiles.find((profile) => profile.id === value)?.name ?? t("delayTagRules.unknownProfile");
  const disabled = !!blocked || save.isPending;
  const add = () => {
    const tag = Number(tagId);
    if (!Number.isSafeInteger(tag) || tag <= 0 || !profileId) return;
    if (rules.some((rule) => rule.tagId === tag && rule.qualityProfileId === profileId)) return;
    save.mutate([...rules, { tagId: tag, qualityProfileId: profileId }]);
  };
  return (
    <section aria-labelledby={`${id}-title`} className="mt-4 space-y-2 border-t border-line pt-3">
      <h3 id={`${id}-title`} className="text-sm font-medium">
        {t("delayTagRules.title")}
      </h3>
      <p className="text-sm text-ink-3">{t("delayTagRules.hint")}</p>
      {rules.length === 0 ? (
        <p className="text-sm text-ink-3">{t("delayTagRules.none")}</p>
      ) : (
        <ul className="space-y-1 text-sm">
          {rules.map((rule) => (
            <li key={`${rule.tagId}:${rule.qualityProfileId}`} className="flex flex-wrap items-center gap-2">
              <span>
                {t("delayTagRules.rule", {
                  tag: tagLabel(rule.tagId),
                  profile: profileName(rule.qualityProfileId),
                })}
              </span>
              <Button
                disabled={disabled}
                onClick={() =>
                  save.mutate(
                    rules.filter(
                      (other) =>
                        other.tagId !== rule.tagId || other.qualityProfileId !== rule.qualityProfileId
                    )
                  )
                }
              >
                {t("delayTagRules.remove")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-sm">
          {t("delayTagRules.tag")}
          <SelectInput value={tagId} disabled={disabled || !tags.data} onChange={(event) => setTagId(event.target.value)}>
            <option value="">{t("delayTagRules.choose")}</option>
            {tags.data?.tags.map((tag) => (
              <option key={tag.id} value={String(tag.id)}>
                {tag.label}
              </option>
            ))}
          </SelectInput>
        </label>
        <label className="text-sm">
          {t("delayTagRules.profile")}
          <SelectInput value={profileId} disabled={disabled || !profiles.data} onChange={(event) => setProfileId(event.target.value)}>
            <option value="">{t("delayTagRules.choose")}</option>
            {profiles.data?.profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </SelectInput>
        </label>
        <Button disabled={disabled || !tagId || !profileId} onClick={add}>
          {t("delayTagRules.add")}
        </Button>
      </div>
      {blocked && <p className="text-sm text-ink-3">{blocked}</p>}
      {save.isError && <p role="alert">{save.error.message}</p>}
    </section>
  );
}
