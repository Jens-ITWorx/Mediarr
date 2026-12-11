import { matchesBandwidthReceipt } from "../lib/client-bandwidth-receipt.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { useSettingsPanelState, useSettingsWrite } from "./SettingsPanelProtection.js";
import { useEffect, useState } from "react";
import { formatNumber } from "../lib/format.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, TextInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { BandwidthWeekGrid, DAY_KEYS } from "./BandwidthWeekGrid.js";
import {
  countPainted,
  gridFromWindows,
  MAX_GRID_WINDOWS,
  windowsFromGrid,
  WEEK_ORDER,
  type WeekGrid,
} from "../lib/bandwidth-week-grid.js";

interface BandwidthWindow {
  start: string;
  end: string;
  downloadKiBps: number | null;
  uploadKiBps: number | null;
  /** ST060: weekdays (0 = Sunday); absent = every day */
  days?: number[];
}
interface BandwidthState {
  supported: boolean;
  schedule: { version: 1; windows: BandwidthWindow[] };
  applied: { downloadBytesPerSecond: number | null; uploadBytesPerSecond: number | null } | null;
}
/** Editable window: limits stay text until saved, so invalid input is never silently "unlimited". */
interface DraftWindow {
  start: string;
  end: string;
  download: string;
  upload: string;
  days?: number[];
}
/** ST060: the grid's own draft — one alternative speed for every painted hour. */
interface GridDraft {
  grid: WeekGrid;
  download: string;
  upload: string;
}

/** qBittorrent stores the global limit as a 32-bit int of bytes per second. */
export const MAX_KIBPS = 2_097_151;

/** Empty means no limit; otherwise a whole number of KiB/s within the client's range. */
export function parseKiB(text: string): { ok: true; value: number | null } | { ok: false } {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const value = Number(trimmed);
  return value >= 1 && value <= MAX_KIBPS ? { ok: true, value } : { ok: false };
}

const describe = (value: number | null) =>
  value === null ? "unlimited" : `${Math.round(value / 1024)} KiB/s`;
const toDraft = (window: BandwidthWindow): DraftWindow => ({
  start: window.start,
  end: window.end,
  download: window.downloadKiBps === null ? "" : String(window.downloadKiBps),
  upload: window.uploadKiBps === null ? "" : String(window.uploadKiBps),
  ...(window.days ? { days: window.days } : {}),
});
const dayList = (days: readonly number[]) =>
  WEEK_ORDER.filter((day) => days.includes(day)).map((day) => t(DAY_KEYS[day]!)).join(", ");

/**
 * Bandwidth windows for one download client: limits in KiB/s during each window (server time),
 * unlimited outside. Loaded only when opened; hidden for clients without limit support.
 */
