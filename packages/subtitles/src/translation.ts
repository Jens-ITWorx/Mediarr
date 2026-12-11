import type { HttpRequester } from "@mediarr/networking";

/** Formats whose cue structure Mediarr can preserve while only translating spoken text. */
export const TRANSLATABLE_SUBTITLE_FORMATS = ["srt", "vtt"] as const;
export type TranslatableSubtitleFormat = (typeof TRANSLATABLE_SUBTITLE_FORMATS)[number];

/** Bounded provider request shape so a long subtitle does not become one uninterruptible request. */
export const MAX_TRANSLATION_SEGMENTS_PER_REQUEST = 40;
export const MAX_TRANSLATION_REQUEST_BYTES = 24 * 1024;

export interface TranslationLanguage {
  code: string;
  name: string;
}

export interface TranslationProbe {
  languages: TranslationLanguage[];
  sourceLanguage: string;
  targetLanguage: string;
}

/**
 * The narrow contract a production translation service needs. It deliberately accepts only dialogue
 * lines: timing, sequence numbers and cue settings never leave Mediarr for a third party to rewrite.
 */
export interface SubtitleTranslationProvider {
  readonly key: string;
  languages(signal?: AbortSignal): Promise<TranslationLanguage[]>;
  translateSegments(
    segments: string[],
    sourceLanguage: string,
    targetLanguage: string,
    signal?: AbortSignal
  ): Promise<string[]>;
  probe(signal?: AbortSignal): Promise<TranslationProbe>;
}

export interface LibreTranslateSettings {
  baseUrl: string;
  apiKey?: string;
}

interface LibreTranslateLanguageResponse {
  code?: unknown;
  name?: unknown;
}

interface LibreTranslateTranslationResponse {
  translatedText?: unknown;
}

function normalizedBaseUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Translation provider URL is invalid");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("Translation provider URL must use HTTP or HTTPS");
  if (url.username || url.password)
    throw new Error("Translation provider URL must not contain credentials");
  if (url.search || url.hash)
    throw new Error("Translation provider URL must not contain a query string or fragment");
  return url;
}

