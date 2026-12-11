import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Button, LedgerRow, PageHeader, SectionLabel, StateChip, type StateTone } from "../components/ui/index.js";
import {
  formatPolicyRepresentationContext,
  type PolicyRepresentationExplanationContext,
} from "./policy-inspector-context.js";
import { useReplaceUrl } from "../lib/replace-url.js";
import { ResourcePicker } from "../components/ResourcePicker.js";
import { MovieSearchWindowSettings } from "../components/MovieSearchWindowSettings.js";
import { t } from "../i18n/messages.js";

/** Mirrors the server EffectivePolicy contract (subset the Inspector renders). */
interface FieldContribution {
  scopeType: string;
  scopeId: string | null;
  value: unknown;
  overridden: boolean;
}
interface EffectivePolicy {
  fields: Record<string, unknown>;
  provenance: Record<string, { scopeType: string; scopeId: string | null; version: number }>;
  history: Record<string, FieldContribution[]>;
  conflicts: { field: string; winner: { scopeId: string | null; value: unknown }; candidates: { scopeId: string | null; value: unknown; priority: number }[] }[];
  policyVersion: string;
  chain: { scopeType: string; scopeId: string | null; applied: boolean; reason?: string }[];
  explanationContext: PolicyRepresentationExplanationContext;
}

interface Descriptor {
  domain: string;
  libraryId?: string;
  sourceId?: string;
  tags?: string[];
  entityId?: string;
  editionId?: string;
  representationId?: string;
}

function readDescriptorFromUrl(): Descriptor {
  const q = new URLSearchParams(window.location.search);
  const d: Descriptor = { domain: q.get("domain") ?? "movie" };
  for (const k of ["libraryId", "sourceId", "entityId", "editionId", "representationId"] as const) {
    const v = q.get(k);
    if (v) d[k] = v;
  }
  const tags = q.get("tags");
  if (tags) d.tags = tags.split(",").map((tag) => tag.trim()).filter(Boolean);
  return d;
}

function descriptorUrl(d: Descriptor): string {
  const q = new URLSearchParams();
  q.set("domain", d.domain);
  for (const k of ["libraryId", "sourceId", "entityId", "editionId", "representationId"] as const) if (d[k]) q.set(k, d[k]!);
  if (d.tags?.length) q.set("tags", d.tags.join(","));
  return `${window.location.pathname}?${q.toString()}`; // deep-linkable Inspector state
}

const val = (v: unknown): string => (v == null ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v));

