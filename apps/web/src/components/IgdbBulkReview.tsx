import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import {
  BULK_THRESHOLD,
  bulkAcceptable,
  rankCandidates,
  releaseYear,
  type IgdbCandidate,
  type RankedCandidate,
  type UnmatchedGame,
} from "../lib/igdb-review.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, SelectInput, StateChip } from "./ui/index.js";

const PAGE = 10;

interface Proposal {
  ranked: RankedCandidate[];
  chosen: number;
}

type RowState = { kind: "searching" } | { kind: "error"; message: string } | { kind: "accepting" } | { kind: "accepted"; name: string } | { kind: "skipped" };

const message = (error: unknown) => (error instanceof Error ? error.message : t("igdbReview.failed"));

/**
 * OM091 — work through games without an IGDB link: per game the best IGDB proposal with cover,
 * platform, year and confidence, then accept it, choose another, or accept every clear match at or
 * above 90% at once. Searching and accepting reuse the existing guarded per-game artwork routes,
 * so each link is still the same reviewed, fingerprinted apply. Loads when opened.
 */
export function IgdbBulkReview() {
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const [proposals, setProposals] = useState<Map<string, Proposal>>(new Map());
  const [rows, setRows] = useState<Map<string, RowState>>(new Map());
  const [busy, setBusy] = useState(false);
  const status = useQuery({
    queryKey: ["games", "metadata-status"],
    queryFn: () => api<{ configured: boolean }>("/games/metadata/status"),
    enabled: open && admin,
  });
  const list = useQuery({
    queryKey: ["games", "igdb-unmatched", offset],
    queryFn: () => api<{ total: number; games: UnmatchedGame[] }>(`/games/igdb/unmatched?offset=${offset}&limit=${PAGE}`),
    enabled: open && admin,
  });
  if (!admin) return null;
  // The artwork search and apply routes are reviewed Observe exemptions, so Observe does not block this.
  const blocked = busy || status.data?.configured === false;
  const setRow = (id: string, state: RowState | null) =>
    setRows((current) => {
      const next = new Map(current);
      if (state) next.set(id, state);
      else next.delete(id);
      return next;
    });

  const searchAll = async () => {
    setBusy(true);
    for (const game of list.data?.games ?? []) {
      if (!game.searchable || proposals.has(game.id)) continue;
      setRow(game.id, { kind: "searching" });
      try {
        const result = await api<{ candidates: IgdbCandidate[] }>(`/games/${encodeURIComponent(game.id)}/artwork/search`, {
          method: "POST",
          body: JSON.stringify({ query: (game.displayTitle ?? game.title).slice(0, 200) }),
        });
        setProposals((current) => new Map(current).set(game.id, { ranked: rankCandidates(game.displayTitle ?? game.title, result.candidates), chosen: 0 }));
        setRow(game.id, null);
      } catch (error) {
        setRow(game.id, { kind: "error", message: message(error) });
      }
    }
    setBusy(false);
  };

  const accept = async (gameId: string, candidate: IgdbCandidate) => {
    setRow(gameId, { kind: "accepting" });
    try {
      await api(`/games/${encodeURIComponent(gameId)}/artwork`, { method: "POST", body: JSON.stringify({ reviewToken: candidate.reviewToken }) });
      setRow(gameId, { kind: "accepted", name: candidate.name });
      void qc.invalidateQueries({ queryKey: ["game", gameId] });
    } catch (error) {
      setRow(gameId, { kind: "error", message: message(error) });
    }
  };

  const pending = new Map([...proposals].filter(([id]) => !rows.has(id) || rows.get(id)?.kind === "error"));
  const bulk = bulkAcceptable(pending);
  const acceptBulk = async () => {
    setBusy(true);
    for (const item of bulk) await accept(item.gameId, item.candidate);
    setBusy(false);
  };
  const page = (next: number) => {
    setOffset(next);
    setProposals(new Map());
    setRows(new Map());
    void qc.invalidateQueries({ queryKey: ["games", "igdb-unmatched"] });
  };

  const games = list.data?.games ?? [];
  return (
    <details className="border-t border-rule py-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-ui font-semibold">{t("igdbReview.title")}</summary>
      <div className="mt-3 grid gap-3 text-ui">
        <p className="text-meta text-ink-3">{t("igdbReview.intro", { threshold: BULK_THRESHOLD })}</p>
        {status.data?.configured === false && <p className="text-meta text-warning">{t("igdbReview.notConfigured")}</p>}
        {list.isPending && open ? (
          <p role="status" className="text-ink-3">{t("common.loading")}</p>
        ) : list.isError ? (
          <p role="alert" className="text-danger">{t("igdbReview.loadFailed")}</p>
        ) : list.data && list.data.total === 0 ? (
          <p className="text-ink-3">{t("igdbReview.allMatched")}</p>
        ) : list.data ? (
          <>
            <p role="status" className="text-meta text-ink-2">
              {t("igdbReview.count", { from: offset + 1, to: offset + games.length, total: list.data.total })}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void searchAll()} disabled={blocked || games.every((game) => !game.searchable || proposals.has(game.id))}>
                {busy ? t("igdbReview.working") : t("igdbReview.searchAll")}
              </Button>
              <Button variant="primary" onClick={() => void acceptBulk()} disabled={blocked || bulk.length === 0}>
                {t("igdbReview.acceptBulk", { threshold: BULK_THRESHOLD, count: bulk.length })}
              </Button>
            </div>
            <ul className="grid gap-2" aria-label={t("igdbReview.list")}>
              {games.map((game) => {
                const proposal = proposals.get(game.id);
                const chosen = proposal?.ranked[proposal.chosen];
                const row = rows.get(game.id);
                return (
                  <li key={game.id} className="grid gap-2 rounded-control border border-rule p-3 sm:grid-cols-[5rem_1fr]">
                    {chosen ? (
                      <img src={chosen.candidate.posterUrl} alt={t("igdbReview.cover", { name: chosen.candidate.name })} className="aspect-[3/4] w-20 object-cover" loading="lazy" />
                    ) : (
                      <div className="hidden sm:block" />
                    )}
                    <div className="grid min-w-0 gap-1">
                      <p className="font-medium text-ink">
                        <Link to="/games/$id" params={{ id: game.id }} className="hover:underline">{game.displayTitle ?? game.title}</Link>
                        <span className="text-meta text-ink-3"> · {game.platform}</span>
                      </p>
                      {game.blocked === "platform" && <p className="text-meta text-ink-3">{t("igdbReview.noPlatform")}</p>}
                      {game.blocked === "locked" && <p className="text-meta text-ink-3">{t("igdbReview.locked")}</p>}
                      {proposal && proposal.ranked.length === 0 && <p className="text-meta text-ink-3">{t("igdbReview.noCandidates")}</p>}
                      {chosen && (
                        <p className="flex flex-wrap items-center gap-2 text-meta text-ink-2">
                          <span>{t("igdbReview.proposal", { name: chosen.candidate.name, platforms: chosen.candidate.platforms.map((p) => p.name).join(" · "), year: releaseYear(chosen.candidate) ?? "—" })}</span>
                          <StateChip tone={chosen.confidence >= BULK_THRESHOLD ? "success" : chosen.confidence >= 70 ? "warning" : "neutral"}>
                            {t("igdbReview.confidence", { value: chosen.confidence })}
                          </StateChip>
                        </p>
                      )}
                      {proposal && proposal.ranked.length > 1 && row?.kind !== "accepted" && (
                        <FormField label={t("igdbReview.other")} htmlFor={`igdb-choice-${game.id}`}>
                          <SelectInput
                            id={`igdb-choice-${game.id}`}
                            value={String(proposal.chosen)}
                            onChange={(event) => setProposals((current) => new Map(current).set(game.id, { ...proposal, chosen: Number(event.target.value) }))}
                            className="sm:w-auto"
                          >
                            {proposal.ranked.map((option, index) => (
                              <option key={option.candidate.reviewToken} value={index}>
                                {`${option.candidate.name} (${releaseYear(option.candidate) ?? "—"}) · ${option.confidence}%`}
                              </option>
                            ))}
                          </SelectInput>
                        </FormField>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        {chosen && row?.kind !== "accepted" && row?.kind !== "skipped" && (
                          <Button onClick={() => void accept(game.id, chosen.candidate)} disabled={blocked || row?.kind === "accepting"} aria-label={t("igdbReview.acceptNamed", { name: chosen.candidate.name, title: game.displayTitle ?? game.title })}>
                            {t("igdbReview.accept")}
                          </Button>
                        )}
                        {chosen && row?.kind !== "accepted" && row?.kind !== "skipped" && (
                          <Button variant="ghost" onClick={() => setRow(game.id, { kind: "skipped" })}>{t("igdbReview.skip")}</Button>
                        )}
                        {row?.kind === "searching" && <span role="status" className="text-meta text-ink-3">{t("igdbReview.searching")}</span>}
                        {row?.kind === "accepting" && <span role="status" className="text-meta text-ink-3">{t("igdbReview.accepting")}</span>}
                        {row?.kind === "accepted" && <span role="status" className="text-meta text-success">{t("igdbReview.accepted", { name: row.name })}</span>}
                        {row?.kind === "skipped" && <span className="text-meta text-ink-3">{t("igdbReview.skipped")}</span>}
                        {row?.kind === "error" && <span role="alert" className="text-meta text-danger">{row.message}</span>}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="flex flex-wrap gap-2">
              <Button variant="ghost" onClick={() => page(Math.max(0, offset - PAGE))} disabled={offset === 0 || busy}>{t("igdbReview.previous")}</Button>
              <Button variant="ghost" onClick={() => page(offset + PAGE)} disabled={busy || offset + PAGE >= list.data.total}>{t("igdbReview.next")}</Button>
            </div>
          </>
        ) : null}
      </div>
    </details>
  );
}
