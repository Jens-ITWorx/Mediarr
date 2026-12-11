import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatNumber } from "../lib/format.js";
import { comparisonFormatName, parseProfileComparison, profileComparisonRows, type ProfileComparisonRow } from "../lib/profile-comparison.js";
import { Button, Toggle } from "./ui/index.js";

export function ProfileComparison() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || !session.data?.user.role) return null;
  return <ScopedProfileComparison key={JSON.stringify([...scope, session.data.user.role])} scope={scope} role={session.data.user.role} />;
}

function ScopedProfileComparison({ scope, role }: { scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient();
  const controlsId = useId();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [differencesOnly, setDifferencesOnly] = useState(false);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const query = useQuery({
    queryKey: ["policy-profiles", "comparison", ...scope, role], enabled: open, retry: false,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("profileCompare.scopeChanged"));
      const snapshot = parseProfileComparison(await api<unknown>("/policy/profiles", { signal }));
      if (!current()) throw new Error(t("profileCompare.scopeChanged"));
      if (!snapshot) throw new Error(t("profileCompare.invalid"));
      return snapshot;
    },
  });
  const snapshot = query.data;
  const picked = selected.flatMap(id => { const profile = snapshot?.profiles.find(row => row.id === id); return profile ? [profile] : []; });
  const rows = profileComparisonRows(picked, snapshot?.formats.map(format => format.id));
  const displayed = differencesOnly ? rows.filter(row => row.differs) : rows;
  const valueText = (row: ProfileComparisonRow, index: number) => {
    const value = row.values[index];
    if (value === null) return t(row.id === "ranking" ? "profileCompare.legacy" : "profileCompare.none");
    if (typeof value === "boolean") return t(value ? "profileCompare.on" : "profileCompare.off");
    if (typeof value === "number") return formatNumber(value);
    return value || t("profileCompare.none");
  };
  return <details className="mb-4 rounded-panel border border-rule bg-raised p-4" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-ui font-semibold">{t("profileCompare.title")}</summary>
    {open && <div className="mt-3 space-y-3">
      <p className="text-meta text-ink-3">{t("profileCompare.description")}</p>
      {(query.isPending || query.isFetching) ? <p role="status">{t("profileCompare.loading")}</p>
        : query.isError ? <div role="alert" className="space-y-2"><p className="text-danger">{t("profileCompare.error", { message: query.error.message })}</p><Button onClick={() => { if (current()) void query.refetch(); }}>{t("profileCompare.retry")}</Button></div>
        : snapshot && <>
          {snapshot.profiles.length < 2 ? <p>{t("profileCompare.tooFew")}</p> : <>
            <fieldset className="space-y-2"><legend className="text-ui font-medium">{t("profileCompare.choose")}</legend>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{snapshot.profiles.map(profile => {
                const checked = picked.some(row => row.id === profile.id);
                const duplicateName = snapshot.profiles.some(row => row.id !== profile.id && row.name === profile.name);
                return <div key={profile.id} className="min-w-0 break-words rounded-control border border-rule p-2 [&>label]:max-w-full [&>label>span]:shrink-0">
                  <Toggle id={`${controlsId}-${profile.id}`} label={`${profile.name}${duplicateName ? ` (${profile.id})` : ""}${profile.archivedAt ? ` · ${t("profileCompare.archived")}` : ""}`} checked={checked} disabled={!checked && picked.length >= 3} onChange={next => {
                    if (!current()) return;
                    setSelected(previous => next ? [...new Set([...previous.filter(id => snapshot.profiles.some(row => row.id === id)), profile.id])].slice(0, 3) : previous.filter(id => id !== profile.id));
                  }} />
                </div>;
              })}</div>
            </fieldset>
            <div className="flex flex-wrap items-center gap-3 text-meta"><p role="status">{t("profileCompare.selected", { count: picked.length })}</p><Button disabled={picked.length === 0} onClick={() => setSelected([])}>{t("profileCompare.clear")}</Button>
              <Toggle id={`${controlsId}-differences`} label={t("profileCompare.differencesOnly")} checked={differencesOnly} onChange={setDifferencesOnly} />
            </div>
            {picked.length < 2 ? <p>{t("profileCompare.selectMore")}</p> : <>
              <p className="text-meta text-ink-3">{t("profileCompare.scope")}</p>
              {displayed.length === 0 ? <p role="status">{t("profileCompare.noDifferences")}</p>
                : <div className={`grid min-w-0 gap-3 ${picked.length === 3 ? "lg:grid-cols-3" : "md:grid-cols-2"}`}>
                  {picked.map((profile, index) => <section key={profile.id} aria-label={profile.name} className="min-w-0 rounded-control border border-rule p-3">
                    <h3 className="break-words text-ui font-semibold">{profile.name}</h3>
                    <dl className="mt-2 space-y-2">{displayed.map(row => <div key={row.id} className={`min-w-0 rounded-control p-2 ${row.differs ? "border border-accent/50 bg-interactive" : "border border-rule"}`}>
                      <dt className="break-words text-meta text-ink-3">{row.formatId ? t(row.label, { name: comparisonFormatName(row.formatId, snapshot.formats) }) : t(row.label)}{row.differs && <span className="ml-2 font-medium text-accent">{t("profileCompare.different")}</span>}</dt>
                      <dd className="mt-1 break-words text-ui">{valueText(row, index)}</dd>
                    </div>)}</dl>
                  </section>)}
                </div>}
            </>}
          </>}
        </>}
    </div>}
  </details>;
}
