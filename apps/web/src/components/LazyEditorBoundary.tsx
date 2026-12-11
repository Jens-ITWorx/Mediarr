import { Component, createElement, lazy, Suspense, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { t, type MessageKey } from "../i18n/messages.js";
import { Button } from "./ui/index.js";
export type EditorModuleSource = { moduleName: "NamingStudio"; exportName: "NamingStudio" } | { moduleName: "CustomFormatExpressionEditor"; exportName: "CustomFormatExpressionEditor" | "CustomFormatTrace" };
/** Only an actual browser loader error may provide a fixed, owned same-origin JS chunk path. */
export function failedEditorChunk(error: unknown, source: EditorModuleSource, origin: string): string | null {
  if (!error || typeof error !== "object" || !("message" in error) || typeof error.message !== "string" || error.message.length > 8192) return null;
  const match = /^(?:Failed to fetch dynamically imported module:|error loading dynamically imported module:)\s*(https?:\/\/\S+)\s*$/i.exec(error.message);
  if (!match) return null;
  try {
    const url = new URL(match[1]!);
    if (url.origin !== origin || url.username || url.password || url.hash || !new RegExp(`^/assets/${source.moduleName}-[A-Za-z0-9_-]{6,128}\\.js$`).test(url.pathname)) return null;
    if (url.search) {
      const entries = [...url.searchParams.entries()], value = entries[0]?.[1];
      if (entries.length !== 1 || entries[0]?.[0] !== "mediarr-editor-retry" || !value || !/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value))) return null;
    }
    url.search = ""; url.hash = "";
    return url.href;
  } catch { return null; }
}
export function editorRetryUrl(chunk: string, attempt: number): string {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error(t("lazyEditor.invalidRetry"));
  const url = new URL(chunk); url.search = ""; url.hash = ""; url.searchParams.set("mediarr-editor-retry", String(attempt)); return url.href;
}
export function editorModule<P extends object>(module: unknown, source: EditorModuleSource): { default: ComponentType<P> } {
  if (!module || typeof module !== "object" || !Object.prototype.hasOwnProperty.call(module, source.exportName) || typeof (module as Record<string, unknown>)[source.exportName] !== "function") throw new Error(t("lazyEditor.moduleUnavailable"));
  return { default: (module as Record<string, unknown>)[source.exportName] as ComponentType<P> };
}
const editorRetryGenerations = new Map<string, number>();
/** Only an explicit Retry invokes this; shared per validated canonical URL across editor remounts. */
export function nextEditorRetryAttempt(chunk: string): number | null {
  const previous = editorRetryGenerations.get(chunk) ?? 0;
  if (!Number.isSafeInteger(previous) || previous >= Number.MAX_SAFE_INTEGER) return null;
  const next = previous + 1; editorRetryGenerations.set(chunk, next); return next;
}
interface BoundaryProps { children: ReactNode; editor: string; as: "div" | "li"; retry: () => void; retryDisabled: boolean }
class EditorLoadBoundary extends Component<BoundaryProps, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() {
    const Tag = this.props.as;
    return this.state.failed ? <Tag className="space-y-2 text-meta"><p role="alert">{t("lazyEditor.failed", { editor: this.props.editor })}</p><Button disabled={this.props.retryDisabled} onClick={this.props.retry}>{t("lazyEditor.retry")}</Button></Tag> : this.props.children;
  }
}
/** The first import remains statically split; only explicit Retry may bypass a cached failed owned chunk URL. */
export function lazyEditor<P extends object>(loader: () => Promise<{ default: ComponentType<P> }>, source: EditorModuleSource, label: MessageKey, as: "div" | "li" = "div") {
  return function DeferredEditor(props: P) {
    const [attempt, setAttempt] = useState(0), failedChunk = useRef<string | null>(null);
    const Editor = useMemo(() => lazy(async () => {
      try {
        if (attempt > 0 && failedChunk.current !== null) {
          const url = editorRetryUrl(failedChunk.current, attempt);
          return editorModule<P>(await import(/* @vite-ignore */ url), source);
        }
        return await loader();
      } catch (error) {
        const chunk = failedEditorChunk(error, source, window.location.origin);
        if (chunk !== null) failedChunk.current = chunk;
        throw error;
      }
    }), [attempt, loader]);
    const editor = t(label), Tag = as;
    return <EditorLoadBoundary key={attempt} editor={editor} as={as} retryDisabled={attempt >= Number.MAX_SAFE_INTEGER} retry={() => { const next = failedChunk.current !== null ? nextEditorRetryAttempt(failedChunk.current) : attempt < Number.MAX_SAFE_INTEGER ? attempt + 1 : null; setAttempt(next ?? Number.MAX_SAFE_INTEGER); }}><Suspense fallback={<Tag role="status" className="py-2 text-meta text-ink-2">{t("lazyEditor.loading", { editor })}</Tag>}>{createElement(Editor, props)}</Suspense></EditorLoadBoundary>;
  };
}
