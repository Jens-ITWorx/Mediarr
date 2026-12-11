import { formatNumber } from "../lib/format.js";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createLongPress } from "../lib/long-press.js";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { mixedReadScope, useSession } from "../auth.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { isCurrentLibraryAdmin, requireLibraryBatchAuthority } from "../lib/library-batch-authority.js";
import { Button, SelectInput } from "./ui/index.js";
import {
  MINIMUM_AVAILABILITY_OPTIONS,
  minimumAvailabilityLabel,
  type MinimumAvailability,
} from "../lib/movie-availability.js";

/** Monitor/unmonitor, or (movies) the Radarr mass-editor minimum availability. */
export type BulkAction =
  | "monitor"
  | "unmonitor"
  | { action: "set-minimum-availability"; minimumAvailability: MinimumAvailability };

export async function applyBulkSelection(endpoint: string, ids: string[], action: BulkAction,
  canContinue: () => boolean = () => true,
  onProgress?: (completed: number, total: number) => void
) {
  let updated = 0;
  ids = [...new Set(ids)];
  const payload = typeof action === "string" ? { action } : action;
  for (let offset = 0; offset < ids.length; offset += 500) {
    if (!canContinue()) throw new Error(t("libraryMassEdit.reviewRequired"));
    const batch = ids.slice(offset, offset + 500);
    const result = await api<{ updated: number }>(endpoint, {
      method: "POST",
      body: JSON.stringify({ ids: batch, ...payload }),
    });
    if (!result || !Number.isSafeInteger(result.updated) || result.updated < 0 || result.updated > batch.length)
      throw new Error(t("libraryMassEdit.incompleteEvidence"));
    updated += result.updated;
    onProgress?.(offset + batch.length, ids.length);
  }
  return { updated };
}

/**
 * Bulk selection for large libraries (master TODO 177/178): a selection mode over the poster
 * grid, a bar with the count and the actions, and an explicit confirmation before anything that
 * changes many items at once. Actions run through ONE bulk endpoint per domain.
 */
export function useBulkSelection() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const scopeKey = JSON.stringify([scope, session.data?.user.role]);
  const [storedScope, setStoredScope] = useState(scopeKey);
  const [activeState, setActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const operation = useRef(false);
  const beginOperation = () => {
    if (operation.current) return false;
    operation.current = true;
    setBusy(true);
    return true;
  };
  const finishOperation = () => { operation.current = false; setBusy(false); };
  const [selectedState, setSelected] = useState<Set<string>>(new Set());
  const active = storedScope === scopeKey && activeState;
  const selected = storedScope === scopeKey ? selectedState : new Set<string>();
  useEffect(() => {
    if (storedScope !== scopeKey) { setStoredScope(scopeKey); setActive(false); setSelected(new Set()); }
  }, [scopeKey, storedScope]);
  const toggle = (id: string) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const selectMany = (ids: string[]) => setSelected(new Set(ids));
  const clear = () => setSelected(new Set());
  const exit = () => {
    setActive(false);
    clear();
  };
  const startWith = (id: string) => {
    setActive(true);
    setSelected(new Set([id]));
  };
  return { active, setActive, selected, toggle, selectMany, clear, exit, startWith, busy, beginOperation, finishOperation };
}

/** Swallow the one click that ends a long press, wherever the re-rendered card sends it. */
function swallowNextClick() {
  const swallow = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  document.addEventListener("click", swallow, { capture: true, once: true });
  window.setTimeout(() => document.removeEventListener("click", swallow, { capture: true }), 700);
}

/** MA057: holding a card on a touch screen starts selection with that card already chosen. */
function LongPressSelect({ onLongPress, children }: { onLongPress: () => void; children: ReactNode }) {
  const callback = useRef(onLongPress);
  callback.current = onLongPress;
  const press = useMemo(
    () =>
      createLongPress(() => {
        swallowNextClick();
        callback.current();
      }),
    []
  );
  useEffect(() => () => press.cancel(), [press]);
  return (
    <div
      className="contents"
      onPointerDown={(event) => {
        if (event.pointerType !== "mouse" && event.isPrimary) press.down(event.clientX, event.clientY);
      }}
      onPointerMove={(event) => press.move(event.clientX, event.clientY)}
      onPointerUp={() => press.up()}
      onPointerCancel={() => press.cancel()}
      onContextMenu={(event) => {
        // the browser's own long-press menu would cover the selection that just started
        if (press.consumeClick()) {
          swallowNextClick();
          event.preventDefault();
        }
      }}
    >
      {children}
    </div>
  );
}