export function ClientBandwidth({
  clientId,
  clientName,
}: {
  clientId: string;
  clientName: string;
}) {
  const qc = useQueryClient();
  const read = useSettingsClientRead(), write = useSettingsWrite(`client:${clientId}`);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<DraftWindow[] | null>(null);
  const [view, setView] = useState<"grid" | "list">("grid");
  const [gridDraft, setGridDraft] = useState<GridDraft | null>(null);
  const key = ["client-bandwidth", clientId, ...(read.scope ?? [null, null]), read.role ?? null];
  const url = `/download-clients/${encodeURIComponent(clientId)}/bandwidth`;
  const state = useQuery({ queryKey: key, enabled: open && read.allowed, queryFn: ({ signal }) => read.read<BandwidthState>(url, signal), retry: false });
  useEffect(() => { if (!open) void qc.cancelQueries({ queryKey: key, exact: true }); }, [open, qc, JSON.stringify(key)]);
  const save = useMutation({
    mutationFn: (windows: BandwidthWindow[]) =>
      write.request(url, { method: "PUT", body: JSON.stringify({ version: 1, windows }) }, (value): value is { schedule: BandwidthState["schedule"] } => matchesBandwidthReceipt(value, windows)),
    onSuccess: () => {
      setDraft(null);
      setGridDraft(null);
      void qc.invalidateQueries({ queryKey: key });
    },
  });
  const savedWindows = state.data?.schedule.windows ?? [];
  const reading = gridFromWindows(savedWindows);
  const gridState: GridDraft | null =
    gridDraft ??
    (reading.ok
      ? {
          grid: reading.grid,
          download: reading.limits
            ? reading.limits.downloadKiBps === null
              ? ""
              : String(reading.limits.downloadKiBps)
            : "1024",
          upload: reading.limits?.uploadKiBps == null ? "" : String(reading.limits.uploadKiBps),
        }
      : null);
  const gridDown = parseKiB(gridState?.download ?? "");
  const gridUp = parseKiB(gridState?.upload ?? "");
  const gridLimits =
    gridDown.ok && gridUp.ok ? { downloadKiBps: gridDown.value, uploadKiBps: gridUp.value } : null;
  const gridPainted = gridState ? countPainted(gridState.grid) : 0;
  const gridWindows = gridState && gridLimits ? windowsFromGrid(gridState.grid, gridLimits) : [];
  const gridNeedsLimit =
    gridPainted > 0 &&
    gridLimits !== null &&
    gridLimits.downloadKiBps === null &&
    gridLimits.uploadKiBps === null;
  const gridTooMany = gridWindows.length > MAX_GRID_WINDOWS;
  const gridDirty =
    gridDraft !== null && JSON.stringify(gridWindows) !== JSON.stringify(savedWindows);
  const gridSaveBlocked = !gridDirty || !gridLimits || gridNeedsLimit || gridTooMany;
  const dirty =
    (draft !== null && JSON.stringify(draft) !== JSON.stringify(savedWindows.map(toDraft))) ||
    gridDirty;
  useSettingsPanelState(`client:${clientId}`, { dirty });
  const windows = draft ?? (state.data?.schedule.windows ?? []).map(toDraft);
  const update = (index: number, patch: Partial<DraftWindow>) =>
    setDraft(windows.map((window, at) => (at === index ? { ...window, ...patch } : window)));
  const parsed = windows.map((window) => ({
    down: parseKiB(window.download),
    up: parseKiB(window.upload),
  }));
  const invalid = parsed.some((entry) => !entry.down.ok || !entry.up.ok);
  const submit = () => {
    if (!draft || invalid) return;
    save.mutate(
      draft.map((window, index) => ({
        start: window.start,
        end: window.end,
        downloadKiBps: (parsed[index]!.down as { value: number | null }).value,
        uploadKiBps: (parsed[index]!.up as { value: number | null }).value,
        ...(window.days ? { days: window.days } : {}),
      }))
    );
  };
  const limitField = (index: number, field: "download" | "upload") => {
    const ok = field === "download" ? parsed[index]!.down.ok : parsed[index]!.up.ok;
    const errorId = `bandwidth-${clientId}-${index}-${field}-error`;
    return (
      <span className="flex flex-col">
        <label className="flex flex-col text-meta text-ink-3">
          {field === "download" ? t("clientBandwidth.downloadKibS") : t("clientBandwidth.uploadKibS")}
          <input
            inputMode="numeric"
            placeholder={t("clientBandwidth.noLimit")}
            value={windows[index]![field]}
            aria-invalid={!ok}
            aria-describedby={ok ? undefined : errorId}
            onChange={(event) => update(index, { [field]: event.target.value })}
            className="min-h-11 w-32 rounded-control border border-rule bg-canvas px-2 text-ui text-ink md:min-h-8"
          />
        </label>
        {!ok && (
          <span id={errorId} className="text-meta text-danger">{t("clientBandwidth.wholeNumber1OrEmpty", { MAX_KIBPS: formatNumber(MAX_KIBPS) })}</span>
        )}
      </span>
    );
  };
  return (
    <details
      className="mt-2 text-ui"
      onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}
    >
      <summary className="flex min-h-11 cursor-pointer items-center text-ink-2 md:min-h-0">{t("clientBandwidth.bandwidthWindows")}</summary>
      {state.isError && (
        <p role="alert" className="text-danger">
          {state.error.message}
        </p>
      )}
      {state.data && !state.data.supported && (
        <p className="text-ink-3">{t("clientBandwidth.thisClientTypeDoesNot")}</p>
      )}
      {state.data?.supported && (
        <fieldset disabled={save.isPending || write.pending || write.uncertain} className="mt-2 space-y-2">
          <p className="text-ink-3">{t("clientBandwidth.limitsApplyDuringEachWindow", { describe: describe(state.data.applied?.downloadBytesPerSecond ?? null), describe2: describe(state.data.applied?.uploadBytesPerSecond ?? null) })}</p>
          <div role="group" aria-label={t("clientBandwidth.viewLabel")} className="flex flex-wrap gap-2">
            <Button variant={view === "grid" ? "primary" : "ghost"} aria-pressed={view === "grid"} disabled={dirty && view !== "grid"} onClick={() => setView("grid")}>{t("clientBandwidth.gridView")}</Button>
            <Button variant={view === "list" ? "primary" : "ghost"} aria-pressed={view === "list"} disabled={dirty && view !== "list"} onClick={() => setView("list")}>{t("clientBandwidth.listView")}</Button>
          </div>
          {view === "grid" && !gridState && (
            <p role="status" className="text-ink-2">
              {t(
                !reading.ok && reading.reason === "mixed-limits"
                  ? "clientBandwidth.gridMixed"
                  : !reading.ok && reading.reason === "no-limit"
                    ? "clientBandwidth.gridNoLimit"
                    : "clientBandwidth.gridHalfHours"
              )}
            </p>
          )}
          {view === "grid" && gridState && (
            <div className="space-y-2">
              <p className="text-ink-3">{t("clientBandwidth.gridHelp")}</p>
              <fieldset className="flex flex-wrap items-end gap-2">
                <legend className="text-meta text-ink-2">{t("clientBandwidth.altSpeed")}</legend>
                {(["download", "upload"] as const).map((field) => {
                  const ok = field === "download" ? gridDown.ok : gridUp.ok;
                  const errorId = `bandwidth-${clientId}-grid-${field}-error`;
                  return (
                    <span key={field} className="flex flex-col">
                      <label className="flex flex-col text-meta text-ink-3">
                        {field === "download" ? t("clientBandwidth.downloadKibS") : t("clientBandwidth.uploadKibS")}
                        <TextInput
                          inputMode="numeric"
                          placeholder={t("clientBandwidth.noLimit")}
                          value={gridState[field]}
                          aria-invalid={!ok}
                          aria-describedby={ok ? undefined : errorId}
                          onChange={(event) => setGridDraft({ ...gridState, [field]: event.target.value })}
                          className="w-32"
                        />
                      </label>
                      {!ok && (
                        <span id={errorId} className="text-meta text-danger">{t("clientBandwidth.wholeNumber1OrEmpty", { MAX_KIBPS: formatNumber(MAX_KIBPS) })}</span>
                      )}
                    </span>
                  );
                })}
              </fieldset>
              <BandwidthWeekGrid
                grid={gridState.grid}
                clientName={clientName}
                disabled={save.isPending || write.pending || write.uncertain}
                onChange={(grid) => setGridDraft({ ...gridState, grid })}
              />
              <p role="status" className="text-ink-2">{t("clientBandwidth.gridSummary", { hours: formatNumber(gridPainted) })}</p>
              {gridNeedsLimit && <p role="alert" className="text-danger">{t("clientBandwidth.gridNeedsLimit")}</p>}
              {gridTooMany && <p role="alert" className="text-danger">{t("clientBandwidth.gridTooMany", { count: formatNumber(gridWindows.length), max: formatNumber(MAX_GRID_WINDOWS) })}</p>}
              <div className="flex flex-wrap gap-2">
                <Button variant="ghost" disabled={gridPainted === 0} onClick={() => setGridDraft({ ...gridState, grid: gridState.grid.map((row) => row.map(() => false)) })}>{t("clientBandwidth.clearGrid")}</Button>
                <DirtyFormActions dirty={gridDirty} revision={JSON.stringify(gridDraft)} busy={save.isPending || write.pending || write.uncertain} label={t("clientBandwidth.saveWindows")} onCancel={() => setGridDraft(null)} className="flex flex-wrap gap-2"><Button disabled={gridSaveBlocked || save.isPending || write.pending || write.uncertain || !write.readReady} onClick={() => save.mutate(gridWindows)}>{t("clientBandwidth.saveWindows")}</Button></DirtyFormActions>
              </div>
            </div>
          )}
          {view === "list" && windows.map((window, index) => (
            <fieldset key={index} className="flex flex-wrap items-end gap-2">
              <legend className="sr-only">{t("clientBandwidth.windowFor", { index: index + 1, clientName })}
              </legend>
              {window.days && <span className="basis-full text-meta text-ink-2">{t("clientBandwidth.days", { days: dayList(window.days) })}</span>}
              <label className="flex flex-col text-meta text-ink-3">{t("clientBandwidth.from")}<input
                  type="time"
                  value={window.start}
                  onChange={(event) => update(index, { start: event.target.value })}
                  className="min-h-11 rounded-control border border-rule bg-canvas px-2 text-ui text-ink md:min-h-8"
                />
              </label>
              <label className="flex flex-col text-meta text-ink-3">{t("clientBandwidth.until")}<input
                  type="time"
                  value={window.end}
                  onChange={(event) => update(index, { end: event.target.value })}
                  className="min-h-11 rounded-control border border-rule bg-canvas px-2 text-ui text-ink md:min-h-8"
                />
              </label>
              {limitField(index, "download")}
              {limitField(index, "upload")}
              <Button
                variant="ghost"
                aria-label={t("clientBandwidth.removeWindow", { index: index + 1 })}
                onClick={() => setDraft(windows.filter((_, at) => at !== index))}
              >{t("clientBandwidth.remove")}</Button>
            </fieldset>
          ))}
          {view === "list" && <div className="flex flex-wrap gap-2">
            <Button
              variant="ghost"
              disabled={windows.length >= MAX_GRID_WINDOWS}
              onClick={() =>
                setDraft([
                  ...windows,
                  { start: "08:00", end: "23:00", download: "1024", upload: "256" },
                ])
              }
            >{t("clientBandwidth.addWindow")}</Button>
            <DirtyFormActions dirty={dirty} revision={JSON.stringify(draft)} busy={save.isPending || write.pending || write.uncertain} label={t("clientBandwidth.saveWindows")} onCancel={() => setDraft(null)} className="flex flex-wrap gap-2"><Button disabled={draft === null || invalid || save.isPending || write.pending || write.uncertain || !write.readReady} onClick={submit}>{t("clientBandwidth.saveWindows")}</Button></DirtyFormActions>
          </div>}
          {save.isError && (
            <p role="alert" className="text-danger">
              {save.error.message}
            </p>
          )}
          {save.isSuccess && draft === null && (
            <p role="status" className="text-ink-2">{t("clientBandwidth.savedTheClientIsUpdated")}</p>
          )}
        </fieldset>
      )}
    </details>
  );
}
