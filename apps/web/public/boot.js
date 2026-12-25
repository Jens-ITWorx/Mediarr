// Served as is (public/): a classic script that runs before the app bundle, allowed by the CSP as 'self'.
(() => {
  /**
   * Runs before the app: words for the boot screen in the browser's language, a note when the start
   * takes long, a clear way out when a script cannot load, and a calm fade once the app has drawn.
   * The app releases the screen as soon as it renders anything other than its [data-booting] placeholder.
   */
  const WORDS = {
    nl: {
      label: "Mediarr wordt geladen",
      slow: "Mediarr start nog. Bij een trage verbinding kan dit even duren.",
      stuck: "Dit duurt langer dan normaal.",
      failed:
        "Mediarr kon niet starten: een deel van de app kwam niet binnen. Laad de pagina opnieuw; helpt dat niet, kijk dan of de server draait.",
      reload: "Opnieuw laden",
    },
    en: {
      label: "Mediarr is loading",
      slow: "Mediarr is still starting. On a slow connection this can take a moment.",
      stuck: "This is taking longer than usual.",
      failed:
        "Mediarr could not start: part of the app did not arrive. Reload the page; if that does not help, check that the server is running.",
      reload: "Reload",
    },
  };

  function locale() {
    try {
      const stored = localStorage.getItem("mediarr.locale");
      if (stored === "nl" || stored === "en") return stored;
    } catch {
      // storage blocked: fall back to the browser language
    }
    return /^nl/i.test(navigator.language ?? "") ? "nl" : "en";
  }

  const boot = document.getElementById("boot");
  const root = document.getElementById("root");
  if (boot && root) {
    const words = WORDS[locale()];
    const note = boot.querySelector("[data-boot-note]");
    const reload = boot.querySelector("[data-boot-reload]");
    boot.setAttribute("aria-label", words.label);
    reload.textContent = words.reload;
    reload.addEventListener("click", () => location.reload());

    const timers = [
      setTimeout(() => (note.textContent = words.slow), 5_000),
      setTimeout(() => {
        note.textContent = `${words.slow} ${words.stuck}`;
        reload.hidden = false;
      }, 15_000),
    ];
    const stop = () => timers.forEach(clearTimeout);

    // a script or stylesheet of the app that cannot load (a stale tab after an update, a dropped link)
    const failed = (event) => {
      const target = event.target;
      if (!(target instanceof HTMLScriptElement || target instanceof HTMLLinkElement)) return;
      stop();
      boot.dataset.state = "failed";
      note.textContent = words.failed;
      reload.hidden = false;
    };
    window.addEventListener("error", failed, true);

    const release = () => {
      // drawn: anything at all, and no longer the app's own "still deciding" placeholder
      if (!root.firstElementChild || root.querySelector("[data-booting]")) return;
      observer.disconnect();
      stop();
      window.removeEventListener("error", failed, true);
      boot.dataset.done = "";
      setTimeout(() => boot.remove(), 400);
    };
    const observer = new MutationObserver(release);
    observer.observe(root, { childList: true, subtree: true });
  }
})();
