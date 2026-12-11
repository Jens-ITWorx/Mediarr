import { cloneElement, useCallback, useEffect, useId, useRef, useState, type ReactElement } from "react";

const GAP = 6;
const MARGIN = 8;

type TriggerProps = { "aria-describedby"?: string; "aria-label"?: string };

/** Only one explanation at a time: a focused control and a hovered one must not both speak. */
let closeOpenTooltip: (() => void) | null = null;

/**
 * Short explanation that also works with a keyboard and on touch, unlike the title attribute.
 * The bubble is the trigger's next sibling and renders in the top layer, so it stays visible above
 * dialogs and clipped containers while the trigger keeps its place in its parent's layout. The
 * trigger keeps its identity when `content` comes and goes, so a focused control never loses focus.
 */
export function Tooltip({ content, children }: { content?: string | undefined; children: ReactElement<TriggerProps> }) {
  const id = useId();
  const bubble = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const touched = useRef(false);
  const hide = useCallback(() => {
    touched.current = false;
    setOpen(false);
  }, []);
  const show = useCallback(() => {
    if (closeOpenTooltip !== hide) closeOpenTooltip?.();
    setOpen(true);
  }, [hide]);
  const visible = open && Boolean(content);

  // Native listeners, because React drops mouse events on a disabled button, where the reason matters most.
  useEffect(() => {
    const trigger = bubble.current?.previousElementSibling;
    if (!content || !trigger) return;
    // A click or tap also focuses; only keyboard focus opens or holds the bubble. A tap holds it until
    // the next tap elsewhere, because browsers send a stray mouseleave after touch.
    const listeners = [
      ["mouseenter", show],
      ["mouseleave", () => { if (!touched.current && !trigger.matches(":focus-visible")) hide(); }],
      ["focusin", () => { if (trigger.matches(":focus-visible")) show(); }],
      ["focusout", hide],
      ["touchstart", () => { touched.current = true; show(); }],
    ] as const;
    for (const [type, listener] of listeners) trigger.addEventListener(type, listener, { passive: true });
    return () => {
      for (const [type, listener] of listeners) trigger.removeEventListener(type, listener);
      setOpen(false);
    };
  }, [content, hide, show]);

  useEffect(() => {
    const element = bubble.current;
    const trigger = element?.previousElementSibling;
    if (!visible || !element || !trigger) return;
    closeOpenTooltip = hide;
    element.showPopover?.();
    const box = trigger.getBoundingClientRect();
    const size = element.getBoundingClientRect();
    const above = box.top - size.height - GAP;
    const top = above >= MARGIN ? above : box.bottom + GAP;
    const left = Math.min(
      Math.max(MARGIN, box.left + box.width / 2 - size.width / 2),
      window.innerWidth - size.width - MARGIN
    );
    element.style.top = `${top}px`;
    element.style.left = `${left}px`;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide();
    };
    const onPointer = (event: PointerEvent) => {
      if (!trigger.contains(event.target as Node)) hide();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    window.addEventListener("scroll", hide, true);
    return () => {
      if (closeOpenTooltip === hide) closeOpenTooltip = null;
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("scroll", hide, true);
      if (element.isConnected) element.hidePopover?.();
    };
  }, [hide, visible]);

  const own = children.props;
  // An icon button already takes this text as its name; announcing it twice helps nobody.
  const describedBy =
    !content || own["aria-label"] === content ? own["aria-describedby"] : [own["aria-describedby"], id].filter(Boolean).join(" ");
  return (
    <>
      {cloneElement(children, describedBy ? { "aria-describedby": describedBy } : {})}
      {content && (
        <span
          ref={bubble}
          id={id}
          role="tooltip"
          popover="manual"
          className="fixed m-0 max-w-xs rounded-control border border-rule-strong bg-shell px-2 py-1 text-meta text-ink shadow-e3"
          // Never under the pointer: entering the bubble would leave the trigger and close it again.
          style={visible ? { pointerEvents: "none" } : { display: "none" }}
        >
          {content}
        </span>
      )}
    </>
  );
}
