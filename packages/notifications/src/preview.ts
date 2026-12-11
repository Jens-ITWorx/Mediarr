import { EVENT_CLASSES, normalizeEvent, type NotificationEventClass, type RawEvent } from "./taxonomy.js";
import { resourceLink } from "./router.js";

/**
 * ST083: sample events, run through the REAL taxonomy, so a preview shows the same title and text a
 * routed incident would carry (title = class title, body = detail or the class meaning, exactly as
 * `NotificationRouter.messageFor`). The resource is a fixed example movie; nothing is looked up.
 */
const SAMPLE_REF = "movie:00000000-0000-4000-8000-000000000001";

const SAMPLES: readonly RawEvent[] = [
  { type: "grab.created", resourceRef: SAMPLE_REF, occurredAt: "" },
  { type: "download.completed", resourceRef: SAMPLE_REF, occurredAt: "" },
  { type: "import.completed", resourceRef: SAMPLE_REF, occurredAt: "" },
  { type: "grab.failed", resourceRef: SAMPLE_REF, occurredAt: "", payload: { reason: "download client rejected the release" } },
  { type: "import.failed", resourceRef: SAMPLE_REF, occurredAt: "", payload: { reason: "no video file found in the download" } },
];

export interface PreviewEventMessage {
  eventClass: NotificationEventClass;
  label: string;
  message: {
    event: string;
    title: string;
    body: string;
    resourceRef: string | null;
    occurredAt: string;
    link: string | null;
  };
}

export function previewEventMessages(publicUrl: string | null | undefined, at: Date = new Date()): PreviewEventMessage[] {
  const occurredAt = at.toISOString();
  const out: PreviewEventMessage[] = [];
  for (const sample of SAMPLES) {
    const event = normalizeEvent({ ...sample, occurredAt });
    if (!event) continue;
    const descriptor = EVENT_CLASSES[event.class];
    out.push({
      eventClass: event.class,
      label: descriptor.label,
      message: {
        event: event.sourceEvent,
        title: event.title,
        body: event.detail ?? descriptor.meaning,
        resourceRef: event.resourceRef,
        occurredAt,
        link: resourceLink(publicUrl, event.resourceRef),
      },
    });
  }
  return out;
}
