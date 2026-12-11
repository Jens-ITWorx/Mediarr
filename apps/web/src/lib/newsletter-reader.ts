import { z } from "zod";
export function safeNewsletterLink(value: string): boolean {
  if (value.length > 4096 || /[\u0000-\u0020\u007f]/.test(value)) return false;
  try { const url = new URL(value); return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !!url.hostname; } catch { return false; }
}
const run = z.object({ text: z.string().max(131072), href: z.string().refine(safeNewsletterLink).nullable() });
const block = z.union([z.object({ kind: z.enum(["paragraph", "heading", "quote", "list-item"]), runs: z.array(run).min(1).max(2000) }), z.object({ kind: z.literal("image"), src: z.string().regex(/^\/api\/v1\/artwork\/search\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i), alt: z.string().max(512) })]);
const schema = z.object({ publicationId: z.uuid(), issueId: z.uuid(), title: z.string().max(4096), publishedAt: z.string().max(64).refine(value => Number.isFinite(Date.parse(value))).nullable(), status: z.enum(["ready", "incomplete", "unavailable"]), source: z.enum(["rss-content", "rss-description", "atom-content", "atom-summary"]).nullable(), reasonCode: z.string().min(1).max(200).nullable(), blocks: z.array(block).max(500), truncated: z.boolean(), imagesOmitted: z.number().int().min(0).max(24), limits: z.object({ feedBytes: z.literal(2097152), inputBytes: z.literal(262144), textBytes: z.literal(131072), blocks: z.literal(500), runs: z.literal(2000), images: z.literal(24), urlBytes: z.literal(131072), outputBytes: z.literal(524288) }) });
export type NewsletterReading = z.infer<typeof schema>;
export type NewsletterBlock = NewsletterReading["blocks"][number];
export function readNewsletterIssue(input: unknown, publicationId: string, issueId: string): NewsletterReading | null {
  const encoder = new TextEncoder();
  try { if (encoder.encode(JSON.stringify(input)).byteLength > 1024 * 1024) return null; } catch { return null; }
  const parsed = schema.safeParse(input); if (!parsed.success) return null; const value = parsed.data;
  if (value.publicationId !== publicationId || value.issueId !== issueId) return null;
  if (value.status === "unavailable") { if (value.reasonCode === null || value.blocks.length !== 0) return null; }
  else if (value.source === null || value.reasonCode !== null || value.blocks.length === 0 || value.truncated !== (value.status === "incomplete")) return null;
  let textBytes = 0, hrefBytes = 0, runs = 0, images = 0;
  for (const item of value.blocks) { if (item.kind === "image") images++; else { runs += item.runs.length; textBytes += item.runs.reduce((sum, item) => sum + encoder.encode(item.text).byteLength, 0); hrefBytes += item.runs.reduce((sum, item) => sum + (item.href ? encoder.encode(item.href).byteLength : 0), 0); } }
  return textBytes <= 131072 && hrefBytes <= 131072 && runs <= 2000 && images + value.imagesOmitted <= 24 && encoder.encode(JSON.stringify(value.blocks)).byteLength <= 524288 ? value : null;
}
