/**
 * MA044: while the tab is in the background, `data-page-hidden` on <html> pauses every CSS animation
 * (skeleton pulses, spinners), so a hidden Mediarr tab costs no paint work or battery.
 */
interface VisibilityDocument {
  readonly visibilityState: string;
  readonly documentElement: { toggleAttribute(name: string, force: boolean): unknown };
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export const PAGE_HIDDEN_ATTRIBUTE = "data-page-hidden";

export function startPageVisibilityFlag(doc: VisibilityDocument | undefined = globalThis.document): () => void {
  if (!doc) return () => undefined;
  const update = () => {
    doc.documentElement.toggleAttribute(PAGE_HIDDEN_ATTRIBUTE, doc.visibilityState === "hidden");
  };
  update();
  doc.addEventListener("visibilitychange", update);
  return () => doc.removeEventListener("visibilitychange", update);
}
