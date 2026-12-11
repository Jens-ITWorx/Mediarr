import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { mixedReadScope, isCurrentMixedReadScope, useSession } from "../auth.js";
import { ApiRequestError } from "../lib/api.js";
import { audioPreviewPath, fetchAudioPreview, type AudioPreviewTarget } from "../lib/audio-preview.js";
import { t } from "../i18n/messages.js";
import { formatNumber } from "../lib/format.js";
import { Button, SelectInput } from "./ui/index.js";

export function RepresentationAudioPreview({ editionId, representations, readReady }: { editionId: string; representations: { key: string; label: string; detail: { presentParts: number } }[]; readReady: boolean }) {
  const [selected, setSelected] = useState("");
  const options = representations.filter(rep => rep.detail.presentParts > 0 && audioPreviewPath({ kind: "audiobook", editionId, representationId: rep.key }));
  if (!readReady || !options.length) return null;
  const current = options.find(rep => rep.key === selected);
  return <div className="mt-3 flex flex-col items-start gap-2">
    <label className="flex max-w-full flex-col gap-1 text-meta text-ink-3">{t("audioPreview.representation")}
      <SelectInput value={current?.key ?? ""} onChange={event => setSelected(event.target.value)}><option value="">{t("audioPreview.choose")}</option>{options.map(rep => <option key={rep.key} value={rep.key}>{rep.label}</option>)}</SelectInput>
    </label>
    {current && <AudioPreview target={{ kind: "audiobook", editionId, representationId: current.key }} readReady={readReady} />}
  </div>;
}

/** Local inspection only. Playback media stays in this mounted current-actor component. */
export function AudioPreview({ target, readReady }: { target: AudioPreviewTarget; readReady: boolean }) {
  const session = useSession(), scope = mixedReadScope(session.data), qc = useQueryClient(), path = audioPreviewPath(target);
  if (!readReady || !path || !scope || !session.isSuccess || session.fetchStatus !== "idle" || qc.getQueryState(["session"])?.isInvalidated || session.data?.user.role !== "admin" || !isCurrentMixedReadScope(qc, scope)) return null;
  return <CurrentAudioPreview key={JSON.stringify([path, ...scope, session.data.user.role])} target={target} scope={scope} />;
}
function CurrentAudioPreview({ target, scope }: { target: AudioPreviewTarget; scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), controller = useRef<AbortController | null>(null), objectUrl = useRef<string | null>(null), player = useRef<HTMLAudioElement>(null), alive = useRef(true);
  const [pending, setPending] = useState(false), [notice, setNotice] = useState<string | null>(null), [preview, setPreview] = useState<{ url: string; duration: number; sourceDuration: number | null } | null>(null);
  const current = () => alive.current && isCurrentMixedReadScope(qc, scope) && qc.getQueryState(["session"])?.fetchStatus === "idle" && !qc.getQueryState(["session"])?.isInvalidated && qc.getQueryData<{ user?: { role?: string } }>(["session"])?.user?.role === "admin";
  const release = () => { player.current?.pause(); if (player.current) { player.current.removeAttribute("src"); player.current.load(); } if (objectUrl.current) URL.revokeObjectURL(objectUrl.current); objectUrl.current = null; };
  useEffect(() => { alive.current = true; return () => { alive.current = false; controller.current?.abort(); release(); }; }, []);
  const load = async () => {
    if (!current() || controller.current) return;
    release(); setPreview(null); setNotice(null); setPending(true);
    const abort = new AbortController(); controller.current = abort;
    const timeout = setTimeout(() => abort.abort(), 30_000);
    try {
      const result = await fetchAudioPreview(target, abort.signal); abort.signal.throwIfAborted();
      if (!current()) return;
      const url = URL.createObjectURL(result.blob); objectUrl.current = url;
      setPreview({ url, duration: result.durationSeconds, sourceDuration: result.sourceDurationSeconds });
    } catch (error) {
      if (current()) setNotice(error instanceof ApiRequestError ? error.message : t("audioPreview.failed"));
      if (error instanceof ApiRequestError && [401, 403].includes(error.status)) {
        release(); setPreview(null);
        await qc.invalidateQueries({ queryKey: ["session"] });
      }
    } finally { clearTimeout(timeout); controller.current = null; if (current()) setPending(false); }
  };
  return <div className="flex flex-col items-start gap-2">
    <Button variant="ghost" disabled={!current() || pending} onClick={() => void load()}>{t(pending ? "audioPreview.loading" : preview ? "audioPreview.again" : "audioPreview.open")}</Button>
    <p className="text-meta text-ink-3">{t(target.kind === "audiobook" ? "audioPreview.firstPart" : "audioPreview.explanation")}</p>
    {notice && <p role="status" className="text-meta text-warning">{notice}</p>}
    {preview && current() && <>
      <audio ref={player} controls autoPlay preload="auto" src={preview.url} aria-label={t("audioPreview.player")} onError={() => setNotice(t("audioPreview.failed"))} className="max-w-full" />
      <p className="text-meta text-ink-3">{t("audioPreview.duration", { seconds: formatNumber(Math.round(preview.duration * 10) / 10) })}{preview.sourceDuration === null ? "" : ` · ${t("audioPreview.sourceDuration", { seconds: formatNumber(Math.round(preview.sourceDuration * 10) / 10) })}`}</p>
      <Button variant="ghost" onClick={() => { release(); setPreview(null); setNotice(null); }}>{t("audioPreview.close")}</Button>
    </>}
  </div>;
}
