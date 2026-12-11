import { Parser } from "htmlparser2";
import { assertSafeUrl } from "@mediarr/networking";

export type NewsletterRun = { text: string; href: string | null };
export type NewsletterBlock =
  | { kind: "paragraph" | "heading" | "quote" | "list-item"; runs: NewsletterRun[] }
  | { kind: "image"; src: string; alt: string };
export const NEWSLETTER_READER_LIMITS = {
  inputBytes: 262144,
  textBytes: 131072,
  blocks: 500,
  runs: 2000,
  images: 24,
  urlBytes: 131072,
  outputBytes: 524288,
} as const;
const hiddenTags = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "svg",
  "math",
  "template",
  "noscript",
  "form",
  "button",
  "select",
  "textarea",
  "video",
  "audio",
  "canvas",
]);
const blockTags = new Set([
  "p",
  "div",
  "section",
  "article",
  "header",
  "footer",
  "main",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "li",
  "pre",
  "tr",
  "table",
  "ul",
  "ol",
]);
function publicLink(raw: string | undefined, baseUrl: string): string | null {
  if (!raw?.trim() || raw.length > 4096 || /[\u0000-\u0020\u007f]/.test(raw)) return null;
  try {
    const base = new URL(baseUrl);
    base.search = "";
    base.hash = "";
    base.username = "";
    base.password = "";
    const url = new URL(raw, base);
    assertSafeUrl(url, { allowPrivateHosts: [] });
    if (
      !/[.]/.test(url.hostname) ||
      /(?:^|\.)(?:localhost|local|internal)$/.test(url.hostname) ||
      url.username ||
      url.password ||
      url.href.length > 4096
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}
/** A structural read model, never HTML. Consumers render strings and links as ordinary nodes. */
export function newsletterReaderBlocks(
  content: { format: "html" | "text"; body: string },
  baseUrl: string
) {
  const blocks: NewsletterBlock[] = [];
  let truncated = false,
    textBytes = 0,
    images = 0,
    urlBytes = 0,
    runCount = 0;
  let kind: "paragraph" | "heading" | "quote" | "list-item" = "paragraph",
    runs: NewsletterRun[] = [];
  const flush = () => {
    if (runs.some((run) => run.text.trim())) {
      if (blocks.length >= NEWSLETTER_READER_LIMITS.blocks) truncated = true;
      else blocks.push({ kind, runs });
    }
    runs = [];
    kind = "paragraph";
  };
  const append = (raw: string, href: string | null = null) => {
    if (truncated) return;
    const safe = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
    let text = "";
    for (const char of safe) {
      const bytes = Buffer.byteLength(char);
      if (textBytes + bytes > NEWSLETTER_READER_LIMITS.textBytes) {
        truncated = true;
        break;
      }
      textBytes += bytes;
      text += char;
    }
    if (!text) return;
    const previous = runs[runs.length - 1];
    if (previous && previous.href === href) previous.text += text;
    else {
      if (runCount >= NEWSLETTER_READER_LIMITS.runs) {
        truncated = true;
        return;
      }
      if (href) {
        const bytes = Buffer.byteLength(href);
        if (urlBytes + bytes > NEWSLETTER_READER_LIMITS.urlBytes) {
          truncated = true;
          return;
        }
        urlBytes += bytes;
      }
      runCount++;
      runs.push({ text, href });
    }
  };
  const finish = () => {
    if (Buffer.byteLength(JSON.stringify(blocks)) > NEWSLETTER_READER_LIMITS.outputBytes) {
      truncated = true;
      let low = 0,
        high = blocks.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (
          Buffer.byteLength(JSON.stringify(blocks.slice(0, mid))) <=
          NEWSLETTER_READER_LIMITS.outputBytes
        )
          low = mid;
        else high = mid - 1;
      }
      blocks.length = low;
    }
    return { blocks, truncated, images: blocks.filter((block) => block.kind === "image").length };
  };
  if (Buffer.byteLength(content.body) > NEWSLETTER_READER_LIMITS.inputBytes)
    return { blocks, truncated: true, images: 0 };
  if (content.format === "text") {
    for (const paragraph of content.body.split(/\r?\n\s*\r?\n/)) {
      append(paragraph);
      flush();
      if (truncated) break;
    }
    return finish();
  }
  const links: (string | null)[] = [];
  let hidden = 0;
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (hiddenTags.has(name)) hidden++;
        if (hidden || truncated) return;
        if (blockTags.has(name)) {
          flush();
          kind = /^h[1-6]$/.test(name)
            ? "heading"
            : name === "li"
              ? "list-item"
              : name === "blockquote"
                ? "quote"
                : "paragraph";
        }
        if (name === "br") append("\n", links[links.length - 1] ?? null);
        if (name === "a") links.push(publicLink(attributes.href, baseUrl));
        if (name === "img") {
          const src = publicLink(attributes.src, baseUrl);
          if (!src) return;
          const bytes = Buffer.byteLength(src);
          if (urlBytes + bytes > NEWSLETTER_READER_LIMITS.urlBytes) {
            truncated = true;
            return;
          }
          if (images >= NEWSLETTER_READER_LIMITS.images) {
            truncated = true;
            return;
          }
          flush();
          if (blocks.length >= NEWSLETTER_READER_LIMITS.blocks) {
            truncated = true;
            return;
          }
          blocks.push({
            kind: "image",
            src,
            alt: (attributes.alt ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 512),
          });
          urlBytes += bytes;
          images++;
        }
      },
      ontext(text) {
        if (!hidden) append(text, links[links.length - 1] ?? null);
      },
      onclosetag(name) {
        if (hiddenTags.has(name)) {
          hidden = Math.max(0, hidden - 1);
          return;
        }
        if (hidden) return;
        if (name === "a") links.pop();
        if (blockTags.has(name)) flush();
      },
    },
    { decodeEntities: true, xmlMode: false, lowerCaseTags: true, lowerCaseAttributeNames: true }
  );
  parser.end(content.body);
  flush();
  return finish();
}
