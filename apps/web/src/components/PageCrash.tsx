import { t } from "../i18n/messages.js";
import { UiIcon } from "./UiIcon.js";
import { Button } from "./ui/index.js";

/**
 * What a person sees when a page fails unexpectedly: what happened in plain words, that nothing was
 * changed, and three ways forward. The technical message stays available for a bug report.
 */
export function PageCrash({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return (
    <div className="mx-auto grid max-w-xl justify-items-center gap-4 px-5 py-16 text-center md:px-8">
      <span className="grid h-14 w-14 place-items-center rounded-full bg-interactive shadow-e1">
        <UiIcon name="sentiment_dissatisfied" className="text-title text-ink-2" />
      </span>
      <h1 className="text-heading font-semibold">{t("pageCrash.title")}</h1>
      <p className="max-w-prose text-body text-ink-2">{t("pageCrash.body")}</p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button variant="primary" onClick={onRetry}>
          {t("pageCrash.retry")}
        </Button>
        <Button variant="secondary" onClick={() => window.location.reload()}>
          {t("pageCrash.reload")}
        </Button>
        <a href="/" className="inline-flex min-h-11 items-center rounded-control px-3 text-ui text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8">
          {t("pageCrash.home")}
        </a>
      </div>
      {message && (
        <details className="w-full text-left text-meta text-ink-3">
          <summary className="cursor-pointer">{t("pageCrash.details")}</summary>
          <p className="mt-2 break-words rounded-control bg-raised p-3 text-ink-2">{message}</p>
        </details>
      )}
    </div>
  );
}
