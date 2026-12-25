/**
 * Routine-failure explanations (Explainability). Every Attention incident answers the same six
 * questions, so an operator never has to infer what broke, why, whether data is at risk, what
 * Mediarr already did and what to do next. Specific evidence stays in the incident title/detail.
 */
export interface IncidentExplanation {
  what: string;
  why: string;
  impact: string;
  dataSafety: string;
  attempted: string;
  recommended: string;
}

/** Defaults for incident kinds raised from fixed code paths. */
export const INCIDENT_EXPLANATIONS = {
  "periodical-archive-policy-held": {
    what: "Some configured periodical archives could not be admitted.",
    why: "The policy owner, target, current source evidence or queue was unavailable or changed.",
    impact: "Some older issues remain in place; separately verified queued moves retain their journal and recovery path.",
    dataSafety: "Archiving never falls back to recycling files.",
    attempted: "Mediarr checked the current policy and reviewed a bounded batch through the shared relocation pipeline.",
    recommended: "Review the archive folder and issue operations, correct unavailable evidence, then preview and save the policy again.",
  },
  "periodical-retention-policy-held": {
    what: "The saved retention action was not recognized.",
    why: "The stored policy is unsupported or incomplete.",
    impact: "Automatic retention stops until an administrator saves a valid choice.",
    dataSafety: "All issue files are kept; no unknown action is treated as permission to recycle.",
    attempted: "Mediarr read the policy after import and withheld destructive work.",
    recommended: "Choose Keep all, Remove or Archive in the publication settings and review the current preview.",
  },
  "periodical-archive-review": {
    what: "Retention could not confirm some archive or relocation evidence.",
    why: "The current file, ownership, target or completed operation no longer agrees with the retained proof.",
    impact: "Affected files are excluded from automatic retention.",
    dataSafety: "Uncertain files are kept rather than recycled.",
    attempted: "Mediarr compared archive receipts with current file and ownership metadata.",
    recommended: "Review the affected issue and its archive operations; reconcile changed files before retrying retention.",
  },
  "download-stalled": {
    what: "A download stopped making progress.",
    why: "The download client reported no progress within the stall window, usually because no seeders/servers are available.",
    impact: "The item is not acquired until a working release is downloaded.",
    dataSafety: "No library files were changed; the partial download stays in the client.",
    attempted:
      "Mediarr recorded the stall and applies its recovery policy (re-Hunt or blocklist) where allowed.",
    recommended:
      "Check the release in Activity; remove it or let Mediarr search for another release.",
  },
  "download-failed": {
    what: "A download failed in the download client.",
    why: "The client reported a failure (for example a missing or corrupt release, or a client error).",
    impact: "The item is not acquired from this release.",
    dataSafety: "No library files were changed.",
    attempted:
      "Mediarr recorded the failure and applies its recovery policy (re-Hunt or blocklist) where allowed.",
    recommended: "Review the failure in Activity and search again or choose another release.",
  },
  "download-reconciliation": {
    what: "A download's state cannot be proven.",
    why: "The client and Mediarr disagree about the download (it vanished, moved or changed) and Mediarr will not guess.",
    impact: "Import of this download is held until the state is reconciled.",
    dataSafety: "Nothing was imported, moved or deleted; ambiguity becomes review work.",
    attempted:
      "Mediarr compared the client's report with its own records and stopped automatic handling.",
    recommended:
      "Open the item in Activity, confirm what happened in the client, then resolve or retry.",
  },
  "import-failed": {
    what: "A completed download could not be imported.",
    why: "The files did not satisfy the import checks (identity, quality, size or path) or the import step errored.",
    impact: "The item stays missing (or at its old quality) in the library.",
    dataSafety:
      "The library was not changed; the downloaded files remain where the client left them.",
    attempted: "Mediarr ran its import checks and applied the recovery policy where allowed.",
    recommended:
      "Review the reason in Activity; import manually through the Workbench or search again.",
  },
  "import-reconciliation": {
    what: "An import needs a human decision.",
    why: "The download matched more than one possibility or conflicted with existing files, so it is ambiguous.",
    impact: "The item is not imported until reviewed.",
    dataSafety:
      "Nothing was overwritten, moved or deleted; ambiguity is never resolved by guessing.",
    attempted: "Mediarr stopped the import and kept the evidence for review.",
    recommended: "Open the import in the Workbench, choose the correct target, then import.",
  },
  "unpack-reconciliation": {
    what: "An archive in a download needs review before it can be unpacked.",
    why: "The archive's contents could not be matched safely to the expected files.",
    impact: "The download is not imported until reviewed.",
    dataSafety: "Nothing was extracted into the library.",
    attempted: "Mediarr inspected the archive listing and stopped before extracting.",
    recommended: "Review the archive in the Workbench and import the correct files manually.",
  },
  "unsafe-archive": {
    what: "A download contained an archive Mediarr refused to unpack.",
    why: "The archive is unsafe (for example path traversal, links, excessive size or nested executables).",
    impact: "The download will not be imported.",
    dataSafety:
      "Nothing was extracted; the library and filesystem outside the download are untouched.",
    attempted: "Mediarr validated the archive and refused it.",
    recommended: "Remove the release and blocklist it, then search for another release.",
  },
  integration: {
    what: "An import list or integration is failing.",
    why: "The remote service rejected requests or returned items Mediarr could not use.",
    impact: "New items from this source are not added until it works again.",
    dataSafety: "Existing library items are unchanged; nothing is removed because a list failed.",
    attempted: "Mediarr recorded the failure and will retry on the next scheduled sync.",
    recommended: "Check the source URL and credentials, then run the list again.",
  },
  "metadata-provider": {
    what: "A metadata provider request failed.",
    why: "The provider was unreachable, rejected the credential or returned no usable data.",
    impact: "Metadata or collection membership is not refreshed until the provider responds.",
    dataSafety: "Existing metadata and media files are unchanged.",
    attempted: "Mediarr kept the last good data and recorded the error.",
    recommended: "Check the provider credential under Integrations, then refresh again.",
  },
  "metadata-provider-credential-rejected": {
    what: "A metadata provider refuses the configured API key.",
    why: "The provider answered the login with HTTP 401/403: the key or PIN is wrong, expired or revoked.",
    impact: "That provider adds no artwork, overviews or episode data until the key is replaced; other providers keep working.",
    dataSafety: "Nothing is changed or removed; existing metadata stays as it is.",
    attempted:
      "Mediarr recorded the refusal once in provider health and stopped retrying it for each item.",
    recommended: "Replace the key under Integrations → Metadata providers; the incident clears after the next successful answer.",
  },
  "source-sync-failed": {
    what: "Mediarr could not repeat the import of a kept source app.",
    why: "The old app was unreachable, refused its API key, or part of its import could not be applied.",
    impact: "Changes made in that app since the last good sync are not in Mediarr yet, and its takeover evidence ages.",
    dataSafety: "Nothing is removed; what was imported earlier stays as it is.",
    attempted: "Mediarr recorded the failure and tries again at the next scheduled sync.",
    recommended: "Check the app and its API key under Migration → Kept sources, then sync again.",
  },
  "source-items-removed": {
    what: "A kept source app no longer lists items Mediarr took over from it, so Mediarr stopped monitoring them.",
    why: "They were deleted in that app. A complete read of its library no longer lists them and nobody had changed them in Mediarr.",
    impact: "Mediarr no longer searches for these items or their seasons, episodes or albums; it does not hunt what the old app dropped.",
    dataSafety: "Nothing is deleted: the items, their files and their history stay in Mediarr.",
    attempted: "Mediarr set the items and their children to unmonitored and noted them under Migration → Kept sources.",
    recommended: "Check the list. Monitor an item again in Mediarr if you still want it; Mediarr then keeps your choice.",
  },
  "series-identity-review": {
    what: "Mediarr cannot confirm which TMDB entry a series belongs to.",
    why: "The series was matched on title and TheTVDB points at another entry, or TMDB has no entry for it at all.",
    impact: "New episodes of this series are not added until the match is confirmed or corrected.",
    dataSafety: "Existing episodes, files and settings stay as they are; nothing is renamed or removed.",
    attempted: "Mediarr held the episode refresh instead of retrying it every hour.",
    recommended: "Open the series and use Episode order → TMDB entry to correct the match where offered.",
  },
  "music-disc-folders-held": {
    what: "Some albums filed in disc folders still show each disc as a separate version.",
    why: "Their album folder also holds loose tracks that overlap the disc folders, or imports are already linked to a disc.",
    impact: "Those albums show more than one version until the folders are tidied.",
    dataSafety: "No file was moved, renamed or removed; Mediarr only joins database records it can prove.",
    attempted: "Mediarr joined every album it could and left these alone.",
    recommended: "Remove duplicate loose tracks or move them into the right disc folder, then scan the music library again.",
  },
  "metadata-provider-missing": {
    what: "Metadata enrichment is paused.",
    why: "No metadata provider credential is configured.",
    impact: "Posters, backdrops and overviews are not fetched for new or changed items.",
    dataSafety: "Nothing is changed or removed; enrichment simply waits.",
    attempted:
      "Mediarr skipped the enrichment sweep instead of re-queuing the library every cycle.",
    recommended: "Add a TMDB or TheTVDB API key under Integrations → Metadata providers.",
  },
  "backup-offsite-failed": {
    what: "The encrypted offsite backup upload failed.",
    why: "The S3-compatible endpoint was unreachable or rejected the request (credentials, bucket or permissions).",
    impact: "The newest backup exists only locally until an upload succeeds.",
    dataSafety: "The local backup is intact and nothing was deleted locally or remotely.",
    attempted:
      "Mediarr tried the upload after the scheduled backup and will try again after the next one.",
    recommended:
      "Check the MEDIARR_OFFSITE_S3_* settings, then use System → Backups → Upload newest backup.",
  },
  notification_delivery_failing: {
    what: "A notification target is not delivering.",
    why: "Repeated deliveries to this target failed (unreachable endpoint or rejected credential).",
    impact: "Alerts routed to this target are not reaching you.",
    dataSafety: "No media or configuration was changed.",
    attempted: "Mediarr keeps retrying queued notifications with backoff.",
    recommended: "Open Integrations, test the target and fix its URL or credential.",
  },
} as const satisfies Record<string, IncidentExplanation>;

export type ExplainedIncidentKind = keyof typeof INCIDENT_EXPLANATIONS;

const LIMIT = 600;
const clean = (value: unknown): string | null =>
  typeof value === "string" && value.trim()
    ? value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, LIMIT)
    : null;

/** Parses a stored explanation; anything malformed is treated as absent, never partially shown. */
export function readIncidentExplanation(raw: string | null): IncidentExplanation | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const fields = ["what", "why", "impact", "dataSafety", "attempted", "recommended"] as const;
    const parsed = Object.fromEntries(fields.map((field) => [field, clean(value[field])]));
    return fields.every((field) => parsed[field] !== null)
      ? (parsed as unknown as IncidentExplanation)
      : null;
  } catch {
    return null;
  }
}

/** The explanation to store for an incident: the call site's own, else the kind's default. */
export function explanationFor(
  kind: string,
  explicit: IncidentExplanation | undefined
): IncidentExplanation | null {
  return (
    explicit ??
    (INCIDENT_EXPLANATIONS as Record<string, IncidentExplanation | undefined>)[kind] ??
    null
  );
}
