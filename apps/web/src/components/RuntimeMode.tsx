import { useQuery } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { modeCapabilities, useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";
import { partialScopeDomain, takeoverDomainRows } from "../lib/takeover-domains.js";
import { t } from "../i18n/messages.js";

/**
 * SN113: the takeover state per media type, read-only. Observe, Shadow and Full need no extra read;
 * Partial reads the reviewed scope (admin-only) and only while the list is open.
 */
function TakeoverDomainList({ globalMode }: { globalMode: string | undefined }) {
  const session = useSession();
  const actor = session.data?.user?.id;
  const admin = session.data?.user?.role === "admin";
  const needsScope = globalMode === "partial";
  const takeover = useQuery({
    queryKey: ["takeover-domains", actor, "admin"],
    queryFn: ({ signal }) => api<unknown>("/migration/takeover", { signal }),
    enabled: needsScope && admin && typeof actor === "string",
    staleTime: 15_000,
    retry: false,
  });
  const partialDomain = needsScope && takeover.isSuccess ? partialScopeDomain(takeover.data) : null;
  const rows = takeoverDomainRows(globalMode, partialDomain);
  const unknownReason =
    !needsScope || partialDomain !== null
      ? null
      : !admin
        ? t("shell.takeover.adminOnly")
        : takeover.isPending
          ? t("common.loading")
          : t("shell.takeover.unreadable");
  return (
    <section aria-label={t("shell.takeover.perType")}>
      <h2 className="text-ui text-ink">{t("shell.takeover.perType")}</h2>
      <ul className="mt-2 grid gap-x-8 gap-y-1 sm:grid-cols-2">
        {rows.map((row) => (
          <li key={row.domain} className="flex items-baseline justify-between gap-3 text-meta">
            <span className="text-ink">{t(`wanted.domain.${row.domain}`)}</span>
            <span
              className={
                row.mode === "partial" || row.mode === "full"
                  ? "font-medium text-ink"
                  : "text-ink-2"
              }
            >
              {t(`shell.takeover.mode.${row.mode}`)}
            </span>
          </li>
        ))}
      </ul>
      {unknownReason && (
        <p className="mt-1 text-meta text-ink-3">{unknownReason}</p>
      )}
    </section>
  );
}

/** The mode in words, for the status strip and its detail panel. */
export function useModeSummary() {
  const mode = useRuntimeMode();
  const observe = useObserveMode();
  const m = mode.data?.semantics.mode;
  const observing = observe.data?.observe === true;
  const abnormal = Boolean(m) && m !== "normal";
  const partial = observe.data?.takeoverMode === "partial";
  const pending = (mode.isPending || observe.isPending) && !abnormal && !observing;
  const unknown = !pending && (mode.isError || observe.isError) && !abnormal && !observing;
  const short = abnormal
    ? t("strip.mode.named", { mode: m ?? "" })
    : observing
      ? t(partial ? "strip.mode.partial" : "strip.mode.observe")
      : null;
  return { short, pending, unknown, abnormal, observing, partial, safe: m === "safe", mode: m };
}

/** What the current mode still allows, what it holds, and the takeover state per media type. */
export function ModeDetails() {
  const summary = useModeSummary();
  const mode = useRuntimeMode();
  const observe = useObserveMode();
  const capabilities = modeCapabilities(mode.data?.semantics);
  const takeoverMode = observe.data?.takeoverMode;
  const list = (keys: readonly ("read" | "acquire" | "background" | "changes" | "newWork")[]) =>
    keys.map((key) => t(`shell.mode.cap.${key}`)).join(", ");
  return (
    <div className="grid gap-5 text-meta text-ink-2">
      <section>
        <h2 className="text-ui text-ink">
          {summary.abnormal
            ? t(summary.safe ? "shell.mode.safe" : "shell.mode.named", { mode: summary.mode ?? "" })
            : t(summary.partial ? "shell.mode.partial" : "shell.mode.observe")}
        </h2>
        {/* SN117: a special mode says what you can still do, not only that it is on */}
        {summary.abnormal && capabilities && (
          <>
            <p className="mt-1">{t("shell.mode.works", { list: list(capabilities.works) })}</p>
            {capabilities.stopped.length > 0 && (
              <p>{t("shell.mode.stopped", { list: list(capabilities.stopped) })}</p>
            )}
          </>
        )}
      </section>
      {summary.observing && typeof takeoverMode === "string" && (
        <TakeoverDomainList globalMode={takeoverMode} />
      )}
    </div>
  );
}
