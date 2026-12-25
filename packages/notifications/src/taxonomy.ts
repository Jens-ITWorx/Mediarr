/**
 * Notification event taxonomy (§1/§12).
 *
 * The job engine emits dozens of internal transitions per acquisition. Forwarding those to a chat
 * channel is how people turn notifications off — and once they are off, the one message that
 * mattered is lost too. So internal events are NORMALIZED into a small set of classes a person
 * actually cares about, and anything without a mapping is deliberately dropped rather than
 * forwarded "just in case".
 */

export type NotificationEventClass =
  | "ACQUISITION_STARTED"
  | "ACQUISITION_COMPLETED"
  | "ACQUISITION_FAILED"
  | "DOWNLOAD_STALLED"
  | "DOWNLOAD_RECONCILIATION_REQUIRED"
  | "IMPORT_COMPLETED"
  | "IMPORT_FAILED"
  | "UNPACK_FAILED"
  | "SUSPICIOUS_PAYLOAD"
  | "QUARANTINED"
  | "PROVIDER_UNHEALTHY"
  | "CREDENTIAL_INVALID"
  | "STORAGE_WARNING"
  | "BACKUP_FAILED"
  | "SHADOW_DISCREPANCY"
  | "ATTENTION_REQUIRED"
  | "UPDATE_AVAILABLE"
  | "DIGITAL_RELEASE_REMINDER";

export type NotificationSeverity = "info" | "warning" | "critical";

/** Ordered so a rule can say "at least warning" without enumerating the rest. */
export const SEVERITY_RANK: Record<NotificationSeverity, number> = {
  info: 10,
  warning: 20,
  critical: 30,
};

export interface EventClassDescriptor {
  class: NotificationEventClass;
  severity: NotificationSeverity;
  label: string;
  /** what a person should understand from receiving it */
  meaning: string;
  /** true when this is normally interesting to the person who requested the item, not just admins */
  requesterRelevant: boolean;
  /** true when this is an operational problem only an administrator can act on */
  adminOnly: boolean;
  /** eligible to be held back and batched into a digest instead of sent immediately */
  digestEligible: boolean;
}

