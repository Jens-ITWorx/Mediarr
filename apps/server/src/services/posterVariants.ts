import { createHash } from "node:crypto";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { imageSize } from "./imageSize.js";

type Art = { body: Buffer; contentType: string };
type Codec = "avif" | "webp";
function accepted(accept: string, mime: string, exactOnly = false): number {
  let specificity = -1, quality = 0;
  for (const part of accept.split(",").slice(0, 32)) {
    const [name, ...parameters] = part.trim().toLowerCase().split(";");
    const rank = name === mime ? 2 : !exactOnly && name === "image/*" ? 1 : !exactOnly && name === "*/*" ? 0 : -1;
    if (rank < 0) continue;
    const raw = parameters.find((value) => value.trim().startsWith("q="))?.trim().slice(2) ?? "1";
    const q = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(raw) ? Number(raw) : 0;
    if (rank > specificity) { specificity = rank; quality = q; }
    else if (rank === specificity) quality = Math.max(quality, q);
  }
  return quality;
}
/** Only explicitly advertised codec support enables conversion; wildcard-only old browsers retain originals. */
export function posterCodecs(accept: string | undefined, sourceType: string): Codec[] {
  if (!accept || accept.length > 4096) return [];
  const source = accepted(accept, sourceType);
  return (["avif", "webp"] as const).filter((codec) => accepted(accept, `image/${codec}`, true) > 0 &&
    accepted(accept, `image/${codec}`, true) >= source)
    .sort((a, b) => accepted(accept, `image/${b}`, true) - accepted(accept, `image/${a}`, true));
}

/** Per-app, byte-keyed bounded derivative cache. Failed/large/animated/unsupported encodes preserve original bytes. */
export class PosterVariants {
  readonly #cache = new Map<string, Art>();
  readonly #pending = new Map<string, Promise<Art>>();
  #bytes = 0;
  #active = 0;
  readonly #waiters: (() => void)[] = [];
  async display(art: Art, accept: string | undefined): Promise<Art> {
    const codecs = posterCodecs(accept, art.contentType);
    if (!codecs.length || !["image/jpeg", "image/png"].includes(art.contentType) || art.body.byteLength > 4 * 1024 ** 2) return art;
    const dimensions = imageSize(art.body);
    const signature = art.contentType === "image/jpeg" ? art.body[0] === 0xff && art.body[1] === 0xd8 :
      art.body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    if (!signature) return art;
    // Keep source orientation metadata intact until a separately verified orientation path exists.
    if (art.body.includes(Buffer.from("Exif\0\0")) || art.contentType === "image/png" && art.body.includes(Buffer.from("eXIf"))) return art;
    if (!dimensions || dimensions.width * dimensions.height > 4_000_000 || art.contentType === "image/png" && art.body.includes(Buffer.from("acTL"))) return art;
    const key = `${createHash("sha256").update(art.body).digest("hex")}:${codecs.join(",")}`;
    const cached = this.#cache.get(key);
    if (cached) { this.#cache.delete(key); this.#cache.set(key, cached); return cached; }
    const pending = this.#pending.get(key); if (pending) return pending;
    if (this.#pending.size >= 18) return art;
    const task = (async () => {
      if (this.#active >= 2) await new Promise<void>((resolve) => this.#waiters.push(resolve));
      else this.#active++;
      try {
        const image = await loadImage(art.body);
        if (!image.width || !image.height || image.width * image.height > 4_000_000) return art;
        const canvas = createCanvas(image.width, image.height);
        canvas.getContext("2d").drawImage(image, 0, 0);
        for (const codec of codecs) {
          try {
            const body = codec === "avif" ? await canvas.encode("avif", { quality: 70, speed: 9, threads: 1 }) : await canvas.encode("webp", 82);
            if (body.byteLength > 0 && body.byteLength < art.body.byteLength) {
              const result = { body, contentType: `image/${codec}` };
              this.#cache.set(key, result); this.#bytes += body.byteLength;
              while (this.#cache.size > 128 || this.#bytes > 32 * 1024 ** 2) {
                const first = this.#cache.keys().next().value;
                if (first === undefined) break;
                this.#bytes -= this.#cache.get(first)!.body.byteLength; this.#cache.delete(first);
              }
              return result;
            }
          } catch { /* Try the next explicitly advertised codec, then preserve the source. */ }
        }
        return art;
      } catch { return art; }
      finally { const next = this.#waiters.shift(); if (next) next(); else this.#active--; }
    })();
    this.#pending.set(key, task);
    try { return await task; } finally { this.#pending.delete(key); }
  }
}
