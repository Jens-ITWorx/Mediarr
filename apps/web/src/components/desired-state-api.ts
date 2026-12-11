import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";

export interface DesiredStateItem {
  name: string;
  externalId: string | null;
  sourceId: string | null;
  sourceName: string | null;
  status:
    "IN_SYNC" | "DRIFTED" | "OUTDATED" | "DEPRECATED" | "OVERRIDDEN" | "MISSING" | "UNMANAGED";
  mode: "managed" | "override" | "ignored" | null;
  detail: string;
  fields: string[];
  revision: string | null;
}

export interface PolicySource {
  id: string;
  name: string;
  url: string | null;
  pinnedRevision: string | null;
  lastSyncedRevision: string | null;
  lastSyncedAt: string | null;
  lastError: string | null;
  enabled: boolean;
  autoAdopt: boolean;
  pendingRevision: boolean;
}

export interface PolicyFormatDefinition {
  name: string;
  spec: unknown;
  mediaDomains?: string[] | null;
  trashId?: string | null;
}

export interface PolicyDefinitions {
  revision?: string | null;
  formats?: PolicyFormatDefinition[];
  trashFormats?: unknown[];
}

export type SyncAction =
  "add" | "update" | "adopt" | "skip-override" | "skip-ignored" | "deprecate" | "unchanged";

export interface SyncPreview {
  sourceId: string;
  sourceName: string;
  fromRevision: string | null;
  toRevision: string | null;
  contentHash: string;
  entries: {
    name: string;
    externalId: string | null;
    action: SyncAction;
    reason: string;
    fields?: string[];
  }[];
  summary: Record<SyncAction, number>;
}

export interface ParsedPolicyDefinitions {
  body: PolicyDefinitions;
  /** Changes whenever the exact request being previewed changes. */
  fingerprint: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parse the operator-supplied source document before it reaches the API.
 *
 * A configured pin is authoritative over a revision embedded in pasted JSON. This keeps the UI's
 * promise that moving a pin and previewing that pin are one coherent workflow. The server still
 * validates every field and recomputes the plan before applying it.
 */
export function parsePolicyDefinitions(
  raw: string,
  pinnedRevision: string | null
): ParsedPolicyDefinitions {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(t("residual.definition_document_must_be_valid_json_d1dab4"));
  }
  if (!isRecord(parsed)) throw new Error(t("residual.definition_document_must_be_a_json_object_6d9917"));

  const hasFormats = Object.hasOwn(parsed, "formats");
  const hasTrashFormats = Object.hasOwn(parsed, "trashFormats");
  if (hasFormats === hasTrashFormats) {
    throw new Error(t("residual.supply_exactly_one_of_formats_or_trashformats_2f2535"));
  }
  if (hasFormats && !Array.isArray(parsed["formats"])) {
    throw new Error(t("residual.formats_must_be_an_array_816ec2"));
  }
  if (hasTrashFormats && !Array.isArray(parsed["trashFormats"])) {
    throw new Error(t("residual.trashformats_must_be_an_array_61e0e4"));
  }
  if (
    parsed["revision"] !== undefined &&
    parsed["revision"] !== null &&
    typeof parsed["revision"] !== "string"
  ) {
    throw new Error(t("residual.revision_must_be_a_string_or_null_630c62"));
  }

  const body = {
    ...parsed,
    revision: pinnedRevision ?? (parsed["revision"] as string | null | undefined) ?? null,
  } as PolicyDefinitions;
  const fingerprint = JSON.stringify(body);
  return { body, fingerprint };
}

export function getDesiredState() {
  return api<{ items: DesiredStateItem[]; counts: Record<string, number> }>(
    "/policy/desired-state"
  );
}

export function getPolicySources() {
  return api<{ sources: PolicySource[] }>("/policy/sources");
}

export function getObserveStatus() {
  return api<{ observe: boolean }>("/operations/observe");
}

export function createPolicySource(input: {
  name: string;
  url: string | null;
  pinnedRevision: string | null;
  autoAdopt: boolean;
}) {
  return api<{ id: string }>("/policy/sources", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function pinPolicySource(sourceId: string, revision: string | null) {
  return api<{ id: string; pinnedRevision: string | null; applied: false }>(
    `/policy/sources/${encodeURIComponent(sourceId)}/pin`,
    { method: "PUT", body: JSON.stringify({ revision }) }
  );
}

export function previewPolicySource(sourceId: string, definitions: PolicyDefinitions) {
  return api<SyncPreview>(`/policy/sources/${encodeURIComponent(sourceId)}/preview`, {
    method: "POST",
    body: JSON.stringify(definitions),
  });
}

export function syncPolicySource(sourceId: string, definitions: PolicyDefinitions) {
  return api<SyncPreview>(`/policy/sources/${encodeURIComponent(sourceId)}/sync`, {
    method: "POST",
    body: JSON.stringify(definitions),
  });
}

export function setDesiredStateMode(
  name: string,
  mode: "managed" | "override" | "ignored",
  reason: string | null = null
) {
  return api(`/policy/desired-state/${encodeURIComponent(name)}/mode`, {
    method: "PUT",
    body: JSON.stringify({ mode, reason }),
  });
}

export function acceptDesiredStateDrift(name: string) {
  return api(`/policy/desired-state/${encodeURIComponent(name)}/accept-drift`, {
    method: "POST",
  });
}

export interface FetchedPolicyDocument {
  revision: string;
  formats?: unknown[];
  trashFormats?: unknown[];
  failed: { url: string; error: string }[];
}

/** Read-only fetch of the source's configured URL (TODO 79); the result is previewed before any sync. */
export function fetchPolicySourceDocument(sourceId: string) {
  return api<FetchedPolicyDocument>(`/policy/sources/${encodeURIComponent(sourceId)}/document`);
}