export const EVENT_CLASSES: Record<NotificationEventClass, EventClassDescriptor> = {
  ACQUISITION_STARTED: {
    class: "ACQUISITION_STARTED",
    severity: "info",
    label: "Acquisition started",
    meaning: "A release was accepted and sent to a download client.",
    requesterRelevant: true,
    adminOnly: false,
    digestEligible: true,
  },
  ACQUISITION_COMPLETED: {
    class: "ACQUISITION_COMPLETED",
    severity: "info",
    label: "Acquisition completed",
    meaning: "The download finished and is ready to import.",
    requesterRelevant: true,
    adminOnly: false,
    digestEligible: true,
  },
  ACQUISITION_FAILED: {
    class: "ACQUISITION_FAILED",
    severity: "warning",
    label: "Acquisition failed",
    meaning: "A release could not be acquired; recovery decides whether to retry or hunt again.",
    requesterRelevant: true,
    adminOnly: false,
    digestEligible: true,
  },
  DOWNLOAD_STALLED: {
    class: "DOWNLOAD_STALLED",
    severity: "warning",
    label: "Download stalled",
    meaning: "A download stopped progressing and may need a different release.",
    requesterRelevant: false,
    adminOnly: false,
    digestEligible: true,
  },
  DOWNLOAD_RECONCILIATION_REQUIRED: {
    class: "DOWNLOAD_RECONCILIATION_REQUIRED",
    severity: "warning",
    label: "Download needs reconciliation",
    meaning: "Automatic import stopped and kept the payload for review; nothing was placed.",
    requesterRelevant: false,
    adminOnly: true,
    digestEligible: false,
  },
  IMPORT_COMPLETED: {
    class: "IMPORT_COMPLETED",
    severity: "info",
    label: "Import completed",
    meaning: "A file was placed in the library and linked to its canonical entity.",
    requesterRelevant: true,
    adminOnly: false,
    digestEligible: true,
  },
  IMPORT_FAILED: {
    class: "IMPORT_FAILED",
    severity: "warning",
    label: "Import failed",
    meaning: "The download succeeded but the file could not be placed.",
    requesterRelevant: true,
    adminOnly: false,
    digestEligible: true,
  },
  UNPACK_FAILED: {
    class: "UNPACK_FAILED",
    severity: "warning",
    label: "Unpack failed",
    meaning: "An archive could not be extracted safely; the original payload was preserved.",
    requesterRelevant: false,
    adminOnly: true,
    digestEligible: false,
  },
  SUSPICIOUS_PAYLOAD: {
    class: "SUSPICIOUS_PAYLOAD",
    severity: "critical",
    label: "Suspicious payload",
    meaning: "A payload contained something a media library must never import.",
    requesterRelevant: false,
    adminOnly: true,
    digestEligible: false,
  },
  QUARANTINED: {
    class: "QUARANTINED",
    severity: "critical",
    label: "Payload quarantined",
    meaning: "Unsafe output was contained with its provenance and needs a decision.",
    requesterRelevant: false,
    adminOnly: true,
    digestEligible: false,
  },
  PROVIDER_UNHEALTHY: {
    class: "PROVIDER_UNHEALTHY",
    severity: "warning",
    label: "Provider unhealthy",
    meaning: "A metadata or indexer provider is failing; the library stays usable from cache.",
    requesterRelevant: false,
    adminOnly: true,
    digestEligible: true,
  },
  CREDENTIAL_INVALID: {
    class: "CREDENTIAL_INVALID",
    severity: "critical",
    label: "Credential invalid",
    meaning: "A stored credential was rejected; that integration is doing nothing until it is fixed.",
    requesterRelevant: false,
    adminOnly: true,
    digestEligible: false,
  },
  STORAGE_WARNING: {
    class: "STORAGE_WARNING",
    severity: "warning",
    label: "Storage warning",
    meaning: "A storage root is low on space or unreachable.",
    requesterRelevant: false,
    adminOnly: true,
    digestEligible: false,
  },
  BACKUP_FAILED: {
    class: "BACKUP_FAILED",
    severity: "critical",
    label: "Backup failed",
    meaning: "A scheduled backup did not complete; recovery options are reduced until it does.",
    requesterRelevant: false,
    adminOnly: true,
    digestEligible: false,
  },
  SHADOW_DISCREPANCY: {
    class: "SHADOW_DISCREPANCY",
    severity: "critical",
    label: "Shadow discrepancy",
    meaning: "Shadow observation disagreed with the donor system about what should have happened.",
    requesterRelevant: false,
    adminOnly: true,
    digestEligible: false,
  },
  ATTENTION_REQUIRED: {
    class: "ATTENTION_REQUIRED",
    severity: "warning",
    label: "Attention required",
    meaning: "An incident needs an operator decision.",
    requesterRelevant: false,
    adminOnly: true,
    digestEligible: true,
  },
  UPDATE_AVAILABLE: {
    class: "UPDATE_AVAILABLE",
    severity: "info",
    label: "Update available",
    meaning: "A newer Mediarr release is available on the configured channel.",
    requesterRelevant: false,
    adminOnly: true,
    digestEligible: true,
  },
  DIGITAL_RELEASE_REMINDER: {
    class: "DIGITAL_RELEASE_REMINDER",
    severity: "info",
    label: "Digital release date",
    meaning: "A monitored movie reaches its recorded regional digital release date.",
    requesterRelevant: false,
    adminOnly: false,
    digestEligible: true,
  },
};

export interface NormalizedEvent {
  class: NotificationEventClass;
  severity: NotificationSeverity;
  domain: string | null;
  resourceRef: string | null;
  representation: string | null;
  title: string;
  detail: string | null;
  /** the internal event that produced this — provenance, so a message can be traced back */
  sourceEvent: string;
  correlationId: string | null;
  occurredAt: string;
  /**
   * FE066 / SN088: the title an import belongs to (an episode's series), resolved by the caller.
   * Imports of one title inside a rule's grouping window bundle into one notification.
   */
  group?: NotificationGroup | undefined;
}

