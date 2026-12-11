import { QueryErrorState } from "./ui/index.js";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import {
  PRIVACY_SETTINGS_LINK,
  groupPrivacyFlows,
  parsePrivacyFlows,
  privacyCategoryLabel,
  privacyCategorySends,
} from "../lib/privacy-overview.js";
import { Panel } from "./ui/index.js";

function PrivacyGroups() {
  const flows = useQuery({
    queryKey: ["privacy-data-flows"],
    queryFn: async () => parsePrivacyFlows(await api<unknown>("/privacy/data-flows")),
    retry: false,
  });
  if (flows.isPending) return <p role="status" className="text-meta text-ink-3">{t("privacyOverview.loading")}</p>;
  if (flows.isError) return <QueryErrorState error={flows.error} onRetry={() => void flows.refetch()} />;
  const groups = groupPrivacyFlows(flows.data);
  if (groups.length === 0) return <p className="text-meta text-ink-3">{t("privacyOverview.none")}</p>;
  return (
    <ul className="mt-2 divide-y divide-rule">
      {groups.map((group) => (
        <li key={group.category} className="py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-ui font-semibold text-ink">{privacyCategoryLabel(group.category)}</h3>
            <a href={PRIVACY_SETTINGS_LINK[group.category]} className="text-meta text-accent underline">
              {t("privacyOverview.manage")}
            </a>
          </div>
          <p className="mt-1 text-meta text-ink-2">{privacyCategorySends(group.category)}</p>
          <p className="mt-1 text-meta text-ink">
            {group.active.length
              ? t("privacyOverview.activeList", { names: group.active.map((flow) => flow.name).join(", ") })
              : t("privacyOverview.noneActive")}
          </p>
          {group.inactive.length > 0 && (
            <p className="mt-0.5 text-meta text-ink-3">
              {t("privacyOverview.inactiveList", { names: group.inactive.map((flow) => flow.name).join(", ") })}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * FE124: which configured services receive which kind of data. Read only when opened; names and
 * kinds only, never addresses or credentials. Switching one off happens on its own settings page.
 */
export function PrivacyOverview() {
  const [open, setOpen] = useState(false);
  return (
    <Panel id="privacy-overview" {...{ title: t("privacyOverview.title") }} description={t("privacyOverview.description")}>
      <details className="text-ui" onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="flex min-h-11 cursor-pointer items-center text-ink-2 md:min-h-0">{t("privacyOverview.show")}</summary>
        {open && <PrivacyGroups />}
      </details>
    </Panel>
  );
}
