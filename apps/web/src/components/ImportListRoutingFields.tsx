import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { listHasFolderChoice } from "../lib/import-list-form.js";
import { t } from "../i18n/messages.js";
import { FormField, SelectInput } from "./ui/index.js";

interface Choice {
  id: string;
  label: string;
}

/** A saved choice that is not on offer stays visible, so saving never silently drops it. */
function ChoiceOptions({
  value,
  choices,
  emptyLabel,
}: {
  value: string;
  choices: Choice[] | undefined;
  emptyLabel: string;
}) {
  return (
    <>
      <option value="">{emptyLabel}</option>
      {value && !choices?.some((choice) => choice.id === value) ? (
        <option value={value}>
          {choices ? t("importListsPage.choiceGone") : t("importListsPage.choiceSaved")}
        </option>
      ) : null}
      {choices?.map((choice) => (
        <option key={choice.id} value={choice.id}>
          {choice.label}
        </option>
      ))}
    </>
  );
}

/** Where titles a list adds go, and in which quality. Empty keeps the library's defaults. */
export function ImportListRoutingFields({
  domain,
  targetRoot,
  qualityProfileId,
  onChange,
}: {
  domain: string;
  targetRoot: string;
  qualityProfileId: string;
  onChange: (patch: { targetRoot?: string; qualityProfileId?: string }) => void;
}) {
  const hasFolderChoice = listHasFolderChoice(domain);
  const folders = useQuery({
    queryKey: ["root-folders", domain],
    queryFn: () =>
      api<{ rootFolders: { id: string; label: string; path: string }[] }>(
        `/root-folders?domain=${encodeURIComponent(domain)}`
      ),
    enabled: hasFolderChoice,
  });
  const profiles = useQuery({
    queryKey: ["policy-profiles"],
    queryFn: () =>
      api<{ profiles: { id: string; name: string; archivedAt?: string | null }[] }>(
        "/policy/profiles"
      ),
  });
  return (
    <>
      {hasFolderChoice ? (
        <FormField
          label={t("importListsPage.targetFolder")}
          htmlFor="list-target-folder"
          hint={t("importListsPage.targetFolderHint")}
          error={folders.isError ? t("importListsPage.choicesFailed") : null}
        >
          <SelectInput
            id="list-target-folder"
            value={targetRoot}
            onChange={(e) => onChange({ targetRoot: e.target.value })}
          >
            <ChoiceOptions
              value={targetRoot}
              emptyLabel={t("importListsPage.defaultFolder")}
              choices={folders.data?.rootFolders.map((root) => ({
                id: root.id,
                label: `${root.label} — ${root.path}`,
              }))}
            />
          </SelectInput>
        </FormField>
      ) : null}
      <FormField
        label={t("importListsPage.qualityProfile")}
        htmlFor="list-quality-profile"
        hint={t("importListsPage.qualityProfileHint")}
        error={profiles.isError ? t("importListsPage.choicesFailed") : null}
      >
        <SelectInput
          id="list-quality-profile"
          value={qualityProfileId}
          onChange={(e) => onChange({ qualityProfileId: e.target.value })}
        >
          <ChoiceOptions
            value={qualityProfileId}
            emptyLabel={t("importListsPage.defaultProfile")}
            // an archived profile is only offered where it is already in use
            choices={profiles.data?.profiles
              .filter((profile) => !profile.archivedAt || profile.id === qualityProfileId)
              .map((profile) => ({ id: profile.id, label: profile.name }))}
          />
        </SelectInput>
      </FormField>
    </>
  );
}
