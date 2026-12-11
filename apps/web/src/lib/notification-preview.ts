/** ST083: the per-event message preview a notification target returns, validated before drawing. */
export interface NotificationPreviewShape {
  format: "embed" | "text" | "push" | "email" | "json";
  title: string | null;
  text: string;
  link: string | null;
}

export interface NotificationEventPreview {
  eventClass: string;
  label: string;
  preview: NotificationPreviewShape | null;
}

export interface NotificationPreviewResponse {
  kind: string;
  publicUrlConfigured: boolean;
  previews: NotificationEventPreview[];
}

const FORMATS = ["embed", "text", "push", "email", "json"] as const;
const nullableString = (value: unknown): value is string | null => value === null || typeof value === "string";

export function parseNotificationPreview(value: unknown): NotificationPreviewResponse | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.kind !== "string" || typeof raw.publicUrlConfigured !== "boolean" || !Array.isArray(raw.previews)) return null;
  const previews: NotificationEventPreview[] = [];
  for (const item of raw.previews) {
    const row = item as Record<string, unknown> | null;
    if (!row || typeof row.eventClass !== "string" || typeof row.label !== "string") return null;
    const shape = row.preview as Record<string, unknown> | null;
    if (shape === null) {
      previews.push({ eventClass: row.eventClass, label: row.label, preview: null });
      continue;
    }
    if (
      !shape ||
      !FORMATS.includes(shape.format as (typeof FORMATS)[number]) ||
      !nullableString(shape.title) ||
      typeof shape.text !== "string" ||
      !nullableString(shape.link)
    )
      return null;
    previews.push({
      eventClass: row.eventClass,
      label: row.label,
      preview: {
        format: shape.format as NotificationPreviewShape["format"],
        title: shape.title,
        text: shape.text,
        link: shape.link,
      },
    });
  }
  return { kind: raw.kind, publicUrlConfigured: raw.publicUrlConfigured, previews };
}
