import { useState } from "react";
import { intlLocale, readUiLocale } from "../i18n/locale.js";
import { t } from "../i18n/messages.js";
import {
  COMMON_TIME_ZONES,
  previewDateTime,
  readTimePreferences,
  setTimePreferences,
  type ClockStyle,
  type TimePreferences,
} from "../lib/time-preferences.js";
import { Button, SelectInput } from "./ui/index.js";

const CLOCKS: readonly ClockStyle[] = ["auto", "24h", "12h"];

/** ST123: time zone and clock style for this browser, with a live preview before applying. */
export function TimePreferencesPanel() {
  const [saved] = useState<TimePreferences>(readTimePreferences);
  const [draft, setDraft] = useState<TimePreferences>(saved);
  const zones: string[] = [...COMMON_TIME_ZONES];
  if (saved.timeZone && !zones.includes(saved.timeZone)) zones.unshift(saved.timeZone);
  const changed = draft.timeZone !== saved.timeZone || draft.clock !== saved.clock;
  const locale = readUiLocale() === "nl" ? intlLocale("nl") : undefined;
  return (
    <div className="mt-3 rounded-panel border border-rule bg-raised p-4">
      <p className="text-ui font-medium text-ink">{t("timePreferences.title")}</p>
      <p className="mt-1 text-meta text-ink-3">{t("timePreferences.hint")}</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-meta text-ink-2">
          {t("timePreferences.zone")}
          <SelectInput
            value={draft.timeZone ?? ""}
            onChange={(event) => setDraft({ ...draft, timeZone: event.target.value || null })}
          >
            <option value="">{t("timePreferences.zoneBrowser")}</option>
            {zones.map((zone) => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </SelectInput>
        </label>
        <label className="grid gap-1 text-meta text-ink-2">
          {t("timePreferences.clock")}
          <SelectInput
            value={draft.clock}
            onChange={(event) => setDraft({ ...draft, clock: event.target.value as ClockStyle })}
          >
            {CLOCKS.map((clock) => (
              <option key={clock} value={clock}>
                {t(`timePreferences.clock.${clock}`)}
              </option>
            ))}
          </SelectInput>
        </label>
      </div>
      <p className="mt-3 text-meta text-ink-2" aria-live="polite">
        {t("timePreferences.preview", { value: previewDateTime(new Date(), draft, locale ?? navigator.language) })}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="primary" disabled={!changed} onClick={() => setTimePreferences(draft)}>
          {t("timePreferences.apply")}
        </Button>
        {changed && (
          <Button variant="ghost" onClick={() => setDraft(saved)}>
            {t("policyExperience.discard")}
          </Button>
        )}
      </div>
    </div>
  );
}
