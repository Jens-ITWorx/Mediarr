import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDate } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { gameWishlistId, readWishlistCandidates, readWishlistPage, readWishlistPlatforms } from "../lib/game-wishlist.js";
import { t } from "../i18n/messages.js";
import { ChoiceInput, Button, FormField, QueryErrorState, SelectInput, StateChip, TextInput } from "./ui/index.js";

export function GameWishlist() {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  if (!scope || !role) return null;
  return <ScopedGameWishlist key={JSON.stringify([...scope, role])} scope={scope} role={role} />;
}
function ScopedGameWishlist({ scope, role }: { scope: readonly [string, boolean]; role: string }) {
  const base = useId(), qc = useQueryClient(), mode = useObserveMode({ enabled: role === "admin" });
  const [open, setOpen] = useState(false), [platform, setPlatform] = useState(""), [term, setTerm] = useState(""), [selected, setSelected] = useState(""), [offset, setOffset] = useState(0);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const list = useQuery({ queryKey: ["game-wishlist", ...scope, role, offset], enabled: open, retry: false, gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("gameWishlist.invalid"));
      const result = readWishlistPage(await api<unknown>(`/games/wishlist?limit=25&offset=${offset}`, { signal }));
      signal.throwIfAborted(); if (!current() || !result) throw new Error(t("gameWishlist.invalid")); return result;
    },
  });
  const platforms = useQuery({ queryKey: ["game-wishlist-platforms", ...scope, role], enabled: open && role === "admin", retry: false, gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("gameWishlist.invalid"));
      const result = readWishlistPlatforms(await api<unknown>("/games/wishlist/platforms", { signal }));
      signal.throwIfAborted(); if (!current() || !result) throw new Error(t("gameWishlist.invalid")); return result;
    },
  });
  const search = useMutation({ mutationFn: async () => {
    if (!current() || role !== "admin" || !platforms.isSuccess || platforms.isFetching || !platforms.data.some(row => row.id === platform) || !term.trim()) throw new Error(t("gameWishlist.failed"));
    const result = readWishlistCandidates(await api<unknown>("/games/wishlist/search", { method: "POST", body: JSON.stringify({ platformId: platform, query: term.trim() }) }));
    if (!current() || !result) throw new Error(t("gameWishlist.invalid")); return result;
  } });
  const canWrite = role === "admin" && mode.mutationsAllowed && list.isSuccess && !list.isFetching;
  const refresh = () => { if (current()) { void qc.invalidateQueries({ queryKey: ["game-wishlist"] }); void qc.invalidateQueries({ queryKey: ["games"] }); void qc.invalidateQueries({ queryKey: ["wanted"] }); void qc.invalidateQueries({ queryKey: ["game-wishlist-platforms"] }); } };
  const add = useMutation({ mutationFn: async () => {
    if (!current() || !canWrite || !search.isSuccess || !search.data.some(row => row.reviewToken === selected)) throw new Error(t("gameWishlist.failed"));
    const result = await api<{ id: unknown; acquisitionSupported: unknown }>("/games/wishlist", { method: "POST", body: JSON.stringify({ reviewToken: selected }) });
    if (!current() || !gameWishlistId(result.id) || result.acquisitionSupported !== false) throw new Error(t("gameWishlist.invalid")); return result.id;
  }, onSuccess: () => { setSelected(""); search.reset(); refresh(); } });
  const monitor = useMutation({ mutationFn: async ({ id, monitored }: { id: string; monitored: boolean }) => {
    if (!current() || !canWrite || !list.data?.games.some(row => row.id === id)) throw new Error(t("gameWishlist.failed"));
    const result = await api<{ id: string; monitored: boolean; acquisitionSupported: boolean }>(`/games/${encodeURIComponent(id)}/monitor`, { method: "PUT", body: JSON.stringify({ monitored }) });
    if (!current() || result.id !== id || result.monitored !== monitored || result.acquisitionSupported !== false) throw new Error(t("gameWishlist.invalid"));
  }, onSettled: refresh });
  const busy = search.isPending || add.isPending || monitor.isPending;
  const resetReview = () => { setSelected(""); search.reset(); add.reset(); };
  return <details className="mt-2 rounded-panel border border-rule p-3 text-meta" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-ui font-medium text-ink">{t("gameWishlist.title")}</summary>
    <p className="mt-2 text-ink-3">{t("gameWishlist.intro")}</p>
    <p className="mt-1 text-ink-3">{t("gameWishlist.noAcquisition")}</p>
    <Link to="/wanted" search={{ domain: "game", state: "missing" }} className="mt-2 inline-block text-accent underline">{t("gameWishlist.openWanted")}</Link>
    {role === "admin" && <>
      {platforms.isError && <QueryErrorState error={platforms.error} onRetry={() => void platforms.refetch()} code="WISHLIST-PLATFORMS" />}
      {open && platforms.isFetching && <p role="status">{t("common.loading")}</p>}
      <form className="mt-3 flex flex-wrap items-end gap-3" onSubmit={event => { event.preventDefault(); if (!busy) { add.reset(); setSelected(""); search.mutate(); } }}>
        <FormField label={t("gameWishlist.platform")} htmlFor={`${base}-platform`}><SelectInput id={`${base}-platform`} value={platform} disabled={busy || !platforms.isSuccess || platforms.isFetching} onChange={event => { setPlatform(event.target.value); resetReview(); }}><option value="">{t("gameWishlist.choosePlatform")}</option>{platforms.isSuccess && !platforms.isFetching && platforms.data.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</SelectInput></FormField>
        <FormField label={t("gameWishlist.query")} htmlFor={`${base}-query`}><TextInput id={`${base}-query`} value={term} maxLength={200} disabled={busy} onChange={event => { setTerm(event.target.value); resetReview(); }} /></FormField>
        <Button type="submit" disabled={busy || !platform || !term.trim() || !platforms.isSuccess || platforms.isFetching}>{t(search.isPending ? "gameWishlist.searching" : "gameWishlist.search")}</Button>
      </form>
      {platforms.isSuccess && platforms.data.length === 0 && <p className="mt-2">{t("gameWishlist.noPlatforms")}</p>}
      {search.isError && <p role="alert" className="mt-2 text-danger">{t("gameWishlist.searchFailed")}</p>}
      {search.isSuccess && search.data.length === 0 && <p role="status" className="mt-2">{t("gameWishlist.noMatches")}</p>}
      {search.isSuccess && search.data.length > 0 && <fieldset className="mt-3 grid gap-2" disabled={busy}><legend className="mb-2 font-medium">{t("gameWishlist.review")}</legend>{search.data.map(candidate => <label key={candidate.reviewToken} className="flex min-w-0 items-start gap-2 border-b border-rule py-2"><ChoiceInput type="radio" name={`${base}-candidate`} value={candidate.reviewToken} checked={selected === candidate.reviewToken} onChange={() => setSelected(candidate.reviewToken)} /><span className="min-w-0 break-words"><span className="block text-ui font-medium">{candidate.title}</span><span className="block">{candidate.platforms.map(row => row.name).join(", ")}</span><span className="block">{candidate.info.releaseDate ? t("gameWishlist.releaseDate", { date: formatDate(candidate.info.releaseDate) }) : t("gameWishlist.releaseUnknown")}</span>{candidate.info.summary && <span className="mt-1 block text-ink-3">{candidate.info.summary}</span>}</span></label>)}<div><Button disabled={!canWrite || !selected || busy} onClick={() => add.mutate()}>{t(add.isPending ? "gameWishlist.adding" : "gameWishlist.add")}</Button></div></fieldset>}
      {add.isError && <p role="alert" className="mt-2 text-danger">{t("gameWishlist.addFailed")}</p>}
      {add.isSuccess && <p role="status" className="mt-2">{t("gameWishlist.added")} <Link to="/games/$id" params={{ id: add.data }} className="text-accent underline">{t("gameWishlist.openGame")}</Link></p>}
    </>}
    {list.isFetching ? <p role="status" className="mt-3">{t("common.loading")}</p> : list.isError ? <QueryErrorState error={list.error} onRetry={() => void list.refetch()} code="GAME-WISHLIST" /> : list.isSuccess ? <>
      {list.data.games.length === 0 ? <p className="mt-3">{t("gameWishlist.empty")}</p> : <ul className="mt-3 divide-y divide-rule">{list.data.games.map(game => <li key={game.id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-3"><span className="min-w-0 break-words"><Link to="/games/$id" params={{ id: game.id }} className="text-ui font-medium text-accent underline">{game.title}</Link><span className="mt-1 block">{game.platform} · {game.releaseDate ? t("gameWishlist.releaseDate", { date: formatDate(game.releaseDate) }) : t("gameWishlist.releaseUnknown")}</span><StateChip tone={game.monitored ? "wanted" : "neutral"}>{t(game.monitored ? "gameWishlist.following" : "gameWishlist.notFollowing")}</StateChip></span>{role === "admin" && <Button disabled={!canWrite || busy} onClick={() => monitor.mutate({ id: game.id, monitored: !game.monitored })}>{t(monitor.isPending && monitor.variables?.id === game.id ? "gameWishlist.updating" : game.monitored ? "gameWishlist.unfollow" : "gameWishlist.follow")}</Button>}</li>)}</ul>}
      <div className="mt-2 flex flex-wrap gap-2"><Button variant="ghost" disabled={offset === 0 || list.isFetching || busy} onClick={() => setOffset(value => Math.max(0, value - 25))}>{t("common.previous")}</Button><Button variant="ghost" disabled={!list.data.hasMore || list.isFetching || busy} onClick={() => setOffset(value => value + 25)}>{t("common.next")}</Button></div>
    </> : null}
    {monitor.isError && <p role="alert" className="mt-2 text-danger">{t("gameWishlist.monitorFailed")}</p>}
  </details>;
}
