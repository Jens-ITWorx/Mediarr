import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { t, type MessageKey } from "../i18n/messages.js";
import { paintRange, WEEK_ORDER, type WeekGrid } from "../lib/bandwidth-week-grid.js";

export const DAY_KEYS: readonly MessageKey[] = [
  "clientBandwidth.day0",
  "clientBandwidth.day1",
  "clientBandwidth.day2",
  "clientBandwidth.day3",
  "clientBandwidth.day4",
  "clientBandwidth.day5",
  "clientBandwidth.day6",
];
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const label = (hour: number) => `${String(hour % 24).padStart(2, "0")}:00`;

/**
 * ST060: 7 days × 24 hours. Drag over cells to paint them with the opposite of the first cell;
 * from the keyboard, arrow keys move between hours and Space or Enter switches one hour.
 */
export function BandwidthWeekGrid({
  grid,
  onChange,
  clientName,
  disabled,
}: {
  grid: WeekGrid;
  onChange: (next: WeekGrid) => void;
  clientName: string;
  disabled?: boolean;
}) {
  const [focus, setFocus] = useState({ row: 0, hour: 18 });
  const drag = useRef<{ base: WeekGrid; anchor: { day: number; hour: number }; value: boolean } | null>(null);
  const cells = useRef(new Map<string, HTMLTableCellElement>());
  useEffect(() => {
    const stop = () => {
      drag.current = null;
    };
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    return () => {
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, []);
  const move = (row: number, hour: number) => {
    const next = { row: Math.max(0, Math.min(6, row)), hour: Math.max(0, Math.min(23, hour)) };
    setFocus(next);
    cells.current.get(`${next.row}:${next.hour}`)?.focus();
  };
  const onKey = (event: KeyboardEvent, row: number, hour: number) => {
    const day = WEEK_ORDER[row]!;
    if (event.key === "ArrowRight") move(row, hour + 1);
    else if (event.key === "ArrowLeft") move(row, hour - 1);
    else if (event.key === "ArrowDown") move(row + 1, hour);
    else if (event.key === "ArrowUp") move(row - 1, hour);
    else if (event.key === "Home") move(row, 0);
    else if (event.key === "End") move(row, 23);
    else if ((event.key === " " || event.key === "Enter") && !disabled)
      onChange(paintRange(grid, { day, hour }, { day, hour }, !grid[day]![hour]));
    else return;
    event.preventDefault();
  };
  return (
    <div className="max-w-full overflow-x-auto">
      <table
        role="grid"
        aria-label={t("clientBandwidth.gridLabel", { clientName })}
        aria-disabled={disabled || undefined}
        className="border-separate border-spacing-0.5 select-none text-meta text-ink-3"
      >
        <thead>
          <tr>
            <td />
            {HOURS.map((hour) => (
              <th key={hour} scope="col" className="w-5 min-w-5 font-normal">
                {hour % 3 === 0 ? String(hour).padStart(2, "0") : <span className="sr-only">{label(hour)}</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {WEEK_ORDER.map((day, row) => (
            <tr key={day}>
              <th scope="row" className="pr-1 text-left font-normal">
                {t(DAY_KEYS[day]!)}
              </th>
              {HOURS.map((hour) => {
                const on = grid[day]![hour]!;
                return (
                  <td
                    key={hour}
                    ref={(node) => {
                      if (node) cells.current.set(`${row}:${hour}`, node);
                      else cells.current.delete(`${row}:${hour}`);
                    }}
                    role="gridcell"
                    aria-selected={on}
                    aria-label={t("clientBandwidth.gridCell", {
                      day: t(DAY_KEYS[day]!),
                      from: label(hour),
                      to: label(hour + 1),
                      state: on ? t("clientBandwidth.gridLimited") : t("clientBandwidth.gridUnlimited"),
                    })}
                    tabIndex={focus.row === row && focus.hour === hour ? 0 : -1}
                    onKeyDown={(event) => onKey(event, row, hour)}
                    onFocus={() => setFocus({ row, hour })}
                    onPointerDown={(event) => {
                      if (disabled || event.button !== 0) return;
                      event.preventDefault();
                      (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
                      drag.current = { base: grid, anchor: { day, hour }, value: !on };
                      setFocus({ row, hour });
                      onChange(paintRange(grid, { day, hour }, { day, hour }, !on));
                    }}
                    onPointerEnter={() => {
                      const active = drag.current;
                      if (!active || disabled) return;
                      onChange(paintRange(active.base, active.anchor, { day, hour }, active.value));
                    }}
                    className={`h-6 w-5 min-w-5 cursor-pointer touch-none rounded-sm border border-rule focus-visible:outline focus-visible:outline-2 focus-visible:outline-info ${
                      on ? "bg-info" : "bg-canvas"
                    } ${disabled ? "cursor-not-allowed opacity-60" : ""}`}
                  />
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
