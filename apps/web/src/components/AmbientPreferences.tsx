import { CONTRAST_CHOICES, MOTION_CHOICES, useContrast, useMotion } from "../lib/ambient.js";
import { t } from "../i18n/messages.js";
import { Button, SelectInput } from "./ui/index.js";

const SELECT = "min-h-11 w-auto min-w-0 px-1.5 text-meta text-ink-2 md:min-h-6";

/** Motion and contrast in the menu's preferences, the only place for them on a phone. */
export function AmbientPreferences() {
  const [motion, setMotion] = useMotion();
  const [contrast, setContrast] = useContrast();
  return (
    <>
      <label className="flex items-center justify-between gap-1.5">
        {t("ambient.motion")}
        <SelectInput
          value={motion}
          onChange={(event) => setMotion(event.target.value === "off" ? "off" : "on")}
          className={SELECT}
        >
          {MOTION_CHOICES.map((choice) => (
            <option key={choice} value={choice}>
              {t(`ambient.motion.${choice}`)}
            </option>
          ))}
        </SelectInput>
      </label>
      <label className="flex items-center justify-between gap-1.5">
        {t("ambient.contrast")}
        <SelectInput
          value={contrast}
          onChange={(event) => setContrast(event.target.value === "high" ? "high" : "normal")}
          className={SELECT}
        >
          {CONTRAST_CHOICES.map((choice) => (
            <option key={choice} value={choice}>
              {t(`ambient.contrast.${choice}`)}
            </option>
          ))}
        </SelectInput>
      </label>
    </>
  );
}

/** The same two switches in the status strip, one press each. */
export function AmbientSwitches() {
  const [motion, setMotion] = useMotion();
  const [contrast, setContrast] = useContrast();
  const className = "shrink-0 px-2 text-ink-3 hover:text-ink md:min-h-7 md:py-0.5";
  return (
    <div className="hidden shrink-0 items-center lg:flex">
      <Button
        variant="ghost"
        aria-pressed={motion === "on"}
        className={className}
        onClick={() => setMotion(motion === "on" ? "off" : "on")}
      >
        {t("ambient.motion")} {t(`ambient.motion.${motion}`)}
      </Button>
      <Button
        variant="ghost"
        aria-pressed={contrast === "high"}
        className={className}
        onClick={() => setContrast(contrast === "high" ? "normal" : "high")}
      >
        {t("ambient.contrast")} {t(`ambient.contrast.${contrast}`)}
      </Button>
    </div>
  );
}