/** Effective Policy Inspector (M27): per-field effective value + source + inherited/overridden + conflicts + version. */
export function PolicyInspectorPage() {
  const [descriptor, setDescriptor] = useState<Descriptor>(() => readDescriptorFromUrl());
  const replaceUrl = useReplaceUrl();
  const qc = useQueryClient();
  const key = JSON.stringify(descriptor);
  // AU-J09: nothing is asked of the server until a title (or an advanced scope) is chosen
  const chosen = Boolean(descriptor.entityId || descriptor.sourceId || descriptor.representationId || descriptor.editionId);
  const eff = useQuery({ queryKey: ["policy-for", key], enabled: chosen, queryFn: () => api<EffectivePolicy>("/policy/for", { method: "POST", body: JSON.stringify(descriptor) }) });

  const [simScope, setSimScope] = useState("entity");
  const [simField, setSimField] = useState("");
  const [simValue, setSimValue] = useState("");
  const simScopeId = mostSpecificId(descriptor, simScope);
  const simScopeAvailable = simScope === "global" || simScopeId !== null;
  const sim = useMutation({
    mutationFn: () =>
      api<EffectivePolicy>("/policy/for/simulate", {
        method: "POST",
        body: JSON.stringify({ descriptor, overrides: [{ node: { scopeType: simScope, scopeId: simScopeId }, fields: { [simField]: coerce(simValue) } }] }),
      }),
  });
  const reset = useMutation({
    mutationFn: (input: { scopeType: string; scopeId: string | null; field: string }) => api(`/policy/${input.scopeType}/${input.scopeId ?? "global"}/fields/${encodeURIComponent(input.field)}`, { method: "DELETE" }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["policy-for", key] }),
  });

  const conflictFields = useMemo(() => new Set((eff.data?.conflicts ?? []).map((c) => c.field)), [eff.data]);
  const skipped = (eff.data?.chain ?? []).filter((c) => !c.applied);
  const update = (patch: Partial<Descriptor>) => {
    const next = { ...descriptor, ...patch };
    setDescriptor(next);
    replaceUrl(descriptorUrl(next));
  };
  const projectedProvenance = sim.data?.provenance[simField];
  const representationLabel = formatPolicyRepresentationContext(eff.data?.explanationContext);

  return (
    <div className="mx-auto max-w-5xl px-4 pb-16">
      <PageHeader
        eyebrow={t("policyInspector.eyebrow")}
        title={t("policyInspector.title")}
        subtitle={t("policyInspector.subtitle")}
      />

      <MovieSearchWindowSettings />
      <SectionLabel>{t("policyInspector.scope")}</SectionLabel>
      {/* AU-J09: pick a title; the raw scope fields stay available under Advanced */}
      <div className="mb-3 max-w-xl">
        <ResourcePicker
          onPick={(picked) => {
            const next: Descriptor = { domain: picked.domain, entityId: picked.resourceRef.slice(picked.resourceRef.indexOf(":") + 1), ...(descriptor.tags ? { tags: descriptor.tags } : {}) };
            setDescriptor(next);
            replaceUrl(descriptorUrl(next));
          }}
        />
        {!chosen && <p className="mt-2 text-meta text-ink-3">{t("policyInspector.pickTitle")}</p>}
      </div>
      <details className="mb-6" open={Boolean(descriptor.sourceId || descriptor.editionId || descriptor.representationId)}>
      <summary className="min-h-11 cursor-pointer content-center text-meta font-semibold text-ink-2 md:min-h-8">{t("policyInspector.advancedScope")}</summary>
      <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {(["domain", "sourceId", "entityId", "editionId", "representationId"] as const).map((k) => (
          <label key={k} className="flex flex-col gap-1 text-meta">
            <span className="uppercase tracking-label text-ink-3">{k}</span>
            <input className="rounded-control border border-rule bg-interactive px-2.5 py-1 text-meta text-ink outline-none focus:border-accent" value={(descriptor[k] as string) ?? ""} onChange={(e) => update({ [k]: e.target.value || undefined } as Partial<Descriptor>)} />
          </label>
        ))}
        <label className="flex flex-col gap-1 text-meta">
          <span className="uppercase tracking-label text-ink-3">{t("policyInspector.tags")}</span>
          <input className="rounded-control border border-rule bg-interactive px-2.5 py-1 text-meta text-ink outline-none focus:border-accent" value={(descriptor.tags ?? []).join(",")} onChange={(e) => update({ tags: e.target.value.split(",").map((tag) => tag.trim()).filter(Boolean) })} />
        </label>
      </div>
      </details>

      {representationLabel && eff.data?.explanationContext.representationId && (
        <div className="mb-6 flex flex-wrap items-center gap-2 rounded-control border border-rule px-3 py-2 text-meta text-ink-3" data-testid="policy-representation-context">
          <StateChip tone="info">{representationLabel}</StateChip>
          <span>{t("policyInspector.target")}</span>
          <span className="font-mono text-meta text-ink-2">{eff.data.explanationContext.representationId}</span>
        </div>
      )}

      {reset.isError && <p role="alert" className="mt-2 text-ui text-danger">{reset.error.message || t("settings.error.request")}</p>}
      {eff.isError && <p role="alert" className="text-ui text-danger">{t("policyInspector.failed")}</p>}
      {eff.data && (
        <>
          <SectionLabel trailing={t("policyInspector.version", { version: eff.data.policyVersion })}>
            {t("policyInspector.effective")}
          </SectionLabel>
          <div className="overflow-x-auto">
            <table className="w-full text-ui">
              <thead>
                <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                  <th className="py-2 pr-3">{t("policyInspector.col.field")}</th>
                  <th className="py-2 pr-3">{t("policyInspector.col.effective")}</th>
                  <th className="py-2 pr-3">{t("policyInspector.col.source")}</th>
                  <th className="py-2 pr-3">{t("policyInspector.col.state")}</th>
                  <th className="py-2 pr-3">{t("policyInspector.col.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {Object.keys(eff.data.fields).sort().map((field) => {
                  const prov = eff.data!.provenance[field]!;
                  const hist = eff.data!.history[field] ?? [];
                  const inheritedFrom = hist.filter((h) => h.overridden);
                  const tone: StateTone = conflictFields.has(field) ? "warning" : inheritedFrom.length > 0 ? "info" : "neutral";
                  const stateLabel = conflictFields.has(field)
                    ? t("policyInspector.state.conflict")
                    : inheritedFrom.length > 0
                      ? t("policyInspector.state.overridden")
                      : t("policyInspector.state.set");
                  return (
                    <tr key={field} className="border-b border-rule/50 align-top">
                      <td className="py-2 pr-3 text-ink-2">{field}</td>
                      <td className="py-2 pr-3 text-ink">{val(eff.data!.fields[field])}</td>
                      <td className="py-2 pr-3">
                        <span className="text-meta text-ink-2">{prov.scopeType}</span>
                        {prov.scopeId && <span className="ml-1 text-meta text-ink-3">{prov.scopeId}</span>}
                        {inheritedFrom.length > 0 && <div className="text-meta text-ink-3">{t("policyInspector.overrode", { values: inheritedFrom.map((h) => `${h.scopeType}=${val(h.value)}`).join(", ") })}</div>}
                      </td>
                      <td className="py-2 pr-3">
                        <StateChip tone={tone}>{stateLabel}</StateChip>
                        {conflictFields.has(field) && <div className="text-meta text-warning">{eff.data!.conflicts.find((c) => c.field === field)!.candidates.map((c) => `${c.scopeId ?? "?"}:${val(c.value)}(p${c.priority})`).join(" vs ")}</div>}
                      </td>
                      <td className="py-2 pr-3">
                        <Button onClick={() => reset.mutate({ scopeType: prov.scopeType, scopeId: prov.scopeId, field })} disabled={reset.isPending}>
                          {t("policyInspector.reset")}
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {skipped.length > 0 && (
            <>
              <SectionLabel>{t("policyInspector.skipped")}</SectionLabel>
              {skipped.map((c, i) => (
                <LedgerRow key={i} metrics={c.reason ?? ""}>
                  <span className="text-meta text-ink-2">
                    {c.scopeType} {c.scopeId ?? ""}
                  </span>
                </LedgerRow>
              ))}
            </>
          )}

          <SectionLabel>{t("policyInspector.simulate")}</SectionLabel>
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1 text-meta">
              <span className="uppercase tracking-label text-ink-3">{t("policyInspector.sim.scope")}</span>
              <select className="rounded-control border border-rule bg-transparent px-2 py-1 text-ink" value={simScope} onChange={(e) => setSimScope(e.target.value)} aria-describedby="policy-simulation-scope-help">
                {["global", "domain", "library", "source", "tag", "entity", "edition", "representation"].map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-meta">
              <span className="uppercase tracking-label text-ink-3">{t("policyInspector.sim.field")}</span>
              <input className="rounded-control border border-rule bg-transparent px-2 py-1 text-ink" value={simField} onChange={(e) => setSimField(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-meta">
              <span className="uppercase tracking-label text-ink-3">{t("policyInspector.sim.value")}</span>
              <input className="rounded-control border border-rule bg-transparent px-2 py-1 text-ink" value={simValue} onChange={(e) => setSimValue(e.target.value)} />
            </label>
            <Button variant="primary" onClick={() => sim.mutate()} disabled={!simField || !simScopeAvailable || sim.isPending}>
              {t("policyInspector.sim.preview")}
            </Button>
          </div>
          <p id="policy-simulation-scope-help" className="mt-2 text-meta text-ink-3">
            {simScopeAvailable
              ? t("policyInspector.sim.at", { scope: `${simScope}${simScopeId ? ` ${simScopeId}` : ""}` })
              : t("policyInspector.sim.needsId", { scope: simScope })}
          </p>
          {sim.isError && <p role="alert" className="mt-3 text-ui text-danger">{t("policyInspector.sim.failed")}</p>}
          {sim.data && (
            <div role="status" aria-live="polite" className="mt-3 rounded-control border border-rule p-3 text-ui text-ink-2">
              <div>
                <span className="">{simField}</span>: <span className="text-ink-3">{val(eff.data.fields[simField])}</span> → <span className="text-ink">{val(sim.data.fields[simField])}</span>
              </div>
              <div className="mt-1 text-meta text-ink-3">
                {t("policyInspector.sim.projected", {
                  source: projectedProvenance
                    ? `${projectedProvenance.scopeType}${projectedProvenance.scopeId ? ` ${projectedProvenance.scopeId}` : ""}`
                    : t("policyInspector.sim.none"),
                  version: sim.data.policyVersion,
                })}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function mostSpecificId(d: Descriptor, scope: string): string | null {
  const map: Record<string, string | undefined> = { global: undefined, domain: d.domain, library: d.libraryId, source: d.sourceId, tag: d.tags?.[0], entity: d.entityId, edition: d.editionId, representation: d.representationId };
  return map[scope] ?? null;
}
function coerce(v: string): unknown {
  if (v === "true") return true;
  if (v === "false") return false;
  if (v !== "" && !Number.isNaN(Number(v))) return Number(v);
  return v;
}
