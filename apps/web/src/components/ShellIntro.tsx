import { useEffect, useRef, useState } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { TOUR_STEPS, WHATS_NEW, modalDialogOpen, swapSeenRevision, tourVisible, whatsNewVisible } from "../lib/shell-intro.js";
import { useShellPreferences } from "../lib/shell-preferences.js";
import { Button } from "./ui/index.js";

/** Asks the shell to show the tour again (the menu's "Tour" entry). */
export const TOUR_REQUEST_EVENT = "mediarr:tour";

const HIGHLIGHT = ["outline", "outline-2", "outline-offset-2", "outline-accent"];

/**
 * SN075 + SN033: the short tour for a new account and, after an update, the one-time card with
 * the three most important changes. Neither is modal: both sit in a labelled region in a corner,
 * take no focus by themselves and close with their own button. The tour offers itself only on Start
 * and both step aside while a modal dialog is open, so they never block a page's or dialog's actions.
 */
export function ShellIntro({ revision }: { revision: string | null | undefined }) {
  const session = useSession();
  const userId = session.data?.user.id ?? null;
  const { prefs, ready, update } = useShellPreferences();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [requested, setRequested] = useState(false);
  const [step, setStep] = useState(0);
  const previousRevision = useRef<string | null | undefined>(undefined);
  if (previousRevision.current === undefined && userId && revision) previousRevision.current = swapSeenRevision(userId, revision);
  const [whatsNewClosed, setWhatsNewClosed] = useState(false);

  useEffect(() => {
    const onRequest = () => {
      setStep(0);
      setRequested(true);
    };
    window.addEventListener(TOUR_REQUEST_EVENT, onRequest);
    return () => window.removeEventListener(TOUR_REQUEST_EVENT, onRequest);
  }, []);

  // a modal dialog takes precedence: the corner card steps aside instead of covering its actions
  const [modalOpen, setModalOpen] = useState(false);
  useEffect(() => {
    const check = () => setModalOpen(modalDialogOpen(document));
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-modal", "role"] });
    return () => observer.disconnect();
  }, []);

  const touring = tourVisible({ ready, prefs, newAccount: session.data?.preferences?.newAccount, requested, pathname });
  const current = TOUR_STEPS[Math.min(step, TOUR_STEPS.length - 1)]!;

  // the step's anchor is outlined and scrolled into view; nothing is focused for the person
  useEffect(() => {
    if (!touring) return;
    const target = document.querySelector<HTMLElement>(`[data-tour="${current.target}"]`);
    if (!target || target.getClientRects().length === 0) return;
    target.classList.add(...HIGHLIGHT);
    target.scrollIntoView({ block: "nearest" });
    return () => target.classList.remove(...HIGHLIGHT);
  }, [touring, current.target, pathname]);

  const finish = () => {
    setRequested(false);
    setStep(0);
    // the tour already shows what is new, so this edition's card is not shown on top of it
    update({ tourDone: true, whatsNewSeen: WHATS_NEW.id });
  };

  if (touring && modalOpen) return null;
  if (touring) {
    const last = step >= TOUR_STEPS.length - 1;
    const anchorMissing = typeof document !== "undefined" && !document.querySelector(`[data-tour="${current.target}"]`);
    return (
      <section
        aria-label={t("tour.region")}
        data-shell-intro=""
        className="fixed inset-x-0 bottom-(--strip-height) z-[65] grid gap-x-8 gap-y-1 border-t border-rule bg-overlay px-4 py-3 text-ui md:px-6"
      >
        <p className="text-meta text-ink-3">{t("tour.step", { step: step + 1, total: TOUR_STEPS.length })}</p>
        <h2 className="font-semibold text-ink">{t(current.titleKey)}</h2>
        <p className="text-ink-2">{t(current.bodyKey)}</p>
        {current.target === "start-customize" && anchorMissing && (
          <p className="text-meta">
            <Link to="/" className="text-accent underline">{t("tour.toStart")}</Link>
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={finish}>{t("tour.skip")}</Button>
          <Button onClick={() => (last ? finish() : setStep(step + 1))}>{last ? t("tour.done") : t("tour.next")}</Button>
        </div>
      </section>
    );
  }

  if (
    modalOpen ||
    whatsNewClosed ||
    !whatsNewVisible({ ready, prefs, previousRevision: previousRevision.current ?? null, currentRevision: revision, tourShowing: false })
  )
    return null;
  return (
    <section
      aria-label={t("whatsNew.region")}
      data-shell-intro=""
        className="fixed inset-x-0 bottom-(--strip-height) z-[65] grid gap-x-8 gap-y-1 border-t border-rule bg-overlay px-4 py-3 text-ui md:px-6"
    >
      <h2 className="font-semibold text-ink">{t("whatsNew.title")}</h2>
      <ul className="grid list-disc gap-1 pl-5 text-ink-2">
        {WHATS_NEW.items.map((key) => (
          <li key={key}>{t(key)}</li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link to="/system" hash="updates" className="text-meta text-accent underline">{t("whatsNew.updates")}</Link>
        <Button
          variant="secondary"
          onClick={() => {
            setWhatsNewClosed(true);
            update({ whatsNewSeen: WHATS_NEW.id });
          }}
        >
          {t("whatsNew.close")}
        </Button>
      </div>
    </section>
  );
}
