import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { SelectInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface SlotLifecycle {
  subtitlesEnabled?: boolean;
  subtitleProfileId?: string | null;
  publishToMediaServer?: boolean;
  publishToTdarr?: boolean;
  retention?: {
    mode?: "keep" | "managed";
    minimumAgeDays?: number;
    gracePeriodDays?: number;
    requireWatched?: boolean;
    requireStoragePressure?: boolean;
  };
}
interface Slot {
  key: string;
  label: string;
  lifecycle?: SlotLifecycle;
  [field: string]: unknown;
}
interface Profile {
  id: string;
  name: string;
  domain: string;
  slots: Slot[];
}

/**
 * Per-slot representation policy (TODO 41): which subtitle profile each slot (HD, UHD, …) wants,
 * whether it gets subtitles at all, and whether it is handed to the media server and Tdarr. The
 * subtitle engine already resolves the slot's profile per file. Loads when opened.
 */
export function RepresentationSlotPolicies() {
  const session = useSession();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const admin = session.data?.user.role === "admin";
  const profiles = useQuery({
    queryKey: ["representation-slot-policies"],
    queryFn: () => api<{ profiles: Profile[] }>("/representation-profiles"),
    enabled: open && admin,
  });
  const subtitles = useQuery({
    queryKey: ["representation-slot-subtitle-profiles"],
    queryFn: () => api<{ profiles: { id: string; name: string }[] }>("/subtitles/profiles"),
    enabled: open && admin,
  });
  const save = useMutation({
    mutationFn: (input: { profile: Profile; slotKey: string; change: SlotLifecycle }) =>
      api(`/representation-profiles/${encodeURIComponent(input.profile.id)}`, {
        method: "PUT",
        body: JSON.stringify({
          slots: input.profile.slots.map((slot) =>
            slot.key === input.slotKey
              ? { ...slot, lifecycle: { ...slot.lifecycle, ...input.change } }
              : slot
          ),
        }),
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["representation-slot-policies"] }),
  });
  if (!admin) return null;
  const videoProfiles = (profiles.data?.profiles ?? []).filter(
    (profile) => profile.domain === "movie" || profile.domain === "series"
  );
  return (
    <details
      className="mt-3 rounded-panel border border-rule p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("representationSlotPolicies.representationSlotPolicies")}</summary>
      <div className="mt-2 grid gap-3">
        <p className="text-meta text-ink-3">{t("representationSlotPolicies.perSlotOfEachMovie")}</p>
        {(profiles.isPending || subtitles.isPending) && open && <p role="status">{t("representationSlotPolicies.loading")}</p>}
        {(profiles.error || subtitles.error) && (
          <p role="alert">{t("representationSlotPolicies.couldNotLoadProfiles", { message: (profiles.error ?? subtitles.error)!.message })}
          </p>
        )}
        {save.error && <p role="alert">{t("representationSlotPolicies.couldNotSave", { message: save.error.message })}</p>}
        {profiles.data && subtitles.data && videoProfiles.length === 0 && (
          <p role="status">{t("representationSlotPolicies.noMovieOrSeriesRepresentation")}</p>
        )}
        {profiles.data &&
          subtitles.data &&
          videoProfiles.map((profile) => (
            <section key={profile.id} aria-label={t("representationSlotPolicies.slots", { name: profile.name })} className="grid gap-2">
              <h4 className="text-meta font-semibold">
                {profile.name} <span className="text-ink-3">({profile.domain})</span>
              </h4>
              {profile.slots.map((slot) => {
                const lifecycle = slot.lifecycle ?? {};
                const id = `${profile.id}-${slot.key}`;
                return (
                  <div
                    key={slot.key}
                    className="grid gap-2 rounded-control border border-rule p-2 sm:grid-cols-[8rem_minmax(0,1fr)]"
                  >
                    <span className="text-meta">{slot.label}</span>
                    <div className="flex flex-wrap items-center gap-3 text-meta">
                      <label className="flex items-center gap-1">
                        <input
                          type="checkbox"
                          checked={lifecycle.subtitlesEnabled !== false}
                          disabled={save.isPending}
                          onChange={(event) =>
                            save.mutate({
                              profile,
                              slotKey: slot.key,
                              change: { subtitlesEnabled: event.target.checked },
                            })
                          }
                        />{t("representationSlotPolicies.subtitles")}</label>
                      <label htmlFor={`${id}-subtitle-profile`} className="sr-only">{t("representationSlotPolicies.subtitleProfileFor", { label: slot.label })}
                      </label>
                      <SelectInput
                        id={`${id}-subtitle-profile`}
                        className="w-auto min-w-40"
                        value={lifecycle.subtitleProfileId ?? ""}
                        disabled={save.isPending || lifecycle.subtitlesEnabled === false}
                        onChange={(event) =>
                          save.mutate({
                            profile,
                            slotKey: slot.key,
                            change: { subtitleProfileId: event.target.value || null },
                          })
                        }
                      >
                        <option value="">{t("representationSlotPolicies.defaultSubtitleProfile")}</option>
                        {subtitles.data.profiles.map((option) => (
                          <option key={option.id} value={option.id}>
                            {option.name}
                          </option>
                        ))}
                      </SelectInput>
                      <label className="flex items-center gap-1">
                        <input
                          type="checkbox"
                          checked={lifecycle.publishToMediaServer !== false}
                          disabled={save.isPending}
                          onChange={(event) =>
                            save.mutate({
                              profile,
                              slotKey: slot.key,
                              change: { publishToMediaServer: event.target.checked },
                            })
                          }
                        />{t("representationSlotPolicies.mediaServer")}</label>
                      <label className="flex items-center gap-1">
                        <input
                          type="checkbox"
                          checked={lifecycle.publishToTdarr !== false}
                          disabled={save.isPending}
                          onChange={(event) =>
                            save.mutate({
                              profile,
                              slotKey: slot.key,
                              change: { publishToTdarr: event.target.checked },
                            })
                          }
                        />{t("representationSlotPolicies.tdarr")}</label>
                      {lifecycle.retention?.mode === "managed" && (
                        <label className="flex items-center gap-1">
                          <input
                            type="checkbox"
                            checked={lifecycle.retention.requireWatched === true}
                            disabled={save.isPending}
                            onChange={(event) =>
                              save.mutate({
                                profile,
                                slotKey: slot.key,
                                change: {
                                  retention: {
                                    ...lifecycle.retention,
                                    requireWatched: event.target.checked,
                                  },
                                },
                              })
                            }
                          />{t("representationSlotPolicies.keepUntilWatched")}</label>
                      )}
                      {lifecycle.retention?.mode === "managed" && (
                        <label className="flex items-center gap-1">
                          <input
                            type="checkbox"
                            checked={lifecycle.retention.requireStoragePressure === true}
                            disabled={save.isPending}
                            onChange={(event) =>
                              save.mutate({
                                profile,
                                slotKey: slot.key,
                                change: {
                                  retention: {
                                    ...lifecycle.retention,
                                    requireStoragePressure: event.target.checked,
                                  },
                                },
                              })
                            }
                          />{t("representationSlotPolicies.onlyWhenStorageIsLow")}</label>
                      )}
                    </div>
                  </div>
                );
              })}
            </section>
          ))}
      </div>
    </details>
  );
}
