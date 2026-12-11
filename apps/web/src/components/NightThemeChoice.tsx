import { useState } from "react";
import { t } from "../i18n/messages.js";
import { NIGHT_THEMES, readNightTheme, setNightTheme, type NightTheme } from "../lib/night-theme.js";
import { SelectInput } from "./ui/index.js";

/** VI099: graphite or true black for the dark appearance, remembered per browser. */
export function NightThemeChoice() {
  const [theme, setTheme] = useState<NightTheme>(() => readNightTheme());
  return (
    <label className="flex items-center justify-between gap-1.5">
      {t("shell.nightTheme")}
      <SelectInput
        value={theme}
        onChange={(event) => {
          const next = event.target.value as NightTheme;
          setTheme(next);
          setNightTheme(next);
        }}
        className="min-h-11 w-auto min-w-0 px-1.5 text-meta text-ink-2 md:min-h-6"
      >
        {NIGHT_THEMES.map((choice) => (
          <option key={choice} value={choice}>
            {t(`shell.nightTheme.${choice}`)}
          </option>
        ))}
      </SelectInput>
    </label>
  );
}
