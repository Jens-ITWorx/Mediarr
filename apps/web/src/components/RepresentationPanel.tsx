import { Button, LedgerRow, SectionLabel, StateChip, type StateTone } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { formatBytes } from "../lib/format.js";
import type { ReactNode } from "react";

/**
 * Domain-agnostic Representation panel (M39 closes the M21 movie-scoped residual). Movies and
 * audiobooks both feed this ONE component their representation rows on the shared contract; the
 * status→tone mapping, row anatomy and per-representation actions live here once. Domain-specific
 * detail rides in `detail` (audiobooks add parts/narrator/chapter context) but never forks the
 * business logic.
 */
export type SharedRepStatus =
  | "present"
  | "imported"
  | "upgradable"
  | "searching"
  | "downloading"
  | "missing"
  | "desired"
  | "incomplete"
  | "retired";

export interface RepRow {
  key: string;
  label: string;
  status: SharedRepStatus;
  monitored: boolean;
  quality: string | null;
  filePath: string | null;
  /** optional secondary line (e.g. "2 parts · mp3" or a missing-part summary) */
  detail?: string | null;
  /** Optional domain-owned measured facts, rendered within this same shared row. */
  detailContent?: ReactNode;
  /** FS066: disk space of this version's file; null when unknown, absent when not measured */
  sizeBytes?: number | null;
  /** which per-row actions are permitted (a handler must also be supplied) */
  can?: { search?: boolean; monitor?: boolean; m4b?: boolean; publish?: boolean };
}

const TONE: Record<SharedRepStatus, StateTone> = {
  present: "success",
  imported: "success",
  upgradable: "warning",
  searching: "info",
  downloading: "downloading",
  missing: "wanted",
  desired: "wanted",
  incomplete: "warning",
  retired: "neutral",
};

export interface RepPanelHandlers {
  onSearch?: (key: string) => void;
  onMonitorToggle?: (key: string, monitored: boolean) => void;
  onM4b?: (key: string) => void;
  onPublish?: (key: string) => void;
  pending?: boolean;
}

export function RepresentationPanel({ title, profile, rows, handlers = {}, totalBytes }: { title: string; profile?: string | null; rows: RepRow[]; handlers?: RepPanelHandlers; /** FS066: the title's total disk space */ totalBytes?: number | null }) {
  if (rows.length === 0) return null;
  return (
    <section className="mt-8">
      <SectionLabel trailing={profile ?? undefined}>{title}</SectionLabel>
      {rows.map((r) => (
        <LedgerRow key={r.key} state={<StateChip tone={TONE[r.status]}>{r.status}</StateChip>} metrics={r.quality ?? ""}>
          <div className="flex flex-wrap items-center gap-3">
            <span data-field="representation-label" className="text-meta text-ink-2">{r.label}</span>
            {r.detail && <span data-field="representation-detail" className="text-meta text-ink-3">{r.detail}</span>}
            {r.filePath && <span className="truncate font-mono text-meta text-ink-3">{r.filePath.split(/[\\/]/).pop()}</span>}
            {typeof r.sizeBytes === "number" && <span className="text-meta text-ink-2">{formatBytes(r.sizeBytes)}</span>}
            <span className="ml-auto flex gap-2">
              {handlers.onMonitorToggle && r.can?.monitor !== false && (
                <Button onClick={() => handlers.onMonitorToggle!(r.key, !r.monitored)} disabled={handlers.pending ?? false}>
                  {r.monitored ? t("representationPanel.unmonitor") : t("representationPanel.monitor")}
                </Button>
              )}
              {handlers.onSearch && r.can?.search !== false && (
                <Button onClick={() => handlers.onSearch!(r.key)} disabled={(handlers.pending ?? false) || !r.monitored} variant="primary">{t("representationPanel.search")}</Button>
              )}
              {handlers.onM4b && r.can?.m4b && (
                <Button onClick={() => handlers.onM4b!(r.key)} disabled={handlers.pending ?? false}>{t("representationPanel.makeM4b")}</Button>
              )}
              {handlers.onPublish && r.can?.publish && (
                <Button onClick={() => handlers.onPublish!(r.key)} disabled={handlers.pending ?? false} variant="primary">{t("representationPanel.publish")}</Button>
              )}
            </span>
          </div>
          {r.detailContent && <div className="mt-1">{r.detailContent}</div>}
        </LedgerRow>
      ))}
      {typeof totalBytes === "number" && (
        <p className="mt-2 text-right text-meta text-ink-2">{t("fs066.total", { size: formatBytes(totalBytes) })}</p>
      )}
    </section>
  );
}
