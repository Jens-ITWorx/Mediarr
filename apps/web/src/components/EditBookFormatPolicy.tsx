import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  availableBookQualityProfiles,
  type BookQualityProfileChoice,
} from "../lib/book-format-policy.js";
import { Button, SelectInput } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { t } from "../i18n/messages.js";

export interface BookFormatPolicySave {
  targetId: string;
  expectedQualityProfileId: string | null;
  qualityProfileId: string | null;
  isCurrent: () => boolean;
}

/** Assign one shared Quality profile to a persisted Book format target. */
export function EditBookFormatPolicy({
  targetId,
  format,
  qualityProfileId,
  disabled,
  disabledReason,
  profiles,
  profilesLoading,
  profilesError,
  refreshProfiles,
  onSave,
}: {
  targetId: string;
  format: string;
  qualityProfileId: unknown;
  disabled: boolean;
  disabledReason: string;
  profiles: readonly BookQualityProfileChoice[] | null;
  profilesLoading: boolean;
  profilesError: boolean;
  refreshProfiles: () => Promise<BookQualityProfileChoice[] | null>;
  onSave: (change: BookFormatPolicySave) => Promise<void>;
}) {
  const formId = useId();
  const [open, setOpen] = useState(false);
  const [draftProfileId, setDraftProfileId] = useState("");
  const [review, setReview] = useState<{
    expectedQualityProfileId: string | null;
    qualityProfileId: string | null;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const generation = useRef(0);

  useEffect(() => {
    generation.current += 1;
    return () => {
      generation.current += 1;
    };
  }, [targetId, format]);

  const currentKnown =
    qualityProfileId === null ||
    (typeof qualityProfileId === "string" && qualityProfileId.trim().length > 0);
  const currentId = currentKnown && typeof qualityProfileId === "string" ? qualityProfileId : null;
  const activeProfiles = profiles ? availableBookQualityProfiles(profiles) : [];
  const currentProfile = profiles?.find((profile) => profile.id === currentId);
  const currentLabel = !currentKnown
    ? t("editBookFormatPolicy.assignmentUnavailable")
    : currentId === null
      ? t("editBookFormatPolicy.useDefault")
      : currentProfile
        ? `${currentProfile.name}${currentProfile.archivedAt ? " (archived)" : ""}`
        : t("editBookFormatPolicy.assignedQualityProfileUnavailable");
  const selectedId = draftProfileId === "" ? null : draftProfileId;
  const selectedKnown =
    selectedId === null || activeProfiles.some((profile) => profile.id === selectedId);
  const reviewCurrent = Boolean(
    review &&
    currentKnown &&
    review.expectedQualityProfileId === currentId &&
    review.qualityProfileId === selectedId
  );
  const identityKnown = typeof targetId === "string" && targetId.trim().length > 0;
  const blocked =
    disabled || !identityKnown || !currentKnown || profilesLoading || profilesError || !profiles;
  const formatLabel = format.toUpperCase();

  const close = () => {
    if (!pending) {
      generation.current += 1;
      setOpen(false);
      setReview(null);
    }
  };

  const startReview = async (event: FormEvent) => {
    event.preventDefault();
    if (blocked || pending || !currentKnown || !selectedKnown || selectedId === currentId) return;
    const currentGeneration = generation.current;
    setError(null);
    setSaved(false);
    const fresh = await refreshProfiles();
    if (generation.current !== currentGeneration) return;
    if (!fresh) {
      setError(t("residual.quality_profiles_could_not_be_refreshed_retry_before_42b0c2"));
      return;
    }
    if (
      selectedId !== null &&
      !availableBookQualityProfiles(fresh).some((item) => item.id === selectedId)
    ) {
      setError(
        t("residual.that_quality_profile_is_missing_or_archived_choose_a_6933f3")
      );
      return;
    }
    if (!currentKnown) {
      setError(t("residual.the_current_assignment_is_unavailable_refresh_this_b_e105c2"));
      return;
    }
    setReview({ expectedQualityProfileId: currentId, qualityProfileId: selectedId });
  };

  const save = async () => {
    if (
      blocked ||
      pending ||
      !review ||
      !reviewCurrent ||
      !selectedKnown ||
      !currentKnown ||
      review.qualityProfileId === review.expectedQualityProfileId
    )
      return;
    const currentGeneration = generation.current;
    setPending(true);
    setError(null);
    const fresh = await refreshProfiles();
    if (generation.current !== currentGeneration) {
      setPending(false);
      return;
    }
    if (
      !fresh ||
      (review.qualityProfileId !== null &&
        !availableBookQualityProfiles(fresh).some((item) => item.id === review.qualityProfileId))
    ) {
      setPending(false);
      setReview(null);
      setError(
        t("residual.quality_profile_authority_changed_or_could_not_be_re_eeeecc")
      );
      return;
    }
    const change: BookFormatPolicySave = {
      targetId,
      expectedQualityProfileId: review.expectedQualityProfileId,
      qualityProfileId: review.qualityProfileId,
      isCurrent: () => generation.current === currentGeneration,
    };
    try {
      await onSave(change);
      if (generation.current === currentGeneration) {
        setReview(null);
        setOpen(false);
        setSaved(true);
      }
    } catch (cause) {
      if (generation.current === currentGeneration) {
        setReview(null);
        setError(
          cause instanceof Error ? cause.message : t("residual.the_quality_profile_could_not_be_saved_670871")
        );
      }
    } finally {
      if (generation.current === currentGeneration) setPending(false);
    }
  };

  const openEditor = () => {
    generation.current += 1;
    setDraftProfileId(currentId ?? "");
    setReview(null);
    setError(null);
    setSaved(false);
    setOpen(true);
  };

  const formatDirty = selectedId !== currentId;
  const footerActions = (
    <DirtyFormActions surface="dialog" dirty={formatDirty} busy={pending} label={t("editBookFormatPolicy.qualityProfile2", { formatLabel })} className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="secondary" disabled={pending} onClick={close}>{t("editBookFormatPolicy.close")}</Button>
            {review ? (
              <Button
                type="button"
                variant="primary"
                disabled={blocked || pending || !reviewCurrent || !selectedKnown}
                onClick={() => void save()}
              >
                {pending ? t("editBookFormatPolicy.saving") : t("editBookFormatPolicy.saveQualityProfile")}
              </Button>
            ) : (
              <Button
                type="submit"
                form={formId}
                variant="primary"
                disabled={
                  blocked || pending || !selectedKnown || !currentKnown || selectedId === currentId
                }
              >{t("editBookFormatPolicy.reviewChange")}</Button>
            )}

    </DirtyFormActions>
  );
    return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-meta text-ink-2">{t("editBookFormatPolicy.qualityProfile")}<span className="font-medium text-ink">{currentLabel}</span>
        </p>
        <Button
          variant="secondary"
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={disabled || !identityKnown || !currentKnown}
          title={
            disabled
              ? disabledReason
              : !currentKnown
                ? t("editBookFormatPolicy.theSavedAssignmentIsUnavailable")
                : undefined
          }
          onClick={openEditor}
        >{t("editBookFormatPolicy.editQualityProfileFor", { formatLabel })}
        </Button>
      </div>
      {saved && (
        <p role="status" className="mt-1 text-meta text-ink-2">{t("editBookFormatPolicy.qualityProfileSavedFutureBook")}</p>
      )}
      <WorkspaceDialog
        footer={footerActions} footerActive={formatDirty}
        open={open}
        onClose={close}
        title={t("editBookFormatPolicy.qualityProfile2", { formatLabel })}
        description={t("editBookFormatPolicy.assignASharedQualityProfile")}
        width="lg"
      >
        <form id={formId} className="grid gap-3 text-ui" onSubmit={(event) => void startReview(event)}>
          <p className="text-ink-2">{t("editBookFormatPolicy.bookMatchingUsesCustomFormat")}</p>
          {profilesLoading ? (
            <p role="status" className="text-ink-2">{t("editBookFormatPolicy.loadingQualityProfiles")}</p>
          ) : profilesError || !profiles ? (
            <div className="grid gap-2">
              <p role="alert" className="text-danger">{t("editBookFormatPolicy.qualityProfilesAreUnavailableOr")}</p>
              <Button type="button" variant="secondary" onClick={() => void refreshProfiles()}>{t("editBookFormatPolicy.retryQualityProfiles")}</Button>
            </div>
          ) : (
            <>
              {!currentKnown && (
                <p role="alert" className="text-danger">{t("editBookFormatPolicy.theSavedAssignmentIsMissing")}</p>
              )}
              <label className="grid gap-1 text-ink-2">{t("editBookFormatPolicy.qualityProfileFor", { formatLabel })}
                <SelectInput
                  aria-label={t("editBookFormatPolicy.qualityProfileFor", { formatLabel })}
                  value={draftProfileId}
                  onChange={(event) => {
                    setDraftProfileId(event.target.value);
                    setReview(null);
                    setError(null);
                  }}
                  disabled={blocked || pending || Boolean(review)}
                >
                  <option value="">{t("editBookFormatPolicy.useDefault")}</option>
                  {currentId && !profiles.some((profile) => profile.id === currentId) && (
                    <option value={currentId} disabled>{t("editBookFormatPolicy.unavailableSavedProfile")}</option>
                  )}
                  {profiles.map((profile) => (
                    <option
                      key={profile.id}
                      value={profile.id}
                      disabled={profile.archivedAt !== null}
                    >
                      {profile.name}
                      {profile.archivedAt ? t("editBookFormatPolicy.archived") : ""}
                      {profile.isDefault ? t("editBookFormatPolicy.installationDefault") : ""}
                    </option>
                  ))}
                </SelectInput>
              </label>
              {currentProfile?.archivedAt && (
                <p className="text-ink-2">{t("editBookFormatPolicy.thisSavedProfileIsArchived")}</p>
              )}
            </>
          )}
          {disabled && <p className="text-ink-2">{disabledReason}</p>}
          {error && (
            <p role="alert" className="text-danger">
              {error}
            </p>
          )}
          {review && (
            <div className="grid gap-2 border-l-2 border-accent bg-accent/5 px-3 py-2">
              <p className="font-medium text-ink">{t("editBookFormatPolicy.reviewQualityProfileAssignment")}</p>
              <p className="text-ink-2">{t("editBookFormatPolicy.current", { currentLabel })}</p>
              <p className="text-ink-2">{t("editBookFormatPolicy.new", { value: review.qualityProfileId === null
                  ? t("studioPage.useDefault")
                  : (profiles?.find((profile) => profile.id === review.qualityProfileId)?.name ??
                    t("subtitleWorkbench.unavailableProfile")) })}
              </p>
              {!reviewCurrent && (
                <p role="alert" className="text-danger">{t("editBookFormatPolicy.theCurrentAssignmentChangedClose")}</p>
              )}
            </div>
          )}

        </form>
      </WorkspaceDialog>
    </div>
  );
}
