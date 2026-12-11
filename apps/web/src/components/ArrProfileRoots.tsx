import { useMutation } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

interface Profile {
  id: string;
  name: string;
  from: string;
  to: string;
  assigned: number;
}

interface Review {
  revision: string;
  profiles: Profile[];
}

const endpoint = "/migration/arr/profile-roots";
type ProfileScope = "imported" | "defaults";

export function ArrProfileRoots() {
  const preview = useMutation({
    mutationFn: async (scope: ProfileScope) => ({
      ...await api<Review>(`${endpoint}?scope=${scope}`), scope,
    }),
  });
  const apply = useMutation({
    mutationFn: ({ revision, scope }: Pick<Review, "revision"> & { scope: ProfileScope }) => api<{ profiles: Profile[]; backup: string }>(endpoint, {
      method: "POST", body: JSON.stringify({ revision, scope }),
    }),
  });
  const busy = preview.isPending || apply.isPending;
  const error = preview.error ?? apply.error;
  return (
    <details className="my-4 rounded-control border border-rule p-3 text-ui">
      <summary className="cursor-pointer font-medium">{t("migrationPage.arrProfileRootsTitle")}</summary>
      <p className="mt-2 text-ink-2">{t("migrationPage.arrProfileRootsHint")}</p>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => { apply.reset(); preview.mutate("imported"); }}>
          {t("migrationPage.arrProfileRootsPreview")}
        </Button>
        <Button disabled={busy} onClick={() => { apply.reset(); preview.mutate("defaults"); }}>
          {t("migrationPage.arrDefaultRootsPreview")}
        </Button>
      </div>
      {preview.data && preview.data.profiles.length > 0 && (
        <>
          <ul className="my-3 space-y-1">
            {preview.data.profiles.map(profile => (
              <li key={profile.id}>
                {profile.name} · {profile.from} → {profile.to} · {t("migrationPage.arrProfileRootsAssignments", { count: profile.assigned.toLocaleString() })}
              </li>
            ))}
          </ul>
          <Button disabled={busy || apply.isSuccess || apply.isError} onClick={() => {
            if (preview.data) apply.mutate(preview.data);
          }}>
            {t("migrationPage.arrProfileRootsApply")}
          </Button>
        </>
      )}
      {preview.data?.profiles.length === 0 && <p role="status">{t("migrationPage.arrProfileRootsNone")}</p>}
      {apply.data && <p role="status">{t("migrationPage.arrProfileRootsApplied", { count: String(apply.data.profiles.length), backup: apply.data.backup })}</p>}
      {error && <p role="alert" className="text-danger">{error.message}</p>}
    </details>
  );
}
