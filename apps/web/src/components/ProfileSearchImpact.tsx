import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { isCurrentLibraryAdmin } from "../lib/library-batch-authority.js";
import { createRequestId } from "../lib/request-id.js";
import { PROFILE_IMPACT_DEBOUNCE_MS, profileImpactCompactSummary, profileImpactDraftKey, profileImpactRequest, readProfileImpactResponse, searchRelevantDraft } from "../lib/profile-search-impact.js";
import type { ProfileSemanticValues } from "../lib/profile-semantic-diff.js";
import type { QualityProfileImpactDraft } from "@mediarr/contracts";
import { Button, QueryErrorState } from "./ui/index.js";
import { t } from "../i18n/messages.js";

export { searchRelevantDraft } from "../lib/profile-search-impact.js";
interface Props { profileId: string; expectedUpdatedAt: string; current: ProfileSemanticValues; proposed: ProfileSemanticValues; summaryHost?: HTMLElement | null }
const footer = (host: HTMLElement | null | undefined, text: string) => host ? createPortal(text, host) : null;
/** A debounced read-only estimate. Saving and acquisition remain separate existing actions. */
export function ProfileSearchImpact(props: Props) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), draft = searchRelevantDraft(props.current, props.proposed);
  if (!draft) return null;
  if (session.isError) return <><QueryErrorState error={session.error} onRetry={() => void session.refetch()} code="PROFILE-IMPACT-SESSION" />{footer(props.summaryHost, t("profileImpactAuto.compactUnknown"))}</>;
  if (!scope) return <><p role="status">{t("profileImpactAuto.loading")}</p>{footer(props.summaryHost, t("profileImpactAuto.loading"))}</>;
  if (session.data?.user.role !== "admin") return <><p className="text-meta text-ink-3">{t("profileImpactAuto.adminRequired")}</p>{footer(props.summaryHost, t("profileImpactAuto.compactUnknown"))}</>;
  return <ScopedProfileSearchImpact key={JSON.stringify([props.profileId, props.expectedUpdatedAt, ...scope, "admin"])} {...props} draft={draft} scope={scope} />;
}
function ScopedProfileSearchImpact({ profileId, expectedUpdatedAt, current, draft, scope, summaryHost }: Props & { draft: QualityProfileImpactDraft; scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), signature = profileImpactDraftKey([current, draft]), latest = useRef(signature), alive = useRef(true), [settled, setSettled] = useState<string | null>(null);
  latest.current = signature;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // Each draft visit is a fresh read, including returning to a previously evaluated concept.
  const visit = useMemo(() => ({ signature, id: createRequestId() }), [signature]);
  useEffect(() => { setSettled(null); const timer = setTimeout(() => setSettled(signature), PROFILE_IMPACT_DEBOUNCE_MS); return () => clearTimeout(timer); }, [signature]);
  const prepared = (() => { try { return { request: profileImpactRequest(profileId, expectedUpdatedAt, draft), error: null }; } catch (error) { return { request: null, error: error instanceof Error ? error : new Error(t("profileImpactAuto.invalidDraft")) }; } })();
  const request = prepared.request, currentScope = () => alive.current && isCurrentLibraryAdmin(qc, scope) && latest.current === signature;
  const query = useQuery({ queryKey: ["profile-search-impact", profileId, expectedUpdatedAt, ...scope, "admin", signature, visit.id],
    enabled: settled === signature && request !== null, retry: false, gcTime: 0, staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      if (!request || !currentScope()) throw new Error(t("profileImpactAuto.invalidEvidence"));
      signal.throwIfAborted();
      const value = readProfileImpactResponse(await api<unknown>("/operations/changes/plan-profile", { method: "POST", body: JSON.stringify(request), signal }), request, current);
      signal.throwIfAborted();
      if (!currentScope()) throw new Error(t("profileImpactAuto.invalidEvidence"));
      return value;
    },
  });
  const evidence = settled === signature && query.isSuccess && !query.isFetching ? query.data.impact.searches : null;
  const refresh = () => { if (settled === signature && request && currentScope()) void query.refetch(); };
  const compact = prepared.error || query.isError ? t("profileImpactAuto.compactUnknown") : evidence ? profileImpactCompactSummary(evidence) : `${t("profileImpactAuto.title")}: ${t(settled !== signature ? "profileImpactAuto.waiting" : "profileImpactAuto.loading")}`;
  return <><section aria-label={t("profileImpactAuto.title")} className="min-w-0 space-y-2 rounded-control border border-rule bg-interactive p-3 text-meta">
    <h3 className="font-medium">{t("profileImpactAuto.title")}</h3>
    <p className="text-ink-3">{t("profileImpactAuto.scope")}</p>
    {prepared.error ? <p role="alert">{prepared.error.message}</p> : settled !== signature ? <p role="status">{t("profileImpactAuto.waiting")}</p> : query.isError ? <QueryErrorState error={query.error} onRetry={refresh} code="PROFILE-SEARCH-IMPACT" /> : !evidence ? <p role="status">{t("profileImpactAuto.loading")}</p> : <div role="status" className="space-y-2">
      <p>{t("profileImpactAuto.window", { scanned: evidence.scanned, limit: evidence.scanLimit })}</p>
      <p>{t("profileImpactAuto.slots", { before: evidence.upgradeTargetsBefore, after: evidence.upgradeTargetsAfter, added: evidence.newlyEligible, removed: evidence.noLongerEligible })}</p>
      <p>{t("profileImpactAuto.unknown", { before: evidence.unknownBefore, after: evidence.unknownAfter })}</p>
      <p className="text-ink-3">{t(evidence.complete ? "profileImpactAuto.complete" : "profileImpactAuto.incomplete")}</p>
      {(evidence.unknownBefore > 0 || evidence.unknownAfter > 0) && <p className="text-ink-3">{t("profileImpactAuto.unknownHint")}</p>}
    </div>}
    {draft.minFormatScore !== undefined && <p className="text-ink-3">{t("profileImpactAuto.minimumHint")}</p>}
    <Button variant="ghost" disabled={settled !== signature || !request || query.isFetching} onClick={refresh}>{t("profileImpactAuto.refresh")}</Button>
  </section>{footer(summaryHost, compact)}</>;
}
