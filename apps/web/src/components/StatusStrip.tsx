import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { HealthStatus, PipelineStationsResponse } from "@mediarr/contracts";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatBytes, formatNumber } from "../lib/format.js";
import { setSystemState, useAmbientElement } from "../lib/ambient.js";
import { readThroughput, throughputPollMs } from "../lib/sidebar-throughput.js";
import { systemState } from "../lib/system-state.js";
import { t } from "../i18n/messages.js";
import { AmbientSwitches } from "./AmbientPreferences.js";
import { ConnectionNotice, useBrowserOnline } from "./ConnectionNotice.js";
import { HeldBackList, heldBackShort, useHeldBack } from "./HeldBack.js";
import { ModeDetails, useModeSummary } from "./RuntimeMode.js";
import { Button } from "./ui/index.js";

/**
 * The one fixed strip under every page. Each subject keeps its own slot, left to right: the mode
 * with what it held back, problems, transfers, the connection, and the two display switches. A short
 * message (ToastHost) takes the strip over for a few seconds. The page ends above it, so nothing
 * here ever covers content. It also tells the room light what the system is doing.
 */
export function StatusStrip({
  stations,
  health,
  backup,
}: {
  stations: PipelineStationsResponse | undefined;
  health: HealthStatus | "unreadable" | null;
  backup: { label: string; detail: string } | null;
}) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const mode = useModeSummary();
  const held = useHeldBack();
  const online = useBrowserOnline();
  const dot = useAmbientElement();
  const panelId = useId();
  const root = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const throughput = useQuery({
    queryKey: ["downloads", "throughput", ...(scope ?? [null, null])],
    queryFn: async ({ signal }) =>
      readThroughput(await api<unknown>("/downloads/throughput", { signal })),
    enabled: scope !== null,
    refetchInterval: (query) => throughputPollMs(query.state.data),
    retry: false,
  });
  // the count is the chain's own number, so the strip and the chain can never disagree
  const underWay = stations?.stations.find((station) => station.id === "download")?.count ?? 0;
  const speed = throughput.isSuccess ? (throughput.data?.bytesPerSecond ?? null) : null;
  const line =
    underWay === 0
      ? null
      : [
          speed === null ? null : t("sn028.speed", { speed: formatBytes(speed) }),
          t(underWay === 1 ? "strip.underWayOne" : "strip.underWay", { count: formatNumber(underWay) }),
        ]
          .filter(Boolean)
          .join(" · ");
  const state = systemState({
    online,
    health,
    stationRunning: stations?.stations.some((station) => station.running) ?? false,
    downloading: throughput.isSuccess ? (throughput.data?.downloading ?? 0) : 0,
  });
  useEffect(() => {
    setSystemState(state);
    return () => setSystemState("rest");
  }, [state]);

  const expandable = mode.short !== null;
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    };
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  const heldText = !held.visible
    ? null
    : held.count.isError
      ? t("strip.heldUnknown")
      : heldBackShort(held.count.data);
  const word = mode.pending
    ? t("strip.reading")
    : mode.unknown
      ? t("strip.mode.unknown")
      : (mode.short ?? t(`strip.state.${state}`));
  const tone = mode.safe
    ? "text-danger"
    : mode.unknown
      ? "text-warning"
      : mode.short
        ? "text-accent"
        : state === "failing"
          ? "text-danger"
          : state === "running"
            ? "text-info"
            : "text-ink-3";
  const summary = (
    <>
      <span ref={state === "running" ? dot : undefined} aria-hidden="true" className={`live-dot ${tone}`} />
      <span role="status" className="truncate text-ink">
        {word}
      </span>
      {heldText && <span className="truncate text-ink-3 max-sm:hidden">{heldText}</span>}
    </>
  );

  return (
    <section
      ref={root}
      aria-label={t("strip.region")}
      className="fixed inset-x-0 bottom-0 z-40 h-(--strip-height) border-t border-rule bg-shell pb-[env(safe-area-inset-bottom,0px)] text-meta"
    >
      {open && expandable && (
        <div
          id={panelId}
          className="absolute bottom-full left-0 grid max-h-[60dvh] w-full max-w-2xl gap-6 overflow-y-auto border-r border-t border-rule-strong bg-overlay p-5 shadow-e3"
        >
          <ModeDetails />
          {held.count.data && <HeldBackList data={held.count.data} />}
        </div>
      )}
      <div className="flex h-full min-w-0 items-center gap-5 px-4">
        {expandable ? (
          <Button
            ref={trigger}
            variant="ghost"
            data-tour="mode"
            aria-expanded={open}
            aria-controls={panelId}
            className="-ml-2 min-w-0 shrink gap-2 px-2 md:min-h-7 md:py-0.5"
            onClick={() => setOpen((value) => !value)}
          >
            {summary}
          </Button>
        ) : (
          <span data-tour="mode" className="flex min-w-0 items-center gap-2">
            {summary}
          </span>
        )}
        {health !== null && health !== "healthy" && (
          <Link
            to="/system"
            hash="health"
            className={`truncate hover:underline ${health === "degraded" ? "text-warning" : "text-danger"}`}
          >
            {health === "unreadable" ? t("shell.health.unavailable") : t(`strip.health.${health}`)}
          </Link>
        )}
        {backup && (
          <Link
            to="/system"
            hash="backup-restore"
            aria-label={`${backup.label}. ${backup.detail}`}
            className="truncate text-warning hover:underline max-md:hidden"
          >
            {backup.label}
          </Link>
        )}
        {line && (
          <Link
            to="/downloads"
            hash="active"
            aria-label={t("sn028.label", { line })}
            className="truncate tabular-nums text-info hover:underline max-sm:hidden"
          >
            {line}
          </Link>
        )}
        <div className="ml-auto flex min-w-0 items-center gap-3">
          <ConnectionNotice />
          <AmbientSwitches />
        </div>
      </div>
    </section>
  );
}
