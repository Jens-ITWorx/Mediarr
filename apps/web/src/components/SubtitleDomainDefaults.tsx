import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { Button, SelectInput, StateChip } from "./ui/index.js";
import {
  describeSubtitleDomainDefault,
  subtitleDefaultWrite,
  subtitleDomainDefaultsSchema,
  subtitleDomainLabel,
  type SubtitleDomainDefaultRow,
} from "../lib/subtitle-domain-defaults.js";

/** ST072 — per media type default subtitle profile, with the effective result in words. */
export function SubtitleDomainDefaults() {
  const qc = useQueryClient();
  const session = useSession();
  const actor = session.data?.user.id ?? null;
  const admin = session.data?.user.role === "admin";
  const defaults = useQuery({
    queryKey: ["subtitle-domain-defaults", actor],
    enabled: actor !== null,
    queryFn: async ({ signal }) =>
      subtitleDomainDefaultsSchema.parse(await api<unknown>("/subtitles/domain-defaults", { signal })),
  });
  const profiles = useQuery({
    queryKey: ["subtitle-profiles"],
    queryFn: () => api<{ profiles: { id: string; name: string }[] }>("/subtitles/profiles"),
  });
  const observe = useObserveMode({ enabled: admin });
  const canMutate = admin && observe.isSuccess && !observe.data.observe;

  return (
    <section aria-labelledby="subtitle-domain-defaults-title" className="mt-4 space-y-3">
      <h3 id="subtitle-domain-defaults-title" className="font-semibold">
        {t("subtitleDefaults.title")}
      </h3>
      <p className="text-meta text-ink-2">{t("subtitleDefaults.intro")}</p>
      {defaults.isPending && actor !== null && <p role="status">{t("subtitleDefaults.loading")}</p>}
      {defaults.error && (
        <p role="alert">{t("subtitleDefaults.loadError", { message: defaults.error.message })}</p>
      )}
      {!canMutate && defaults.data && <p className="text-meta text-ink-2">{t("subtitleDefaults.readOnly")}</p>}
      {defaults.data?.domains.map((row) => (
        <DomainDefault
          key={row.domain}
          row={row}
          profiles={profiles.data?.profiles ?? []}
          canMutate={canMutate}
          onSaved={() => void qc.invalidateQueries({ queryKey: ["subtitle-domain-defaults"] })}
        />
      ))}
    </section>
  );
}

function DomainDefault({
  row,
  profiles,
  canMutate,
  onSaved,
}: {
  row: SubtitleDomainDefaultRow;
  profiles: { id: string; name: string }[];
  canMutate: boolean;
  onSaved: () => void;
}) {
  // A malformed stored value has no id; a sentinel keeps it distinct from "no default" so clearing it is a change.
  const current =
    row.configured.state === "unset" ? "" : (row.configured.profileId ?? "invalid-stored-value");
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? current;
  const [notice, setNotice] = useState<string | null>(null);
  const label = subtitleDomainLabel(row.domain);
  const description = describeSubtitleDomainDefault(row);
  const save = useMutation({
    mutationFn: () =>
      api<unknown>(`/subtitles/domain-defaults/${row.domain}`, {
        method: "PUT",
        body: JSON.stringify(subtitleDefaultWrite(row, value)),
      }),
    onSuccess: () => {
      setDraft(null);
      setNotice(t("subtitleDefaults.saved", { domain: label }));
      onSaved();
    },
    onError: () => setNotice(null),
  });
  const missing = row.configured.state === "invalid" && !profiles.some((profile) => profile.id === current);
  const selectId = `subtitle-default-${row.domain}`;
  return (
    <div className="min-w-0 space-y-2 rounded-control border border-rule p-3">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={selectId} className="text-ui font-medium">
          {label}
        </label>
        <StateChip tone={description.tone}>{description.status}</StateChip>
      </div>
      <p className={description.tone === "warning" ? "border-l-4 border-warning bg-warning/10 px-3 py-1.5 text-ui text-ink" : "text-meta text-ink-2"}>
        {description.sentence}
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <SelectInput
          id={selectId}
          className="min-w-0 flex-1"
          value={value}
          disabled={!canMutate || save.isPending}
          onChange={(event) => {
            setDraft(event.target.value);
            setNotice(null);
          }}
        >
          <option value="">{t("subtitleDefaults.noDefault")}</option>
          {missing && (
            <option value={current} disabled>
              {t("subtitleDefaults.deletedProfile")}
            </option>
          )}
          {profiles.map((profile) => (
            <option key={profile.id} value={profile.id}>
              {profile.name}
            </option>
          ))}
        </SelectInput>
        <Button
          disabled={!canMutate || save.isPending || value === current}
          onClick={() => save.mutate()}
        >
          {t("subtitleDefaults.save", { domain: label })}
        </Button>
      </div>
      {notice && <p role="status">{notice}</p>}
      {save.error && <p role="alert">{t("subtitleDefaults.saveError", { message: save.error.message })}</p>}
    </div>
  );
}
