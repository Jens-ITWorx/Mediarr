import type { MessageKey } from "../i18n/messages.js";
import type { ShellPreferences } from "./shell-preferences.js";

/**
 * SN075: three anchors after the first sign-in — the search field, the Observe status and
 * customising Start — each with one sentence and Next; it can be asked for again from the menu.
 */
export const TOUR_STEPS: readonly { target: string; titleKey: MessageKey; bodyKey: MessageKey }[] = [
  { target: "search", titleKey: "tour.search.title", bodyKey: "tour.search.body" },
  { target: "mode", titleKey: "tour.mode.title", bodyKey: "tour.mode.body" },
  { target: "start-customize", titleKey: "tour.start.title", bodyKey: "tour.start.body" },
];

/**
 * The tour shows for a new account that has not finished or skipped it, or when asked for. By itself
 * it is only offered on Start (where its last anchor lives), never over a work page whose own
 * controls it would cover; asked for from the menu, it shows wherever the person is.
 */
export function tourVisible(input: {
  ready: boolean;
  prefs: ShellPreferences;
  newAccount: boolean | undefined;
  requested: boolean;
  pathname: string;
}): boolean {
  if (input.requested) return true;
  return input.ready && input.newAccount === true && input.prefs.tourDone !== true && input.pathname === "/";
}

/**
 * The corner cards (tour, what is new) are not modal: while a modal dialog is open they step aside,
 * so they never sit on top of the dialog's own actions. They come back once the dialog closes.
 */
export function modalDialogOpen(root: Pick<ParentNode, "querySelector"> | undefined): boolean {
  return root?.querySelector('[role="dialog"][aria-modal="true"]') != null;
}

/**
 * SN033: the three most important changes of this version, shown once per account after an update.
 * The id changes with every edition of this list; the texts live in the i18n catalog.
 */
export const WHATS_NEW = {
  id: "2026-11-people",
  items: ["whatsNew.item.people", "whatsNew.item.shortcuts", "whatsNew.item.menuOrder"] as const satisfies readonly MessageKey[],
};

/**
 * Shown when this browser saw an older revision before (so an update really happened here) and the
 * account has not dismissed this edition. A first visit records the revision and shows nothing.
 */
export function whatsNewVisible(input: {
  ready: boolean;
  prefs: ShellPreferences;
  previousRevision: string | null;
  currentRevision: string | null | undefined;
  tourShowing: boolean;
}): boolean {
  if (!input.ready || input.tourShowing || !input.currentRevision || !input.previousRevision) return false;
  if (input.previousRevision === input.currentRevision) return false;
  return input.prefs.whatsNewSeen !== WHATS_NEW.id;
}

const REVISION_KEY = (userId: string) => `mediarr.revisionSeen.${userId}`;

/** The revision this browser last ran for this account; it then remembers the current one. */
export function swapSeenRevision(userId: string, current: string): string | null {
  try {
    const previous = localStorage.getItem(REVISION_KEY(userId));
    if (previous !== current) localStorage.setItem(REVISION_KEY(userId), current);
    return previous;
  } catch {
    return null;
  }
}
