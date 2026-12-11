import { useEffect } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { t } from "../i18n/messages.js";
import { settingsDestination, settingsReturnSearch } from "../lib/settings-navigation.js";

export function SettingsContext() {
  const location = useRouterState({ select: (state) => state.location });
  const section = settingsDestination(location.pathname, location.hash);

  useEffect(() => {
    if (!section) return;
    // Lazy pages may mount after the shell. Observe only until this known target appears.
    const focusTarget = () => {
      const anchor = document.getElementById(section.hash);
      if (!anchor) return false;
      const target =
        anchor.getAttribute("aria-hidden") === "true" ? anchor.closest("section") : anchor;
      if (!(target instanceof HTMLElement)) return false;
      // Do not steal focus if the operator has already started interacting with the destination.
      const active = document.activeElement;
      if (active && active !== document.body && active.tagName !== "A") return true;
      if (!target.hasAttribute("tabindex")) {
        target.setAttribute("tabindex", "-1");
        target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
      }
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "start" });
      return true;
    };
    if (focusTarget()) return;
    const observer = new MutationObserver(() => {
      if (focusTarget()) observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const timeout = window.setTimeout(() => observer.disconnect(), 5000);
    return () => {
      observer.disconnect();
      window.clearTimeout(timeout);
    };
  }, [section]);

  if (!section || location.pathname === "/settings") return null;
  return (
    <nav
      data-settings-breadcrumb=""
      aria-label={t("settingsContext.settingsBreadcrumb")}
      className="mx-auto flex max-w-6xl flex-wrap items-center gap-2 px-5 pt-5 text-meta text-ink-2 md:px-8"
    >
      <Link
        to="/settings"
        search={settingsReturnSearch(location.search)}
        className="text-accent underline underline-offset-4"
      >
        {t("settings.title")}
      </Link>
      <span aria-hidden="true">/</span>
      <span aria-current="location">{t(section.labelKey)}</span>
      {section.guidance && (
        <p className="w-full border-l-2 border-rule pl-3 leading-relaxed">{section.guidance}</p>
      )}
    </nav>
  );
}
