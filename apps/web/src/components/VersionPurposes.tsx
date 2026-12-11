import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { applyVersionPurposes, VERSION_PURPOSE_MAX, type PurposeSlot } from "../lib/version-purpose.js";
import { t } from "../i18n/messages.js";
import { Button, TextInput } from "./ui/index.js";

interface Profile {
  id: string;
  name: string;
  slots: PurposeSlot[];
}

/**
 * FS065: give each version of this title's version setup a purpose name. The names belong to the
 * shared setup (every title using it shows them); only labels change, never keys, roots or policy.
 * Loads the setup only when opened; saving goes through the existing guarded profile update.
 */
export function VersionPurposes({
  domain,
  profileName,
  canMutate,
  invalidateKey,
}: {
  domain: "movie" | "series";
  profileName: string;
  canMutate: boolean;
  invalidateKey: readonly unknown[];
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const profiles = useQuery({
    queryKey: ["representation-profiles", domain, "version-purposes"],
    queryFn: ({ signal }) => api<{ profiles: Profile[] }>(`/representation-profiles?domain=${domain}`, { signal }),
    enabled: open,
  });
  const profile = profiles.data?.profiles.find((candidate) => candidate.name === profileName) ?? null;
  const result = profile ? applyVersionPurposes(profile.slots, drafts) : null;
  const save = useMutation({
    mutationFn: async () => {
      if (!profile || result?.kind !== "changed") throw new Error(t("versionPurpose.nothingToSave"));
      return api(`/representation-profiles/${profile.id}`, {
        method: "PUT",
        body: JSON.stringify({ slots: result.slots }),
      });
    },
    onSuccess: async () => {
      setDrafts({});
      setNotice(t("versionPurpose.saved"));
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["representation-profiles"] }),
        qc.invalidateQueries({ queryKey: [...invalidateKey] }),
      ]);
    },
    onError: (error: Error) => setNotice(error.message),
  });
  return (
    <details className="mt-2 text-meta" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-ink-2 hover:text-ink">{t("versionPurpose.summary")}</summary>
      <div className="mt-2 grid max-w-xl gap-2">
        <p className="text-ink-3">{t("versionPurpose.help", { profile: profileName })}</p>
        {profiles.isPending && open && <p role="status">{t("versionPurpose.loading")}</p>}
        {profiles.isError && <p role="alert" className="text-danger">{profiles.error.message}</p>}
        {profiles.isSuccess && !profile && <p>{t("versionPurpose.profileGone")}</p>}
        {profile && (
          <form
            className="grid gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (result?.kind === "changed") save.mutate();
            }}
          >
            {profile.slots.map((slot) => (
              <label key={slot.key} className="grid gap-1 text-ink-2">
                {t("versionPurpose.slot", { key: slot.key })}
                <TextInput
                  value={drafts[slot.key] ?? slot.label}
                  maxLength={VERSION_PURPOSE_MAX}
                  disabled={!canMutate || save.isPending}
                  onChange={(event) => {
                    const value = event.target.value;
                    setNotice(null);
                    setDrafts((current) => ({ ...current, [slot.key]: value }));
                  }}
                />
              </label>
            ))}
            {result?.kind === "invalid" && (
              <p role="alert" className="text-warning">{t("versionPurpose.invalid", { key: result.key })}</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" variant="primary" disabled={!canMutate || save.isPending || result?.kind !== "changed"}>
                {save.isPending ? t("versionPurpose.saving") : t("versionPurpose.save")}
              </Button>
              {!canMutate && <span className="text-ink-3">{t("versionPurpose.blocked")}</span>}
              {notice && <span role="status">{notice}</span>}
            </div>
          </form>
        )}
      </div>
    </details>
  );
}
