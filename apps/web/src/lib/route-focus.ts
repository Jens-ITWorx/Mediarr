/**
 * Page-change focus (MA086). After a client-side navigation the new page's heading takes focus, so a
 * screen reader starts at the top of the new page instead of on a link that no longer exists. A page
 * that already placed focus itself (a deep-linked section, a search field) keeps it.
 */
export interface FocusSnapshot {
  /** focus is on <body> or nowhere */
  idle: boolean;
  /** the focused element is still in the document */
  connected: boolean;
  /** focus sits in the shell chrome (navigation, top bar) that started the navigation */
  inNavigation: boolean;
  /** the focused element takes typing */
  editable: boolean;
}

export function shouldMoveFocusAfterNavigation(focus: FocusSnapshot): boolean {
  if (focus.idle || !focus.connected) return true;
  if (focus.editable) return false;
  return focus.inNavigation;
}

export function snapshotFocus(doc: Document): FocusSnapshot {
  const active = doc.activeElement as HTMLElement | null;
  const idle = !active || active === doc.body || active === doc.documentElement;
  return {
    idle,
    connected: idle ? true : active.isConnected,
    inNavigation: !idle && Boolean(active.closest("#primary-navigation, [data-shell-chrome]")),
    editable:
      !idle &&
      (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)),
  };
}

/** How long to wait for the new page's heading (lazy chunks and first data) before giving up. */
export const ROUTE_HEADING_WAIT_MS = 1_500;
