/**
 * MA080: speak a search into the palette where the browser offers speech recognition.
 * Nothing is shown when the API is absent; the transcript only fills the field, it never runs anything.
 */
interface RecognitionResultEvent {
  results: ArrayLike<ArrayLike<{ transcript: string }>>;
}
export interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: RecognitionResultEvent) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  abort(): void;
}
type RecognitionCtor = new () => SpeechRecognitionLike;

export function speechRecognitionCtor(scope: unknown): RecognitionCtor | null {
  if (!scope || typeof scope !== "object") return null;
  const candidate = (scope as Record<string, unknown>).SpeechRecognition ?? (scope as Record<string, unknown>).webkitSpeechRecognition;
  return typeof candidate === "function" ? (candidate as RecognitionCtor) : null;
}

/** The first transcript, trimmed and bounded to the field's length; empty speech gives null. */
export function transcriptOf(event: RecognitionResultEvent, maxLength = 200): string | null {
  const text = event.results[0]?.[0]?.transcript;
  if (typeof text !== "string") return null;
  const value = text.trim().replace(/\s+/g, " ").replace(/[.!?]$/, "").slice(0, maxLength);
  return value || null;
}