export interface NotificationGroup {
  /** resource ref of the title, e.g. `series:<id>` */
  ref: string;
  /** the title as the operator knows it */
  title: string;
  unit: "episode" | "track" | "item";
}

export interface RawEvent {
  type: string;
  resourceRef?: string | null;
  correlationId?: string | null;
  occurredAt: string;
  payload?: Record<string, unknown> | null;
}

/**
 * Map an internal event onto a user-meaningful class, or `null` to DROP it.
 *
 * Dropping is the default and the point: the job engine emits far more than a person wants to hear
 * about, and forwarding the remainder "just in case" is what makes people mute the channel.
 */
export function normalizeEvent(event: RawEvent): NormalizedEvent | null {
  const payload = event.payload ?? {};
  const str = (key: string): string | null => {
    const v = payload[key];
    return typeof v === "string" && v.length > 0 ? v : null;
  };

  const mapped = classify(event, payload);
  if (!mapped) return null;

  const descriptor = EVENT_CLASSES[mapped.class];
  // The optional adult domain (ADULT_DOMAIN_PLAN): an adult resource always classifies as the
  // `adult` domain and carries only the generic class label — no title, detail or format leaks.
  const adult = domainOf(event.resourceRef ?? null) === ADULT_DOMAIN;
  return {
    class: mapped.class,
    // an explicit override wins (an import failure caused by an unsafe payload is critical)
    severity: mapped.severity ?? descriptor.severity,
    domain: adult ? ADULT_DOMAIN : (mapped.domain ?? domainOf(event.resourceRef ?? null)),
    resourceRef: event.resourceRef ?? null,
    representation: adult ? null : (str("format") ?? str("representation") ?? null),
    title: adult ? descriptor.label : (mapped.title ?? descriptor.label),
    detail: adult ? null : (mapped.detail ?? null),
    sourceEvent: event.type,
    correlationId: event.correlationId ?? null,
    occurredAt: event.occurredAt,
  };
}

interface Classification {
  class: NotificationEventClass;
  severity?: NotificationSeverity;
  domain?: string | null;
  title?: string;
  detail?: string | null;
}

/** Direct (non-grab) import outcomes, by event type. */
const DIRECT_IMPORT_EVENTS: Readonly<
  Record<string, { class: "IMPORT_COMPLETED" | "IMPORT_FAILED"; domain: string; title: string }>
> = {
  "soulseek.fulfilled": { class: "IMPORT_COMPLETED", domain: "music", title: "Album imported from Soulseek" },
  "soulseek.partial": { class: "IMPORT_COMPLETED", domain: "music", title: "Album partly imported from Soulseek" },
  "soulseek.failed": { class: "IMPORT_FAILED", domain: "music", title: "Soulseek album import failed" },
  "podcast.episode.imported": { class: "IMPORT_COMPLETED", domain: "podcast", title: "Podcast episode imported" },
  "podcast.episode.failed": { class: "IMPORT_FAILED", domain: "podcast", title: "Podcast episode import failed" },
  "periodical.issue.imported": { class: "IMPORT_COMPLETED", domain: "periodical", title: "Periodical issue imported" },
  "periodical.issue.failed": { class: "IMPORT_FAILED", domain: "periodical", title: "Periodical issue import failed" },
  "creator.media.imported": { class: "IMPORT_COMPLETED", domain: "creator", title: "Creator video imported" },
};

