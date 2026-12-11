import { t } from "../i18n/messages.js";

/**
 * OP123: while the tab is in the background, a finished import or a new problem shows in its title
 * ("✓ Dune imported", "! 2 problems"); the original title returns as soon as the tab is visible.
 */
export interface TitleDocument {
  title: string;
  hidden: boolean;
}

type Signal = { kind: "imported"; title: string | null } | { kind: "problem" } | null;

const PROBLEM = /(^attention\.raised$|\.failed$)/;

export function classifyLiveEvent(raw: unknown): Signal {
  let data: unknown = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== "object") return null;
  const event = data as { type?: unknown; payload?: unknown };
  if (typeof event.type !== "string") return null;
  if (event.type === "import.completed") {
    const payload = event.payload && typeof event.payload === "object" ? (event.payload as Record<string, unknown>) : {};
    const title = [payload.title, payload.releaseTitle, payload.entityTitle].find(
      (value): value is string => typeof value === "string" && value.trim().length > 0
    );
    return { kind: "imported", title: title ? title.trim().slice(0, 60) : null };
  }
  if (PROBLEM.test(event.type)) return { kind: "problem" };
  return null;
}

export class TabTitleNotifier {
  #original: string | null = null;
  #problems = 0;
  constructor(private readonly doc: TitleDocument) {}

  note(raw: unknown): void {
    if (!this.doc.hidden) return;
    const signal = classifyLiveEvent(raw);
    if (!signal) return;
    if (this.#original === null) this.#original = this.doc.title;
    if (signal.kind === "problem") {
      this.#problems += 1;
      this.doc.title = t(this.#problems === 1 ? "tabTitle.problem" : "tabTitle.problems", { count: this.#problems });
    } else if (this.#problems === 0) {
      this.doc.title = signal.title ? t("tabTitle.imported", { title: signal.title }) : t("tabTitle.importedGeneric");
    }
  }

  /** The tab is visible again: the page's own title comes back. */
  restore(): void {
    if (this.#original !== null) this.doc.title = this.#original;
    this.#original = null;
    this.#problems = 0;
  }
}

let shared: TabTitleNotifier | null = null;

/** The one notifier of this tab, restored whenever the tab becomes visible. */
export function tabTitleNotifier(): TabTitleNotifier | null {
  if (typeof document === "undefined") return null;
  if (!shared) {
    const notifier = new TabTitleNotifier(document);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) notifier.restore();
    });
    shared = notifier;
  }
  return shared;
}
