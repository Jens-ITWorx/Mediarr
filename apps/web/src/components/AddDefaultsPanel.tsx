import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { addDefaultsBodyFor, readAddDefaultsSettings, type AddDefaultsDomain, type AddDefaultsSettings } from "../lib/add-defaults-settings.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, SelectInput, Toggle } from "./ui/index.js";

const MONITOR_MODES = ["all", "future", "missing", "recent", "pilot", "firstSeason", "lastSeason", "none"] as const;

/** ST019: per-domain starting values for Add title, managed in one place. Loads only when opened. */
export function AddDefaultsPanel() {
  const [open, setOpen] = useState(false);
  return (
    <details
      id="add-defaults"
      className="mt-6 scroll-mt-6 rounded-panel border border-rule bg-raised px-4 py-3"
      onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer text-ui font-semibold">{t("addDefaults.title")}</summary>
      <p className="mt-1 text-meta text-ink-3">{t("addDefaults.intro")}</p>
      {open ? <AddDefaultsEditors /> : null}
    </details>
  );
}

function AddDefaultsEditors() {
  const defaults = useQuery({
    queryKey: ["settings-add-defaults"],
    queryFn: async () => readAddDefaultsSettings(await api<unknown>("/settings/add-defaults")),
  });
  if (defaults.isPending) return <p role="status" className="mt-2 text-meta text-ink-3">{t("common.loading")}</p>;
  if (defaults.isError)
    return (
      <p role="alert" className="mt-2 text-meta text-danger">
        {defaults.error.message}{" "}
        <Button variant="ghost" onClick={() => void defaults.refetch()}>{t("addDefaults.retry")}</Button>
      </p>
    );
  return (
    <div className="mt-3 grid gap-4 md:grid-cols-2">
      <DomainDefaults domain="movie" initial={defaults.data.movie} />
      <DomainDefaults domain="series" initial={defaults.data.series} />
    </div>
  );
}

function DomainDefaults({ domain, initial }: { domain: AddDefaultsDomain; initial: AddDefaultsSettings }) {
  const qc = useQueryClient();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: isAdmin });
  const disabled = !isAdmin || observe.isPending || observe.isError || observe.data?.observe === true;
  const [draft, setDraft] = useState<AddDefaultsSettings>(initial);
  const setups = useQuery({
    queryKey: ["representation-profiles", domain, "add-defaults"],
    queryFn: () => api<{ profiles: { id: string; name: string; isDefault?: boolean }[] }>(`/representation-profiles?domain=${domain}`),
  });
  const save = useMutation({
    mutationFn: () =>
      api(`/settings/add-defaults/${domain}`, { method: "PUT", body: JSON.stringify(addDefaultsBodyFor(domain, draft)) }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["settings-add-defaults"] });
      await qc.invalidateQueries({ queryKey: ["representation-profiles", domain, "add-title"] });
    },
  });
  const set = <K extends keyof AddDefaultsSettings>(key: K, value: AddDefaultsSettings[K]) => {
    save.reset();
    setDraft((current) => ({ ...current, [key]: value }));
  };
  const id = `add-defaults-${domain}`;
  return (
    <section aria-labelledby={`${id}-title`} className="grid gap-3 rounded-control border border-rule p-3">
      <h3 id={`${id}-title`} className="text-ui font-medium">{t(`addDefaults.domain.${domain}`)}</h3>
      <FormField label={t("addDefaults.setup")} htmlFor={`${id}-setup`} hint={t("addDefaults.setupHint")}>
        <SelectInput id={`${id}-setup`} value={draft.setupId ?? ""} disabled={disabled || !setups.isSuccess} onChange={(event) => set("setupId", event.target.value || null)}>
          <option value="">{t("addDefaults.setupDomainDefault")}</option>
          {setups.data?.profiles.map((setup) => (
            <option key={setup.id} value={setup.id}>{setup.name}</option>
          ))}
        </SelectInput>
      </FormField>
      <Toggle id={`${id}-monitored`} label={t("addDefaults.monitored")} checked={draft.monitored ?? true} disabled={disabled} onChange={(value) => set("monitored", value)} />
      {domain === "movie" ? (
        <FormField label={t("addDefaults.minimumAvailability")} htmlFor={`${id}-availability`}>
          <SelectInput id={`${id}-availability`} value={draft.minimumAvailability ?? "released"} disabled={disabled} onChange={(event) => set("minimumAvailability", event.target.value as AddDefaultsSettings["minimumAvailability"])}>
            <option value="announced">{t("addDefaults.availability.announced")}</option>
            <option value="in_cinemas">{t("addDefaults.availability.in_cinemas")}</option>
            <option value="released">{t("addDefaults.availability.released")}</option>
          </SelectInput>
        </FormField>
      ) : (
        <>
          <FormField label={t("addDefaults.monitorMode")} htmlFor={`${id}-mode`}>
            <SelectInput id={`${id}-mode`} value={draft.monitorMode ?? "all"} disabled={disabled} onChange={(event) => set("monitorMode", event.target.value as AddDefaultsSettings["monitorMode"])}>
              {MONITOR_MODES.map((mode) => (
                <option key={mode} value={mode}>{t(`addDefaults.mode.${mode}`)}</option>
              ))}
            </SelectInput>
          </FormField>
          <FormField label={t("addDefaults.seriesType")} htmlFor={`${id}-type`}>
            <SelectInput id={`${id}-type`} value={draft.seriesType ?? "standard"} disabled={disabled} onChange={(event) => set("seriesType", event.target.value as AddDefaultsSettings["seriesType"])}>
              <option value="standard">{t("addDefaults.type.standard")}</option>
              <option value="daily">{t("addDefaults.type.daily")}</option>
              <option value="anime">{t("addDefaults.type.anime")}</option>
            </SelectInput>
          </FormField>
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={disabled || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? t("addDefaults.saving") : t("addDefaults.save")}
        </Button>
        {save.isSuccess ? <span role="status" className="text-meta text-ink-2">{t("addDefaults.saved")}</span> : null}
      </div>
      {disabled && isAdmin && observe.data?.observe ? <p className="text-meta text-warning">{t("ux.observe.mutationsDenied")}</p> : null}
      {!isAdmin && session.isSuccess ? <p className="text-meta text-ink-3">{t("addDefaults.adminOnly")}</p> : null}
      {save.isError ? <p role="alert" className="text-meta text-danger">{save.error.message}</p> : null}
    </section>
  );
}