export function SelectableCard({ id, selected, active, onToggle, label, children, onStartSelection }: { id: string; selected: boolean; active: boolean; onToggle: (id: string) => void; label: string; children: ReactNode; onStartSelection?: (id: string) => void }) {
  if (!active)
    return onStartSelection ? (
      <LongPressSelect onLongPress={() => onStartSelection(id)}>{children}</LongPressSelect>
    ) : (
      <>{children}</>
    );
  return (
    <div className={`relative rounded-panel ${selected ? "ring-2 ring-accent" : ""}`} onClick={(event) => {
      if ((event.target as HTMLElement).closest("label")) return;
      event.preventDefault();
      onToggle(id);
    }}>
      <label className="absolute left-2 top-2 z-10 flex h-7 w-7 cursor-pointer items-center justify-center rounded-panel bg-canvas/90 shadow">
        <input type="checkbox" checked={selected} onChange={() => onToggle(id)} aria-label={t("bulk.select", { title: label })} className="h-4 w-4 accent-[var(--color-accent)]" />
      </label>
      <div inert aria-hidden="true" className="pointer-events-none">
        {children}
      </div>
    </div>
  );
}

/**
 * MA055: when the list holds more matches than are loaded, "select all" only reaches the loaded
 * ones; the bar says so before a bulk action runs. Null when everything matching is loaded.
 */
export function bulkLoadedScope(loaded: number, matching: number | undefined): { loaded: number; matching: number } | null {
  return matching !== undefined && Number.isFinite(matching) && matching > loaded ? { loaded, matching } : null;
}

interface BulkBarProps {
  endpoint: string;
  selection: ReturnType<typeof useBulkSelection>;
  loadedIds: string[];
  matchingTotal?: number | undefined;
  onDone: () => void;
  minimumAvailability?: boolean;
}

export function BulkBar(props: BulkBarProps) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <BulkBarContent key={JSON.stringify([...scope, props.endpoint])} {...props} scope={scope} />;
}