function endpoint(baseUrl: string, suffix: string): string {
  const url = normalizedBaseUrl(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${suffix}`;
  return url.toString();
}

function providerLanguage(value: string): string {
  const normalized = value.trim().toLowerCase();
  const primary = normalized.split(/[-_]/, 1)[0];
  if (!primary || !/^[a-z]{2,8}$/.test(primary)) throw new Error("Translation language is invalid");
  return primary;
}

function requireResponseObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Translation provider returned an invalid response");
  return value as Record<string, unknown>;
}

/**
 * LibreTranslate production adapter. Its documented JSON API accepts an array of text values, which
 * lets us retain each cue line at its exact position rather than handing an entire SRT/VTT document
 * to a machine translator. The shared safe HTTP client enforces SSRF, size and timeout policy.
 */
export class LibreTranslateAdapter implements SubtitleTranslationProvider {
  readonly key = "libretranslate";

  constructor(
    private readonly http: HttpRequester,
    private readonly settings: LibreTranslateSettings
  ) {}

  async languages(signal?: AbortSignal): Promise<TranslationLanguage[]> {
    const response = await this.http.request(endpoint(this.settings.baseUrl, "languages"), {
      method: "GET",
      timeoutMs: 15_000,
      maxResponseBytes: 256 * 1024,
      ...(signal ? { signal } : {}),
    });
    let parsed: unknown;
    try {
      parsed = response.json();
    } catch {
      throw new Error("Translation provider returned invalid language JSON");
    }
    if (!Array.isArray(parsed)) throw new Error("Translation provider returned no language list");
    const languages = parsed
      .map((entry) => {
        const row = entry as LibreTranslateLanguageResponse;
        if (typeof row?.code !== "string" || typeof row?.name !== "string") return null;
        const code = row.code.trim().toLowerCase();
        const name = row.name.trim();
        if (!/^[a-z]{2,8}(?:-[a-z0-9]{2,8})?$/i.test(code) || !name || name.length > 160)
          return null;
        return { code, name } satisfies TranslationLanguage;
      })
      .filter((entry): entry is TranslationLanguage => entry !== null);
    if (languages.length === 0)
      throw new Error("Translation provider returned no usable languages");
    return languages.slice(0, 250);
  }

  async translateSegments(
    segments: string[],
    sourceLanguage: string,
    targetLanguage: string,
    signal?: AbortSignal
  ): Promise<string[]> {
    if (segments.length === 0) return [];
    if (segments.length > MAX_TRANSLATION_SEGMENTS_PER_REQUEST)
      throw new Error("Translation request has too many subtitle segments");
    const source = providerLanguage(sourceLanguage);
    const target = providerLanguage(targetLanguage);
    if (source === target)
      throw new Error("Translation target language must differ from the source");
    const chars = segments.reduce(
      (total, segment) => total + Buffer.byteLength(segment, "utf8"),
      0
    );
    if (chars > MAX_TRANSLATION_REQUEST_BYTES)
      throw new Error("Translation request exceeds the provider safety limit");
    if (segments.some((segment) => !segment.trim()))
      throw new Error("Translation request includes an empty subtitle segment");

    const body: Record<string, unknown> = {
      q: segments,
      source,
      target,
      // Cue text can include SRT/WebVTT inline markup. LibreTranslate's HTML mode preserves it
      // instead of treating tag names as natural language.
      format: "html",
    };
    if (this.settings.apiKey?.trim()) body.api_key = this.settings.apiKey.trim();
    const response = await this.http.request(endpoint(this.settings.baseUrl, "translate"), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      // api_key is deliberately part of the provider protocol's JSON body. Never follow a redirect
      // for this request: SafeHttpClient's generic credential firewall protects headers, but a second
      // POST would otherwise carry this body to an origin the operator did not configure.
      redirect: "manual",
      timeoutMs: 45_000,
      maxResponseBytes: 2 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    });
    if (response.statusCode >= 300 && response.statusCode < 400)
      throw new Error("Translation provider redirect was rejected");
    let parsed: Record<string, unknown>;
    try {
      parsed = requireResponseObject(response.json());
    } catch (error) {
      if (
        error instanceof Error &&
        error.message !== "Translation provider returned an invalid response"
      )
        throw new Error("Translation provider returned invalid JSON");
      throw error;
    }
    const translated = (parsed as LibreTranslateTranslationResponse).translatedText;
    const values =
      typeof translated === "string"
        ? segments.length === 1
          ? [translated]
          : null
        : Array.isArray(translated) && translated.every((entry) => typeof entry === "string")
          ? (translated as string[])
          : null;
    if (!values || values.length !== segments.length || values.some((value) => !value.trim()))
      throw new Error("Translation provider returned an incomplete subtitle translation");
    return values;
  }

  async probe(signal?: AbortSignal): Promise<TranslationProbe> {
    const languages = await this.languages(signal);
    const source = languages.find((language) => language.code === "en") ?? languages[0]!;
    const target = languages.find((language) => language.code !== source.code);
    if (!target) throw new Error("Translation provider needs at least two supported languages");
    const translated = await this.translateSegments(
      ["Mediarr translation connection check."],
      source.code,
      target.code,
      signal
    );
    if (!translated[0]?.trim()) throw new Error("Translation provider probe returned no text");
    return { languages, sourceLanguage: source.code, targetLanguage: target.code };
  }
}

function translatableFormat(value: string | null | undefined): TranslatableSubtitleFormat {
  const format = (value ?? "").trim().replace(/^\./, "").toLowerCase();
  if (format === "srt" || format === "vtt") return format;
  throw new Error("Translation currently supports external SRT and WebVTT subtitles only");
}

function isCueTimingLine(value: string): boolean {
  const timestamp = "(?:\\d+:)?\\d{2}:\\d{2}[,.]\\d{3}";
  return new RegExp(`^\\s*${timestamp}\\s+-->\\s+${timestamp}(?:\\s+.*)?\\s*$`).test(value);
}

function isMetadataBlock(value: string): boolean {
  return /^(?:NOTE(?:\s|$)|STYLE(?:\s|$)|REGION(?:\s|$))/i.test(value.trim());
}

interface DialogueSegment {
  partIndex: number;
  text: string;
  leading: string;
  trailing: string;
}

/** Returns only dialogue-line slots; all subtitle structure remains exactly in its original part. */
function dialogueSegments(parts: string[]): DialogueSegment[] {
  const result: DialogueSegment[] = [];
  let state: "outside" | "cue" | "metadata" = "outside";
  for (let partIndex = 0; partIndex < parts.length; partIndex += 2) {
    const line = parts[partIndex] ?? "";
    if (!line.trim()) {
      state = "outside";
      continue;
    }
    if (state === "outside") {
      if (isMetadataBlock(line)) state = "metadata";
      else if (isCueTimingLine(line)) state = "cue";
      continue;
    }
    if (state !== "cue") continue;
    const match = /^(\s*)(.*?)(\s*)$/.exec(line);
    const text = match?.[2] ?? "";
    if (!text) continue;
    result.push({ partIndex, text, leading: match?.[1] ?? "", trailing: match?.[3] ?? "" });
  }
  return result;
}

async function translateBatch(
  provider: SubtitleTranslationProvider,
  batch: DialogueSegment[],
  sourceLanguage: string,
  targetLanguage: string,
  signal?: AbortSignal
): Promise<void> {
  const translated = await provider.translateSegments(
    batch.map((segment) => segment.text),
    sourceLanguage,
    targetLanguage,
    signal
  );
  if (translated.length !== batch.length)
    throw new Error("Translation provider returned the wrong number of subtitle segments");
  for (let index = 0; index < batch.length; index++) {
    const value = translated[index];
    if (typeof value !== "string" || !value.trim())
      throw new Error("Translation provider returned an empty subtitle segment");
    // A provider must not be able to introduce structural cue lines. Each original dialogue line
    // remains exactly one line, preserving cue timing and sequence layout.
    batch[index]!.text = value
      .replace(
        /&(amp|lt|gt|quot|apos|#39|#x27);/gi,
        (entity) =>
          ({
            "&amp;": "&",
            "&lt;": "<",
            "&gt;": ">",
            "&quot;": '"',
            "&apos;": "'",
            "&#39;": "'",
            "&#x27;": "'",
          })[entity.toLowerCase()]!
      )
      .replace(/[\r\n]+/g, " ");
  }
}

/**
 * Translates only cue text from a supported subtitle document. The output preserves original newline
 * form, timing rows, cue identifiers and VTT metadata verbatim. It fails before any external call
 * when the file contains no parseable cue text or a single dialogue line exceeds the request bound.
 */
export async function translateSubtitleDocument(
  input: string,
  sourceLanguage: string,
  targetLanguage: string,
  formatHint: string | null | undefined,
  provider: SubtitleTranslationProvider,
  signal?: AbortSignal
): Promise<string> {
  translatableFormat(formatHint);
  const parts = input.split(/(\r\n|\n|\r)/);
  const segments = dialogueSegments(parts);
  if (segments.length === 0) throw new Error("No translatable subtitle cue text was found");

  let batch: DialogueSegment[] = [];
  let batchBytes = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    await translateBatch(provider, batch, sourceLanguage, targetLanguage, signal);
    batch = [];
    batchBytes = 0;
  };

  for (const segment of segments) {
    const bytes = Buffer.byteLength(segment.text, "utf8");
    if (bytes > MAX_TRANSLATION_REQUEST_BYTES)
      throw new Error("A subtitle cue exceeds the provider request safety limit");
    if (
      batch.length >= MAX_TRANSLATION_SEGMENTS_PER_REQUEST ||
      (batch.length > 0 && batchBytes + bytes > MAX_TRANSLATION_REQUEST_BYTES)
    )
      await flush();
    batch.push(segment);
    batchBytes += bytes;
  }
  await flush();

  for (const segment of segments)
    parts[segment.partIndex] = `${segment.leading}${segment.text}${segment.trailing}`;
  return parts.join("");
}
