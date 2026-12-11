import { t } from "../i18n/messages.js";
export type AddTitleDomain = "movie" | "series";

export interface AddRepresentationSlot {
  key: string;
  label: string;
  qualityProfileId: string | null;
  rootFolderId: string | null;
  clientTag?: string | null;
  lifecycle?: {
    subtitlesEnabled?: boolean;
    subtitleProfileId?: string | null;
  } | null;
}

export interface AddRepresentationProfile {
  id: string;
  name: string;
  domain: string;
  slots: AddRepresentationSlot[];
  isDefault: boolean;
  updatedAt: string;
}

export interface AddProfileReferences {
  qualityProfiles: readonly { id: string; name: string; isDefault?: boolean }[];
  rootFolders: readonly { id: string; label: string; domain?: string }[];
  subtitleProfiles: readonly { id: string; name: string; isDefault?: boolean }[];
}

export interface AddRepresentationSlotSummary {
  key: string;
  label: string;
  quality: string;
  root: string;
  subtitles: string;
}

export interface AddRepresentationProfileSummary {
  profile: AddRepresentationProfile;
  selectable: boolean;
  diagnostics: string[];
  slots: AddRepresentationSlotSummary[];
}

export function isAddRepresentationSelectionReady(input: {
  referencesReady: boolean;
  queriesPending: boolean;
  queriesFailed: boolean;
  selectedProfileId: string;
  selectedProfileSelectable: boolean;
  inheritedDefaultSelectable: boolean;
}): boolean {
  if (!input.referencesReady || input.queriesPending || input.queriesFailed) return false;
  return input.selectedProfileId
    ? input.selectedProfileSelectable
    : input.inheritedDefaultSelectable;
}

export function isAddSetupSelectionFailure(status: number, message: string): boolean {
  return (
    (status === 400 || status === 409) &&
    /representation profile|representation setup|representation slot|quality profile|root folder|subtitle profile/i.test(
      message
    )
  );
}

export function summarizeAddRepresentationProfile(
  profile: AddRepresentationProfile,
  domain: AddTitleDomain,
  references: AddProfileReferences
): AddRepresentationProfileSummary {
  const diagnostics: string[] = [];
  const qualityById = new Map(references.qualityProfiles.map((item) => [item.id, item]));
  const rootById = new Map(references.rootFolders.map((item) => [item.id, item]));
  const subtitleById = new Map(references.subtitleProfiles.map((item) => [item.id, item]));
  const defaultQuality = references.qualityProfiles.find((item) => item.isDefault);
  const defaultSubtitle = references.subtitleProfiles.find((item) => item.isDefault);

  if (profile.domain !== domain)
    diagnostics.push(t("residual.this_setup_is_for_value0_not_value1_748503", { value0: profile.domain, value1: domain }));
  if (!profile.id) diagnostics.push(t("residual.the_setup_has_no_identifier_918523"));
  if (!profile.updatedAt) diagnostics.push(t("residual.the_setup_revision_is_unavailable_4293b1"));
  if (!Array.isArray(profile.slots) || profile.slots.length === 0)
    diagnostics.push(t("residual.the_setup_has_no_representation_slots_04777c"));
  const aliases = new Set<string>();
  for (const slot of Array.isArray(profile.slots) ? profile.slots : []) {
    const slotKey = slot.key;
    const clientTag = slot.clientTag ?? slotKey;
    for (const alias of new Set([slotKey, clientTag])) {
      if (typeof alias !== "string" || !alias.trim()) {
        diagnostics.push(t("residual.the_setup_contains_an_invalid_slot_routing_label_664594"));
      } else if (aliases.has(alias)) {
        diagnostics.push(t("residual.the_setup_contains_ambiguous_slot_routing_labels_978a0a"));
      } else {
        aliases.add(alias);
      }
    }
  }

  const slots = (Array.isArray(profile.slots) ? profile.slots : []).map((slot) => {
    let quality: string;
    if (slot.qualityProfileId === null) {
      quality = defaultQuality
        ? t("residual.installation_default_value0_694151", { value0: defaultQuality.name })
        : t("residual.installation_default_quality_c8ce45");
    } else {
      const found = qualityById.get(slot.qualityProfileId);
      quality = found?.name ?? t("residual.unknown_quality_profile_value0_445a6d", { value0: slot.qualityProfileId });
      if (!found)
        diagnostics.push(t("residual.slot_value0_references_an_unknown_quality_profile_82c2ac", { value0: slot.label || slot.key }));
    }

    let root: string;
    if (slot.rootFolderId === null) {
      root = "Domain default root";
    } else {
      const found = rootById.get(slot.rootFolderId);
      root = found?.label ?? t("residual.unknown_root_folder_value0_727b8f", { value0: slot.rootFolderId });
      if (!found || (found.domain !== undefined && found.domain !== domain))
        diagnostics.push(t("residual.slot_value0_references_an_unavailable_root_folder_86f8f6", { value0: slot.label || slot.key }));
    }

    const lifecycle = slot.lifecycle;
    let subtitleName: string | undefined;
    if (lifecycle?.subtitleProfileId !== null && lifecycle?.subtitleProfileId !== undefined) {
      subtitleName = subtitleById.get(lifecycle.subtitleProfileId)?.name;
      if (!subtitleName)
        diagnostics.push(
          t("residual.slot_value0_references_an_unknown_subtitle_profile_721d21", { value0: slot.label || slot.key })
        );
    }
    let subtitles: string;
    if (lifecycle?.subtitlesEnabled === false) {
      subtitles = "Subtitles disabled";
    } else if (lifecycle?.subtitleProfileId) {
      subtitles = subtitleName ?? t("residual.unknown_subtitle_profile_value0_710ab2", { value0: lifecycle.subtitleProfileId });
    } else {
      subtitles = defaultSubtitle
        ? t("residual.installation_default_value0_694151", { value0: defaultSubtitle.name })
        : t("residual.installation_subtitle_default_5f3bd8");
    }

    return {
      key: slot.key,
      label: slot.label || slot.key,
      quality,
      root,
      subtitles,
    };
  });

  return { profile, selectable: diagnostics.length === 0, diagnostics, slots };
}

export function buildAddRepresentationSelection(
  selectedProfileId: string,
  profiles: readonly AddRepresentationProfileSummary[]
): { representationProfileId: string | null; expectedRepresentationProfileUpdatedAt?: string } {
  if (!selectedProfileId) return { representationProfileId: null };

  const selected = profiles.find((candidate) => candidate.profile.id === selectedProfileId);
  if (!selected || !selected.selectable)
    throw new Error(t("residual.review_the_representation_setup_and_its_current_refe_7f2f1a"));

  return {
    representationProfileId: selected.profile.id,
    expectedRepresentationProfileUpdatedAt: selected.profile.updatedAt,
  };
}
