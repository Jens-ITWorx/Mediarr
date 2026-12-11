import { QueryErrorState } from "./ui/index.js";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { formatBytes, formatNumber } from "../lib/format.js";
import { bitrateLabel } from "../lib/file-spec.js";
import {
  albumDuplicatePairs,
  keepProposal,
  type AlbumDuplicatePair,
  type DuplicateRelease,
} from "../lib/music-album-duplicates.js";
import { t } from "../i18n/messages.js";
import { Button, StateChip } from "./ui/index.js";

interface Side {
  albumId: string;
  artistId: string;
  artistName: string;
  title: string;
  albumType: string;
  releaseYear: number | null;
  trackCount: number;
  fileCount: number;
  totalBytes: number;
  formats: { format: string; count: number }[];
  averageBitrate: { bps: number; estimated: boolean; files: number } | null;
  sampleRate: number | null;
  bitsPerSample: number | null;
  folders: { path: string; files: number }[];
  foldersTruncated: boolean;
}
interface Comparison {
  left: Side;
  right: Side;
  sharedRecordings: number;
}

function SideColumn({ side, keep, heading }: { side: Side; keep: boolean; heading: string }) {
  return (
    <section aria-label={heading} className={`min-w-0 rounded-control border p-2 ${keep ? "border-success/50" : "border-rule"}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Link to="/music/artists/$id" params={{ id: side.artistId }} className="min-w-0 break-words font-medium underline">
          {side.title}
        </Link>
        {keep && <StateChip tone="success">{t("albumDuplicates.proposeKeep")}</StateChip>}
      </div>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-meta">
        <dt className="text-ink-3">{t("albumDuplicates.type")}</dt>
        <dd>{side.albumType}{side.releaseYear ? ` · ${side.releaseYear}` : ""}</dd>
        <dt className="text-ink-3">{t("albumDuplicates.format")}</dt>
        <dd>{side.formats.length ? side.formats.map((entry) => `${entry.format.toUpperCase()} ×${entry.count}`).join(", ") : "—"}</dd>
        <dt className="text-ink-3">{t("albumDuplicates.bitrate")}</dt>
        <dd>
          {side.averageBitrate ? bitrateLabel(side.averageBitrate, formatNumber) : t("albumDuplicates.unknown")}
          {side.sampleRate ? ` · ${formatNumber(side.sampleRate / 1000)} kHz` : ""}
          {side.bitsPerSample ? ` · ${side.bitsPerSample}-bit` : ""}
        </dd>
        <dt className="text-ink-3">{t("albumDuplicates.tracks")}</dt>
        <dd>{t("albumDuplicates.filesOfTracks", { files: side.fileCount, tracks: side.trackCount })}</dd>
        <dt className="text-ink-3">{t("albumDuplicates.size")}</dt>
        <dd>{formatBytes(side.totalBytes)}</dd>
        <dt className="text-ink-3">{t("albumDuplicates.path")}</dt>
        <dd className="min-w-0">
          {side.folders.length === 0 ? "—" : (
            <ul>
              {side.folders.map((folder) => (
                <li key={folder.path} className="[overflow-wrap:anywhere]">{folder.path || "—"} <span className="text-ink-3">({folder.files})</span></li>
              ))}
              {side.foldersTruncated && <li className="text-ink-3">{t("albumDuplicates.moreFolders")}</li>}
            </ul>
          )}
        </dd>
      </dl>
    </section>
  );
}

function PairComparison({ pair }: { pair: AlbumDuplicatePair }) {
  const query = useQuery({
    queryKey: ["music-album-compare", pair.left.albumId, pair.right.albumId],
    queryFn: () => api<Comparison>(`/music/albums/${pair.left.albumId}/compare/${pair.right.albumId}`),
  });
  if (query.isPending) return <p role="status" className="text-meta text-ink-3">{t("albumDuplicates.loading")}</p>;
  if (query.isError) return <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const { left, right, sharedRecordings } = query.data;
  const proposal = keepProposal(left, right);
  return (
    <div className="mt-2 grid gap-2">
      <p className="text-meta text-ink-2">
        {t("albumDuplicates.shared", { count: sharedRecordings })}{" "}
        {proposal
          ? t(`albumDuplicates.reason.${proposal.reason}`, { title: (proposal.keep === "left" ? left : right).title })
          : t("albumDuplicates.noProposal")}
      </p>
      <div className="grid gap-2 md:grid-cols-2">
        <SideColumn side={left} keep={proposal?.keep === "left"} heading={t("albumDuplicates.left", { title: left.title })} />
        <SideColumn side={right} keep={proposal?.keep === "right"} heading={t("albumDuplicates.right", { title: right.title })} />
      </div>
      <p className="text-meta text-ink-3">{t("albumDuplicates.readOnly")}</p>
    </div>
  );
}

/** OM006: the duplicate recordings folded into album pairs, each comparable side by side. */
export function MusicAlbumDuplicateCompare({
  groups,
}: {
  groups: { artistName: string; releases: DuplicateRelease[] }[];
}) {
  const pairs = albumDuplicatePairs(groups);
  const [open, setOpen] = useState<string | null>(null);
  if (pairs.length === 0) return null;
  return (
    <section aria-label={t("albumDuplicates.heading")} className="grid gap-2">
      <h3 className="text-ui font-semibold">{t("albumDuplicates.heading")}</h3>
      <ul className="grid gap-2">
        {pairs.slice(0, 100).map((pair) => (
          <li key={pair.key} className="min-w-0 rounded-control border border-rule p-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 break-words text-meta">
                <span className="font-medium">{pair.artistName}</span> — {pair.left.albumTitle} ↔ {pair.right.albumTitle}{" "}
                <span className="text-ink-3">{t("albumDuplicates.sharedShort", { count: pair.shared })}</span>
              </p>
              <Button
                variant="secondary"
                aria-expanded={open === pair.key}
                onClick={() => setOpen(open === pair.key ? null : pair.key)}
              >
                {open === pair.key ? t("albumDuplicates.hide") : t("albumDuplicates.compare")}
              </Button>
            </div>
            {open === pair.key && <PairComparison pair={pair} />}
          </li>
        ))}
      </ul>
      {pairs.length > 100 && <p className="text-meta text-ink-3">{t("albumDuplicates.truncated")}</p>}
    </section>
  );
}
