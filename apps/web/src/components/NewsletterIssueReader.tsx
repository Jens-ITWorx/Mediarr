import { Fragment, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDate, formatDateTime, formatNumber } from "../lib/format.js";
import { readNewsletterIssue, type NewsletterBlock, type NewsletterReading } from "../lib/newsletter-reader.js";
import { t } from "../i18n/messages.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { Button, QueryErrorState } from "./ui/index.js";
import { z } from "zod";
export type NewsletterIssueSelection = { identityId: string; title: string };
function Runs({ block }: { block: Exclude<NewsletterBlock, { kind: "image" }> }) {
  return <>{block.runs.map((run, index) => run.href ? <a key={index} href={run.href} target="_blank" rel="noopener noreferrer" className="text-accent underline [overflow-wrap:anywhere]">{run.text}</a> : <Fragment key={index}>{run.text}</Fragment>)}</>;
}
function ReaderImage({ block }: { block: Extract<NewsletterBlock, { kind: "image" }> }) {
  const [failed, setFailed] = useState(false);
  return failed ? <p className="text-meta text-ink-3">{t("newsletterReader.imageFailed")}</p> : <img src={block.src} alt={block.alt} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} className="max-h-96 w-auto max-w-full rounded-control object-contain" />;
}
export function NewsletterBlocks({ blocks }: { blocks: NewsletterReading["blocks"] }) {
  const nodes = [];
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!;
    if (block.kind === "list-item") {
      const items = [block];
      while (blocks[index + 1]?.kind === "list-item") { index++; const next = blocks[index]!; if (next.kind === "list-item") items.push(next); }
      nodes.push(<ul key={index} className="list-disc space-y-1 pl-6">{items.map((item, itemIndex) => <li key={itemIndex} className="whitespace-pre-wrap"><Runs block={item} /></li>)}</ul>);
    } else if (block.kind === "image") nodes.push(<ReaderImage key={index} block={block} />);
    else if (block.kind === "heading") nodes.push(<h3 key={index} className="whitespace-pre-wrap text-ui font-semibold text-ink"><Runs block={block} /></h3>);
    else if (block.kind === "quote") nodes.push(<blockquote key={index} className="border-l-2 border-rule pl-4"><p className="whitespace-pre-wrap"><Runs block={block} /></p></blockquote>);
    else nodes.push(<p key={index} className="whitespace-pre-wrap"><Runs block={block} /></p>);
  }
  return <div className="space-y-4 text-ui leading-relaxed text-ink-2 [overflow-wrap:anywhere]">{nodes}</div>;
}
export function NewsletterReadingFacts({ reading }: { reading: NewsletterReading }) {
  return <div className="space-y-4">
    <p className="text-meta text-ink-3">{reading.publishedAt && <>{/^\d{4}-\d{2}-\d{2}$/.test(reading.publishedAt) ? formatDate(reading.publishedAt) : formatDateTime(reading.publishedAt)} · </>}{reading.source ? t(`newsletterReader.source.${reading.source}`) : t("newsletterReader.sourceUnknown")}</p>
    {(reading.source === "rss-description" || reading.source === "atom-summary") && <p className="text-meta text-warning">{t("newsletterReader.summary")}</p>}
    {reading.status === "incomplete" && <p role="status" className="text-meta text-warning">{t("newsletterReader.incomplete")}</p>}
    {reading.imagesOmitted > 0 && <p role="status" className="text-meta text-warning">{t("newsletterReader.imagesOmitted", { count: formatNumber(reading.imagesOmitted) })}</p>}
    {reading.status === "unavailable" ? <p role="status" className="text-ui text-ink-2">{t("newsletterReader.unavailable")}</p> : <NewsletterBlocks blocks={reading.blocks} />}
    {reading.reasonCode && <details className="text-meta text-ink-3"><summary className="min-h-11 cursor-pointer md:min-h-0">{t("newsletterReader.reason")}</summary><p>{reading.reasonCode}</p></details>}
  </div>;
}
export function NewsletterIssueReader({ publicationId, issue, readReady, onClose }: { publicationId: string; issue: NewsletterIssueSelection | null; readReady: boolean; onClose: () => void }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  if (!issue || !scope || !session.isSuccess || !role || !z.uuid().safeParse(publicationId).success || !z.uuid().safeParse(issue.identityId).success) return null;
  return <CurrentNewsletterIssueReader key={JSON.stringify([publicationId, issue.identityId, ...scope, role])} publicationId={publicationId} issue={issue} readReady={readReady && session.fetchStatus === "idle"} scope={scope} role={role} onClose={onClose} />;
}
function CurrentNewsletterIssueReader({ publicationId, issue, readReady, scope, role, onClose }: { publicationId: string; issue: NewsletterIssueSelection; readReady: boolean; scope: readonly [string, boolean]; role: string; onClose: () => void }) {
  const qc = useQueryClient(), [reading, setReading] = useState<NewsletterReading | null>(null), [pending, setPending] = useState(false), [failed, setFailed] = useState(false);
  const controller = useRef<AbortController | null>(null), alive = useRef(true), ready = useRef(readReady); ready.current = readReady;
  const current = () => alive.current && ready.current && isCurrentMixedReadScope(qc, scope) && qc.getQueryState(["session"])?.fetchStatus === "idle" && !qc.getQueryState(["session"])?.isInvalidated && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  async function load() {
    if (!current() || controller.current) return;
    const abort = new AbortController(); controller.current = abort; setReading(null); setFailed(false); setPending(true); const timeout = setTimeout(() => abort.abort(), 30_000);
    try { const value = readNewsletterIssue(await api<unknown>(`/periodicals/${encodeURIComponent(publicationId)}/issues/${encodeURIComponent(issue.identityId)}/read`, { method: "POST", body: "{}", signal: abort.signal }), publicationId, issue.identityId); abort.signal.throwIfAborted(); if (!current() || !value) throw new Error(); setReading(value); }
    catch { if (alive.current && controller.current === abort) setFailed(true); }
    finally { clearTimeout(timeout); if (alive.current && controller.current === abort) { controller.current = null; setPending(false); } }
  }
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; controller.current?.abort(); controller.current = null; }; }, []);
  useEffect(() => { if (!readReady) { controller.current?.abort(); setReading(null); } }, [readReady]);
  const close = () => { controller.current?.abort(); controller.current = null; setReading(null); onClose(); };
  return <WorkspaceDialog open title={current() ? issue.title : t("newsletterReader.title")} description={t("newsletterReader.scope")} onClose={close} width="3xl" footer={<div className="flex flex-wrap justify-end gap-3"><Button variant="ghost" disabled={pending || !current()} onClick={() => void load()}>{t("newsletterReader.reload")}</Button><Button onClick={close}>{t("settings.client.close")}</Button></div>}>
    {!current() && <p role="status" className="text-meta text-warning">{t("newsletterReader.readRequired")}</p>}
    {pending && <p role="status" className="text-ui text-ink-3">{t("newsletterReader.loading")}</p>}
    {failed && current() && <QueryErrorState error={null} code="NEWSLETTER-READ" onRetry={() => void load()} />}
    {!reading && !pending && !failed && current() && <p role="status" className="text-meta text-ink-3">{t("newsletterReader.reloadRequired")}</p>}
    {reading && current() && <NewsletterReadingFacts reading={reading} />}
  </WorkspaceDialog>;
}
