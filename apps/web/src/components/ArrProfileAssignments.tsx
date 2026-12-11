import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../lib/api.js";
import { Button, SectionLabel } from "./ui/index.js";
import { t } from "../i18n/messages.js";

export interface ArrProfileReference {
  key: string;
  app: string;
  location: string;
  sourceId: number;
  fingerprint: string;
}

export interface ArrProfileCandidate {
  name: string;
  source: ArrProfileReference;
  qualityBasis?: true;
}

export interface ArrProfileTarget {
  id: string;
  name: string;
  revision: string;
  fingerprint: string;
  updatedAt: string;
}

export interface ArrProfileAssignment {
  source: ArrProfileReference;
  target: { id: string; revision: string };
}

interface Props {
  candidates: ArrProfileCandidate[];
  source: { app: string; url: string };
  admin: boolean;
  previewPending: boolean;
  applyPending: boolean;
  preflightAdmin: () => Promise<boolean>;
  invalidatePreview: () => void;
  repreview: (input: {
    sourceIdentity: string;
    apiKey: string;
    assignments: ArrProfileAssignment[];
  }) => void;
}

type TargetReadState = "idle" | "loading" | "loaded" | "error";

function normalizedLocation(value: string): string {
  return value.replace(/\/+$/, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function exactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function validCandidate(
  candidate: unknown,
  source: Props["source"]
): candidate is ArrProfileCandidate {
  if (
    !isRecord(candidate) ||
    !exactKeys(candidate, candidate.qualityBasis === true ? ["name", "qualityBasis", "source"] : ["name", "source"]) ||
    typeof candidate.name !== "string" ||
    !candidate.name.trim() ||
    !isRecord(candidate.source) ||
    !exactKeys(candidate.source, ["app", "fingerprint", "key", "location", "sourceId"]) ||
    !["radarr", "sonarr"].includes(source.app) ||
    candidate.source.app !== source.app ||
    typeof candidate.source.location !== "string" ||
    normalizedLocation(candidate.source.location) !== normalizedLocation(source.url) ||
    !Number.isSafeInteger(candidate.source.sourceId) ||
    (candidate.source.sourceId as number) <= 0 ||
    typeof candidate.source.fingerprint !== "string" ||
    !/^[a-f0-9]{64}$/.test(candidate.source.fingerprint)
  )
    return false;
  const ref = candidate.source;
  return (
    ref.key === JSON.stringify([ref.app, normalizedLocation(ref.location as string), ref.sourceId])
  );
}

function parseTargets(value: unknown): ArrProfileTarget[] {
  if (!isRecord(value) || !exactKeys(value, ["targets"]) || !Array.isArray(value.targets))
    throw new Error(t("arrProfileAssignments.activeMediarrProfilesCouldNot"));
  const targets: ArrProfileTarget[] = [];
  const ids = new Set<string>();
  for (const candidate of value.targets) {
    if (
      !isRecord(candidate) ||
      !exactKeys(candidate, ["fingerprint", "id", "name", "revision", "updatedAt"]) ||
      typeof candidate.id !== "string" ||
      !candidate.id.trim() ||
      ids.has(candidate.id) ||
      typeof candidate.name !== "string" ||
      !candidate.name.trim() ||
      typeof candidate.revision !== "string" ||
      !/^[a-f0-9]{64}$/.test(candidate.revision) ||
      typeof candidate.fingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(candidate.fingerprint) ||
      typeof candidate.updatedAt !== "string" ||
      !Number.isFinite(Date.parse(candidate.updatedAt))
    )
      throw new Error(t("arrProfileAssignments.activeMediarrProfilesCouldNot"));
    ids.add(candidate.id);
    targets.push(candidate as unknown as ArrProfileTarget);
  }
  return targets;
}

/*
 * A target read is deliberately demand-loaded below; do not turn this into a query that runs when
 * a strict preview is first shown.
 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : t("arrProfileAssignments.theProfileRequestFailedRetry");
}

export function ArrProfileAssignments({
  candidates,
  source,
  admin,
  previewPending,
  applyPending,
  preflightAdmin,
  invalidatePreview,
  repreview,
}: Props) {
  const identity = JSON.stringify([source.app, source.url]);
  const lifecycle = useRef(0);
  const operation = useRef(0);
  const [targets, setTargets] = useState<ArrProfileTarget[]>([]);
  const [readState, setReadState] = useState<TargetReadState>("idle");
  const [selected, setSelected] = useState<Record<string, { id: string; revision: string }>>({});
  const [error, setError] = useState<string | null>(null);
  const [reviewPending, setReviewPending] = useState(false);

  useEffect(() => {
    const mountedLifecycle = ++lifecycle.current;
    return () => {
      if (lifecycle.current === mountedLifecycle) lifecycle.current += 1;
      operation.current += 1;
    };
  }, [identity]);

  const candidatesValid =
    candidates.length > 0 && candidates.every((candidate) => validCandidate(candidate, source));
  const selectedCount = candidatesValid
    ? candidates.filter((candidate) => selected[candidate.source.key]).length
    : 0;
  const busy = previewPending || applyPending || reviewPending || readState === "loading";

  async function loadTargets(clearSelection: boolean) {
    if (!admin || previewPending || applyPending || reviewPending) return;
    const requestLifecycle = lifecycle.current;
    const requestOperation = ++operation.current;
    if (clearSelection) {
      invalidatePreview();
      setSelected({});
    }
    setError(null);
    setReadState("loading");
    try {
      const result = await api<unknown>("/migration/arr/profile-targets");
      if (lifecycle.current !== requestLifecycle || operation.current !== requestOperation) return;
      setTargets(parseTargets(result));
      setReadState("loaded");
    } catch (requestError) {
      if (lifecycle.current !== requestLifecycle || operation.current !== requestOperation) return;
      setTargets([]);
      setReadState("error");
      setError(errorMessage(requestError));
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!admin || previewPending || applyPending || reviewPending || readState !== "loaded") return;
    const capturedLifecycle = lifecycle.current;
    const capturedOperation = ++operation.current;
    const sourceIdentity = identity;
    const form = event.currentTarget;
    const apiKey = String(new FormData(form).get("assignmentApiKey") ?? "").trim();
    form.reset();
    if (!apiKey) {
      setError(t("residual.re_enter_the_source_api_key_to_rebuild_this_reviewed_2b61fc"));
      return;
    }
    const assignments = candidates.flatMap((candidate) => {
      const target = selected[candidate.source.key];
      return target ? [{ source: candidate.source, target }] : [];
    });
    if (!assignments.length) {
      setError(t("residual.select_at_least_one_active_mediarr_profile_before_re_d095b6"));
      return;
    }
    setError(null);
    setReviewPending(true);
    invalidatePreview();
    try {
      const currentAdmin = await preflightAdmin();
      if (lifecycle.current !== capturedLifecycle || operation.current !== capturedOperation)
        return;
      if (!currentAdmin) {
        setError(t("residual.current_administrator_access_could_not_be_confirmed__265c19"));
        return;
      }
      if (sourceIdentity !== JSON.stringify([source.app, source.url])) return;
      repreview({ sourceIdentity, apiKey, assignments });
    } catch (requestError) {
      if (lifecycle.current === capturedLifecycle && operation.current === capturedOperation)
        setError(errorMessage(requestError));
    } finally {
      if (lifecycle.current === capturedLifecycle && operation.current === capturedOperation)
        setReviewPending(false);
    }
  }

  if (!admin) return null;

  return (
    <section
      role="region"
      aria-label={t("arrProfileAssignments.arrProfileAssignments")}
      className="mt-4 grid min-w-0 gap-3 rounded-control border border-rule p-3 sm:p-4"
    >
      <div className="min-w-0">
        <SectionLabel>{t("arrProfileAssignments.explicitMediarrProfileAssignments")}</SectionLabel>
        <p className="mt-1 text-ui text-ink-2">{t("arrProfileAssignments.chooseAnActiveMediarrProfile")}</p>
      </div>
      {!candidatesValid && (
        <p role="alert" className="border-l-4 border-danger bg-danger/10 px-3 py-2 text-ui">{t("arrProfileAssignments.theSourceProfileIdentityCould")}</p>
      )}
      {candidatesValid && (
        <form className="grid min-w-0 gap-3" onSubmit={submit}>
          <fieldset disabled={busy} className="grid min-w-0 gap-3">
            {readState === "idle" && (
              <Button type="button" onClick={() => void loadTargets(false)}>{t("arrProfileAssignments.loadActiveMediarrProfiles")}</Button>
            )}
            {readState === "loading" && (
              <p role="status" className="text-ui text-ink-2">{t("arrProfileAssignments.loadingActiveMediarrProfiles")}</p>
            )}
            {readState === "error" && (
              <Button type="button" onClick={() => void loadTargets(false)}>{t("arrProfileAssignments.retryActiveProfileRead")}</Button>
            )}
            {readState === "loaded" && (
              <>
                <div className="grid min-w-0 gap-3">
                  {candidates.map((candidate) => (
                    <label key={candidate.source.key} className="grid min-w-0 gap-1 text-ui">
                      <span className="font-medium text-ink">
                        {t("arrProfileAssignments.profile", { name: candidate.name, app: candidate.source.app, sourceId: candidate.source.sourceId })}
                      </span>
                      {candidate.qualityBasis && (
                        <span className="text-ink-2">{t("arrProfileAssignments.reviewQualityBasis")}</span>
                      )}
                      <select
                        aria-label={t("arrProfileAssignments.mediarrTargetFor", { name: candidate.name })}
                        className="min-h-11 w-full min-w-0 rounded-control border border-rule bg-interactive px-3 text-ink md:min-h-9"
                        value={selected[candidate.source.key]?.id ?? ""}
                        onChange={(event) => {
                          if (applyPending) return;
                          const target = targets.find((item) => item.id === event.target.value);
                          invalidatePreview();
                          setSelected((current) => {
                            const next = { ...current };
                            if (target)
                              next[candidate.source.key] = {
                                id: target.id,
                                revision: target.revision,
                              };
                            else delete next[candidate.source.key];
                            return next;
                          });
                          setError(null);
                        }}
                      >
                        <option value="">{t("arrProfileAssignments.selectAMediarrProfile")}</option>
                        {targets.map((target) => (
                          <option key={target.id} value={target.id}>
                            {target.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
                {targets.length === 0 ? (
                  <p className="text-ui text-ink-2">{t("arrProfileAssignments.noActiveVideoProfilesAre")}</p>
                ) : null}
                <Button type="button" variant="secondary" onClick={() => void loadTargets(true)}>{t("arrProfileAssignments.refreshMediarrProfiles")}</Button>
                <label className="grid min-w-0 gap-1 text-ui">
                  <span>{t("arrProfileAssignments.reEnterApiKeyTo")}</span>
                  <input
                    name="assignmentApiKey"
                    type="password"
                    autoComplete="off"
                    aria-label={t("arrProfileAssignments.reEnterApiKeyTo")}
                    className="min-h-11 w-full min-w-0 rounded-control border border-rule bg-interactive px-3 text-meta md:min-h-9"
                  />
                </label>
                <p className="text-meta text-ink-3">{t("arrProfileAssignments.theKeyIsSentOnly")}</p>
                <Button type="submit" variant="primary" disabled={selectedCount === 0}>{t("arrProfileAssignments.rebuildPreviewWithAssignments")}</Button>
              </>
            )}
          </fieldset>
        </form>
      )}
      {error && (
        <p role="alert" className="border-l-4 border-danger bg-danger/10 px-3 py-2 text-ui">
          {error}
        </p>
      )}
    </section>
  );
}
