import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { SelectInput } from "./ui/index.js";
import {
  subtitleChoiceSummary,
  type SubtitleItemProfileView,
} from "../lib/subtitle-profile-choice.js";

/**
 * Owner request 2026-12-17: choose the subtitle profile of this one movie or series. "Follow the
 * version or default" removes the title's own choice. A choice made here is the operator's own; a
 * kept Bazarr source never overwrites it. The profiles load only once the choice is opened.
 */
export function SubtitleProfileChoice({ kind, id }: { kind: "movie" | "series"; id: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const key = ["subtitle-item-profile", kind, id];
  const view = useQuery({
    queryKey: key,
    queryFn: () =>
      api<SubtitleItemProfileView>(`/library/${kind}/${encodeURIComponent(id)}/subtitle-profile`),
    enabled: open,
  });
  const save = useMutation({
    mutationFn: (profileId: string | null) =>
      api<SubtitleItemProfileView>(`/library/${kind}/${encodeURIComponent(id)}/subtitle-profile`, {
        method: "PUT",
        body: JSON.stringify({ profileId }),
      }),
    onSuccess: (next) => {
      qc.setQueryData(key, next);
      void qc.invalidateQueries({ queryKey: ["hero-language-evidence", kind, id] });
    },
  });
  const data = view.data;
  const selectId = `subtitle-profile-${kind}-${id}`;
  return (
    <details className="grid gap-1" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-accent underline">{t("subtitleChoice.open")}</summary>
      {view.isError && <p className="text-danger">{(view.error as Error).message}</p>}
      {open && !data && !view.isError && (
        <p className="text-ink-3">{t("subtitleChoice.loading")}</p>
      )}
      {data && (
        <div className="grid gap-1 pt-1">
          <label htmlFor={selectId} className="font-medium text-ink">
            {t("subtitleChoice.label")}
          </label>
          <SelectInput
            id={selectId}
            className="max-w-sm"
            value={data.assignment?.profileId ?? ""}
            disabled={save.isPending}
            onChange={(event) => save.mutate(event.target.value || null)}
          >
            <option value="">
              {data.domainDefault
                ? t("subtitleChoice.followNamed", { name: data.domainDefault.name })
                : t("subtitleChoice.follow")}
            </option>
            {data.profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </SelectInput>
          <p className="text-ink-3">{t(subtitleChoiceSummary(data))}</p>
          {save.isError && <p className="text-danger">{(save.error as Error).message}</p>}
        </div>
      )}
    </details>
  );
}
