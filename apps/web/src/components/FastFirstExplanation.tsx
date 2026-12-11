import { t } from "../i18n/messages.js";
import { fastFirstQuality, fastFirstVerdict, type QualityOrder } from "../lib/library-insights.js";
import { qualityLabel } from "../lib/quality-label.js";
import { Button } from "./ui/index.js";

/**
 * FE023 — "fast first, better later" explained on the profile itself. It reads the profile's own
 * allowed qualities, stop quality and upgrade switch; the optional button only edits the visible
 * draft, so nothing changes until the operator saves through the normal profile route.
 */
export function FastFirstExplanation({
  allowed,
  cutoff,
  upgradesAllowed,
  qualities,
  onSetUp,
}: {
  allowed: readonly string[];
  cutoff: string | null;
  upgradesAllowed: boolean;
  qualities: readonly QualityOrder[];
  /** absent when there is no editable draft */
  onSetUp?: (() => void) | undefined;
}) {
  const verdict = fastFirstVerdict({ allowed, cutoff, upgradesAllowed }, qualities);
  const label = (name: string) => qualityLabel(name) || name;
  const fast = fastFirstQuality(cutoff, qualities);
  return (
    <section
      aria-labelledby="fast-first-heading"
      className="mt-3 rounded-control border border-rule bg-interactive p-3"
    >
      <h3 id="fast-first-heading" className="text-meta font-medium">
        {t("fastFirst.title")}
      </h3>
      <p className="mt-1 text-meta text-ink-2">
        {verdict.kind === "fastFirst"
          ? t("fastFirst.active", { lowest: label(verdict.lowest), cutoff: label(verdict.cutoff) })
          : verdict.kind === "waits"
            ? t("fastFirst.waits", { cutoff: label(verdict.cutoff) })
            : verdict.kind === "noUpgrades"
              ? t("fastFirst.noUpgrades", { cutoff: label(verdict.cutoff) })
              : t("fastFirst.unknown")}
      </p>
      <p className="mt-1 text-meta text-ink-3">{t("fastFirst.timing")}</p>
      {verdict.kind !== "fastFirst" && verdict.kind !== "unknown" && fast && onSetUp ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button onClick={onSetUp}>{t("fastFirst.apply")}</Button>
          <span className="text-meta text-ink-3">
            {t("fastFirst.applyHint", { quality: label(fast) })}
          </span>
        </div>
      ) : null}
    </section>
  );
}