function classify(event: RawEvent, payload: Record<string, unknown>): Classification | null {
  const type = event.type;
  const reason = typeof payload.reason === "string" ? payload.reason : null;
  const status = typeof payload.status === "string" ? payload.status : null;

  // --- safety first: these must never be mistaken for an ordinary import failure ---
  if (/unsafe_payload|denied payload|suspicious/i.test(reason ?? "")) {
    return { class: "SUSPICIOUS_PAYLOAD", detail: reason };
  }
  if (type.startsWith("quarantine.")) return { class: "QUARANTINED", detail: reason };
  if (type === "unpack.failed" || /unpack_/i.test(reason ?? "")) {
    return /needs_review|reconciliation/i.test(reason ?? "")
      ? { class: "DOWNLOAD_RECONCILIATION_REQUIRED", detail: reason }
      : { class: "UNPACK_FAILED", detail: reason };
  }

  if (type === "grab.created" || type === "acquire.dispatched") {
    return { class: "ACQUISITION_STARTED", detail: null };
  }
  if (type === "download.completed") return { class: "ACQUISITION_COMPLETED" };
  if (type === "download.stalled" || /stalled/i.test(reason ?? "")) {
    return { class: "DOWNLOAD_STALLED", detail: reason };
  }
  if (type === "download.failed" && /unprovable|reconciliation|needs_review/i.test(reason ?? "")) {
    return { class: "DOWNLOAD_RECONCILIATION_REQUIRED", detail: reason };
  }
  if (type === "grab.failed" || type === "acquire.failed" || type === "download.failed") {
    return { class: "ACQUISITION_FAILED", detail: reason };
  }
  if (type === "import.completed") return { class: "IMPORT_COMPLETED" };
  if (type === "import.failed" || (type === "import.finished" && status === "failed")) {
    return { class: "IMPORT_FAILED", detail: reason };
  }
  if (type === "import.reconciliation_required" || status === "needs_review") {
    return { class: "DOWNLOAD_RECONCILIATION_REQUIRED", detail: reason };
  }
  // Imports that do not run through a grab (audit 2026-12-24): Soulseek albums, podcast episodes,
  // periodical issues and creator media announce their own outcome. They notify like any import,
  // with a title that says what arrived. A periodical issue held by the operator's own exclusion
  // (`periodical.issue.blocked`) stays an internal transition.
  const directImport = DIRECT_IMPORT_EVENTS[type];
  if (directImport) {
    return {
      class: directImport.class,
      domain: directImport.domain,
      title: directImport.title,
      detail: directImport.class === "IMPORT_FAILED" || type === "soulseek.partial" ? reason : null,
    };
  }

  if (type.startsWith("provider.unhealthy")) return { class: "PROVIDER_UNHEALTHY", detail: reason };
  if (type.startsWith("credential.invalid")) return { class: "CREDENTIAL_INVALID", detail: reason };
  if (type.startsWith("storage.warning")) return { class: "STORAGE_WARNING", detail: reason };
  if (type.startsWith("backup.failed")) return { class: "BACKUP_FAILED", detail: reason };
  if (type.startsWith("shadow.discrepancy")) return { class: "SHADOW_DISCREPANCY", detail: reason };
  if (type === "attention.raised") {
    const severity = typeof payload.severity === "string" ? payload.severity : null;
    return {
      class: "ATTENTION_REQUIRED",
      ...(severity === "critical" ? { severity: "critical" as const } : {}),
      ...(typeof payload.title === "string" ? { title: payload.title } : {}),
      detail: typeof payload.detail === "string" ? payload.detail : null,
    };
  }
  if (type === "update.available") return { class: "UPDATE_AVAILABLE", detail: reason };
  if (type === "movie.digital-release.reminder") return {
    class: "DIGITAL_RELEASE_REMINDER",
    ...(typeof payload.title === "string" ? { title: payload.title } : {}),
    detail: typeof payload.detail === "string" ? payload.detail : null,
  };

  // Everything else is an internal transition. Dropping it is the correct outcome.
  return null;
}

/** The optional adult domain; every adult resource ref starts with `adult-`. */
export const ADULT_DOMAIN = "adult";

function domainOf(resourceRef: string | null): string | null {
  if (!resourceRef) return null;
  const kind = resourceRef.split(":")[0] ?? "";
  if (kind.startsWith("adult-")) return ADULT_DOMAIN;
  if (kind.startsWith("book-")) return "book";
  if (kind.startsWith("comic-")) return "comic";
  if (kind === "episode" || kind === "season" || kind === "series") return "series";
  if (kind === "movie") return "movie";
  return kind || null;
}
