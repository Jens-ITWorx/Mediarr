import { readAudiobookAudioFacts } from "../lib/audiobook-audio-facts.js";
import { formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";
export function AudiobookAudioFacts({ facts }: { facts: unknown }) {
  const value = readAudiobookAudioFacts(facts);
  if (!value) return <p className="text-meta text-ink-3">{t("audioFacts.unknown")}</p>;
  const rates = value.bitrateKbps, channels = value.channels.map(count => count === 1 ? t("audioFacts.mono") : count === 2 ? t("audioFacts.stereo") : t("audioFacts.channelsCount", { count: formatNumber(count) })).join(" / ");
  return <div aria-label={t("audioFacts.title")} className="space-y-1 text-meta">
    <p className="text-ink-3">{t(`audioFacts.status.${value.status}`)} · {t("audioFacts.measured", { measured: formatNumber(value.measuredParts), total: formatNumber(value.totalParts) })}</p>
    <p className="text-ink-2">{t("audioFacts.codecs")}: {value.codecs.length ? value.codecs.map(codec => codec.toUpperCase()).join(", ") : t("status.unknown")} · {t("audioFacts.bitrate")}: {rates ? rates.min === rates.max ? t("audioFacts.kbps", { rate: formatNumber(rates.min) }) : t("audioFacts.range", { min: formatNumber(rates.min), max: formatNumber(rates.max) }) : t("status.unknown")} · {t("audioFacts.channels")}: {channels || t("status.unknown")}</p>
    {value.warning === "below_configured_floor" && <p className="font-medium text-warning">{t("audioFacts.low", { count: formatNumber(value.belowFloorParts), floor: formatNumber(value.minimumBitrateKbps) })}</p>}
    <p className="text-ink-3">{t(value.minimumBitrateKbps === 0 ? "audioFacts.warningOff" : "audioFacts.warningScope")}</p>
  </div>;
}
