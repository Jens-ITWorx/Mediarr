import { sourceKindLabel, resourceKindLabel } from "../i18n/semantic-labels.js";
import type { AcquisitionSourceView as Source } from "@mediarr/contracts/list-responses";
import { applicationDisplayMessage } from "../i18n/application-message.js";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { StateChip } from "./ui/index.js";
import { t } from "../i18n/messages.js";


/** Every way Mediarr obtains media and whether it is usable now (TODO 198); loads when opened. */
export function AcquisitionSources() {
  const [open, setOpen] = useState(false);
  const sources = useQuery({
    queryKey: ["acquisition-sources"],
    queryFn: () => api<{ sources: Source[] }>("/extensions/acquisition-sources"),
    enabled: open,
  });
  return (
    <details
      className="mt-6 rounded-panel border border-rule p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("acquisitionSources.acquisitionSources")}</summary>
      {sources.isPending && open && <p role="status">{t("acquisitionSources.loading")}</p>}
      {sources.error && <p role="alert">{t("acquisitionSources.couldNotLoad", { message: sources.error.message })}</p>}
      <ul className="mt-2 grid gap-2 text-ui">
        {sources.data?.sources.map((source) => (
          <li key={source.key} className="grid gap-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <StateChip tone={source.available ? "success" : "neutral"}>
                {source.available ? t("acquisitionSources.available") : t("acquisitionSources.notSetUp")}
              </StateChip>
              <span className="font-medium">{applicationDisplayMessage(source.displayName, source.displayNameMessage)}</span>
              <span className="text-ink-3">{sourceKindLabel(source.kind)}</span>
            </div>
            <span className="text-meta text-ink-3">
              {source.resourceKinds?.map(resourceKindLabel).join(", ") ?? ""}
              {source.reason ? ` · ${applicationDisplayMessage(source.reason, source.reasonMessage)}` : ""}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}
