import { useState } from "react";
import { t } from "../i18n/messages.js";
import { readGameScreenshots } from "../lib/game-screenshots.js";
import { Button } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";

export function GameScreenshots({ value, title }: { value: unknown; title: string }) {
  const screenshots = readGameScreenshots(value), [selected, setSelected] = useState<string | null>(null), [failed, setFailed] = useState(false), [retry, setRetry] = useState(0);
  const index = screenshots.findIndex(x => x.fullUrl === selected), active = screenshots[index];
  if (!screenshots.length) return null;
  return <section className="mt-5" aria-labelledby="game-screenshots-heading">
    <h2 id="game-screenshots-heading" className="text-title font-semibold">{t("gameScreenshots.heading")}</h2>
    <p className="mt-1 text-meta text-ink-3">{t("gameScreenshots.source")}</p>
    <div className="mt-2 flex flex-wrap gap-2">
      {screenshots.map((screenshot, number) => <Button key={screenshot.fullUrl} variant="ghost" className="!p-0" aria-haspopup="dialog" aria-label={t("gameScreenshots.open", { number: number + 1, title })} onClick={() => { setSelected(screenshot.fullUrl); setFailed(false); setRetry(0); }}>
        <img src={screenshot.thumbnailUrl} alt={t("gameScreenshots.title", { number: number + 1, title })} loading="lazy" decoding="async" width={228} height={128} className="aspect-video h-28 max-w-full rounded-control object-contain" />
      </Button>)}
    </div>
    <WorkspaceDialog open={!!active} onClose={() => setSelected(null)} title={t("gameScreenshots.title", { number: index + 1, title })} description={t("gameScreenshots.source")} width="2xl">
      {active && (failed ? <div role="status"><p className="text-meta text-warning">{t("gameScreenshots.failed")}</p><Button variant="ghost" onClick={() => { setFailed(false); setRetry(x => x + 1); }}>{t("gameScreenshots.retry")}</Button></div> : <img key={`${active.fullUrl}:${retry}`} src={active.fullUrl} alt={t("gameScreenshots.title", { number: index + 1, title })} decoding="async" onError={() => setFailed(true)} className="mx-auto max-h-[70vh] w-auto max-w-full rounded-control object-contain" />)}
    </WorkspaceDialog>
  </section>;
}
