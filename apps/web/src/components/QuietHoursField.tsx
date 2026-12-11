import { useId } from "react";
import { Button, TextInput, Toggle } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { dayLabel, formatQuietHours, quietHoursSentence, type QuietHours } from "../lib/quiet-hours.js";

/** ST082: quiet hours as two time pickers and weekday chips, with the sentence it means. */
export function QuietHoursField({
  value,
  onChange,
}: {
  value: QuietHours | null;
  onChange: (next: QuietHours | null) => void;
}) {
  const id = useId();
  const toggleDay = (day: number) => {
    if (!value) return;
    const days = value.days.length === 0 ? [1, 2, 3, 4, 5, 6, 7] : value.days;
    const next = days.includes(day) ? days.filter((d) => d !== day) : [...days, day];
    // no day left would mean "never"; keep at least the one that was clicked off
    onChange({ ...value, days: next.length === 0 ? [day] : next.length === 7 ? [] : next });
  };
  const active = (day: number) => !!value && (value.days.length === 0 || value.days.includes(day));
  return (
    <fieldset className="text-meta text-ink-2 sm:col-span-2">
      <legend className="mb-1">{t("quietHours.legend")}</legend>
      <Toggle
        id={`${id}-on`}
        label={t("quietHours.enable")}
        checked={value !== null}
        onChange={(on) => onChange(on ? { start: "23:00", end: "07:00", days: [] } : null)}
      />
      {value && (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5" htmlFor={`${id}-start`}>
              {t("quietHours.from")}
              <TextInput
                id={`${id}-start`}
                type="time"
                value={value.start}
                className="w-28"
                onChange={(e) => e.target.value && onChange({ ...value, start: e.target.value.slice(0, 5) })}
              />
            </label>
            <label className="flex items-center gap-1.5" htmlFor={`${id}-end`}>
              {t("quietHours.to")}
              <TextInput
                id={`${id}-end`}
                type="time"
                value={value.end}
                className="w-28"
                onChange={(e) => e.target.value && onChange({ ...value, end: e.target.value.slice(0, 5) })}
              />
            </label>
          </div>
          <div className="flex flex-wrap gap-1" role="group" aria-label={t("quietHours.days")}>
            {[1, 2, 3, 4, 5, 6, 7].map((day) => (
              <Button
                key={day}
                variant={active(day) ? "primary" : "secondary"}
                aria-pressed={active(day)}
                onClick={() => toggleDay(day)}
              >
                {dayLabel(day)}
              </Button>
            ))}
          </div>
          <p className="text-meta text-ink-3">{quietHoursSentence(formatQuietHours(value))}</p>
        </div>
      )}
    </fieldset>
  );
}