function BulkBarContent({ endpoint, selection, loadedIds, matchingTotal, onDone, minimumAvailability = false, scope }: BulkBarProps & { scope: readonly [string, boolean] }) {
  const qc = useQueryClient();
  const observe = useObserveMode();
  const alive = useRef(true);
  const stopped = useRef(false);
  const latest = useRef(selection);
  latest.current = selection;
  const [progress, setProgress] = useState<{ completed: number; total: number } | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const selectedKey = JSON.stringify([...selection.selected].sort());
  const [storedConfirm, setStoredConfirm] = useState<{ action: BulkAction; ids: string[]; key: string } | null>(null);
  const confirm = selection.active && storedConfirm?.key === selectedKey ? storedConfirm.action : null;
  useEffect(() => { setStoredConfirm(null); setProgress(null); }, [selectedKey, selection.active]);
  const setConfirm = (action: BulkAction | null) => {
    setStoredConfirm(action === null ? null : { action, ids: [...selection.selected], key: selectedKey });
    setNotice(null); setProgress(null);
  };
  const [availabilityChoice, setAvailabilityChoice] = useState<MinimumAvailability>("released");
  const [notice, setNotice] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: async (operation: { action: BulkAction; ids: string[]; key: string }) => {
      if (storedConfirm !== operation || operation.key !== selectedKey || !selection.beginOperation())
        throw new Error(t("libraryMassEdit.reviewRequired"));
      stopped.current = false;
      setNotice(null);
      setProgress({ completed: 0, total: operation.ids.length });
      try {
        return await applyBulkSelection(endpoint, operation.ids, operation.action, () => {
          requireLibraryBatchAuthority(qc, scope, true);
          return alive.current && !stopped.current && latest.current.active &&
            JSON.stringify([...latest.current.selected].sort()) === operation.key;
        }, (completed, total) => {
          if (alive.current && isCurrentLibraryAdmin(qc, scope) && JSON.stringify([...latest.current.selected].sort()) === operation.key)
            setProgress({ completed, total });
        });
      } finally { selection.finishOperation(); }
    },
    onSuccess: (r, operation) => {
      if (!alive.current || !isCurrentLibraryAdmin(qc, scope) || JSON.stringify([...latest.current.selected].sort()) !== operation.key) return;
      const action = operation.action;
      setStoredConfirm(null);
      setNotice(
        typeof action === "string"
          ? t(action === "monitor" ? "bulk.done.monitor" : "bulk.done.unmonitor", { count: r.updated })
          : t("residual.minimum_availability_set_to_value0_for_value1_movie__528c4c", { value0: minimumAvailabilityLabel(action.minimumAvailability).toLowerCase(), value1: r.updated })
      );
      selection.clear();
    },
    onError: (e, operation) => {
      if (!alive.current || !isCurrentLibraryAdmin(qc, scope) || JSON.stringify([...latest.current.selected].sort()) !== operation.key) return;
      setStoredConfirm(null);
      setNotice(t("libraryMassEdit.uncertainOutcome", { reason: e instanceof Error ? e.message : t("common.error") }));
    },
    onSettled: () => { if (isCurrentLibraryAdmin(qc, scope)) onDone(); },
  });
  if (!selection.active) {
    return (
      <div className="flex items-center gap-2">
        <Button variant="ghost" disabled={selection.busy} onClick={() => selection.setActive(true)}>
          {t("bulk.enter")}
        </Button>
        {notice && (
          <span role="status" className="text-meta text-ink-2">
            {notice}
          </span>
        )}
      </div>
    );
  }
  const n = selection.selected.size;
  return (
    <div role="region" aria-label={t("bulk.region")} className="flex flex-wrap items-center gap-2 rounded-panel border border-accent/50 bg-accent-muted/30 px-3 py-2 text-ui">
      <span className="text-meta" aria-live="polite">
        {t("bulk.count", { count: n })}
      </span>
      <Button variant="ghost" disabled={selection.busy} onClick={() => selection.selectMany(loadedIds)}>
        {t("bulk.selectLoaded", { count: loadedIds.length })}
      </Button>
      {bulkLoadedScope(loadedIds.length, matchingTotal) && (
        <span className="text-meta text-ink-3">
          {t("bulk.loadedOfMatching", {
            loaded: formatNumber(loadedIds.length),
            matching: formatNumber(matchingTotal ?? 0),
          })}
        </span>
      )}
      <Button variant="ghost" onClick={() => selection.clear()} disabled={selection.busy || n === 0}>
        {t("bulk.clear")}
      </Button>
      {confirm ? (
        <span className="flex items-center gap-2">
          <span className="text-ink-2">
            {typeof confirm === "string"
              ? t(confirm === "monitor" ? "bulk.confirm.monitor" : "bulk.confirm.unmonitor", { count: n })
              : t("bulkSelection.setMinimumAvailabilityToFor", { toLowerCase: minimumAvailabilityLabel(confirm.minimumAvailability).toLowerCase(), n })}
          </span>
          <Button variant="primary" onClick={() => { if (storedConfirm) run.mutate(storedConfirm); }} disabled={selection.busy || !observe.mutationsAllowed}>
            {t("bulk.confirm.yes")}
          </Button>
          <Button variant="ghost" disabled={selection.busy} onClick={() => setConfirm(null)}>
            {t("common.cancel")}
          </Button>
        </span>
      ) : (
        <>
          <Button variant="secondary" onClick={() => setConfirm("monitor")} disabled={selection.busy || !observe.mutationsAllowed || n === 0}>
            {t("bulk.monitor")}
          </Button>
          <Button variant="secondary" onClick={() => setConfirm("unmonitor")} disabled={selection.busy || !observe.mutationsAllowed || n === 0}>
            {t("bulk.unmonitor")}
          </Button>
          {minimumAvailability && (
            <span className="flex items-center gap-2">
              <SelectInput
                aria-label={t("bulkSelection.minimumAvailabilityForSelectedMovies")}
                className="w-36"
                disabled={selection.busy}
                value={availabilityChoice}
                onChange={(event) => { setAvailabilityChoice(event.target.value as MinimumAvailability); setConfirm(null); }}
              >
                {MINIMUM_AVAILABILITY_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </SelectInput>
              <Button
                variant="secondary"
                onClick={() =>
                  setConfirm({ action: "set-minimum-availability", minimumAvailability: availabilityChoice })
                }
                disabled={selection.busy || !observe.mutationsAllowed || n === 0}
              >{t("bulkSelection.setAvailability")}</Button>
            </span>
          )}
        </>
      )}
      <Button variant="ghost" onClick={() => selection.exit()}>
        {t("bulk.exit")}
      </Button>
      {!observe.mutationsAllowed && <span role="status" className="text-meta text-ink-3">{t("libraryMassEdit.observeBlocked")}</span>}
      {progress && <span role="status" className="text-meta text-ink-2">{t("libraryMassEdit.progress", progress)}</span>}
      {run.isPending && <Button variant="secondary" onClick={() => { stopped.current = true; }}>{t("libraryMassEdit.stopAfterBatch")}</Button>}
      {notice && (
        <span role="status" className="text-ink-2">
          {notice}
        </span>
      )}
    </div>
  );
}
