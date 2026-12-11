import { useState } from "react";
import { t } from "../i18n/messages.js";
import { clearSamples, rateVital, readSamples, summarizeVitals, type VitalMetric } from "../lib/device-vitals.js";
import { formatNumber } from "../lib/format.js";
import { Button, StateChip, type StateTone } from "./ui/index.js";

const TONE = { good: "success", "needs-improvement": "warning", poor: "danger" } as const satisfies Record<string, StateTone>;

/** MA045: what THIS device measured per route (p75), kept only in this browser. */
export function DeviceSpeedPanel() {
  const [rows, setRows] = useState(() => summarizeVitals(readSamples()));
  const cell = (metric: VitalMetric, value: number | null) =>
    value === null ? (
      <span className="text-ink-3">{t("deviceSpeed.notMeasured")}</span>
    ) : (
      <StateChip tone={TONE[rateVital(metric, value)]}>{t("deviceSpeed.ms", { ms: formatNumber(value) })}</StateChip>
    );
  return (
    <div className="mt-3 rounded-panel border border-rule bg-raised p-4">
      <p className="text-ui font-medium text-ink">{t("deviceSpeed.title")}</p>
      <p className="mt-1 max-w-3xl text-meta leading-relaxed text-ink-3">{t("deviceSpeed.hint")}</p>
      {rows.length === 0 ? (
        <p className="mt-3 text-meta text-ink-3">{t("deviceSpeed.none")}</p>
      ) : (
        <div className="mt-3 overflow-x-auto rounded-control focus-visible:outline focus-visible:outline-2 focus-visible:outline-info" tabIndex={0} role="region" aria-label={t("deviceSpeed.title")}>
          <table className="w-full min-w-[420px] border-collapse text-meta">
            <thead>
              <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                <th className="py-1.5 pr-3 font-medium">{t("deviceSpeed.route")}</th>
                <th className="py-1.5 pr-3 font-medium">{t("deviceSpeed.lcp")}</th>
                <th className="py-1.5 pr-3 font-medium">{t("deviceSpeed.inp")}</th>
                <th className="py-1.5 text-right font-medium">{t("deviceSpeed.samples")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 20).map((row) => (
                <tr key={row.route} className="border-b border-rule last:border-b-0">
                  <td className="break-all py-1.5 pr-3 text-ink-2">{row.route}</td>
                  <td className="py-1.5 pr-3">{cell("lcp", row.lcp)}</td>
                  <td className="py-1.5 pr-3">{cell("inp", row.inp)}</td>
                  <td className="py-1.5 text-right text-ink-3">{formatNumber(row.samples)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rows.length > 0 && (
        <Button
          variant="ghost"
          className="mt-2"
          onClick={() => {
            clearSamples();
            setRows([]);
          }}
        >
          {t("deviceSpeed.clear")}
        </Button>
      )}
    </div>
  );
}
