import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSession, isCurrentMixedReadScope, mixedReadScope } from "../auth.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import type { BookSeriesWork } from "../lib/book-series.js";
import { sameKnownFormatFacts } from "../lib/book-series.js";

type FormatTarget = {
  id: string;
  format: string;
  requirement: "required" | "optional";
  state: "wanted" | "fulfilled";
  monitored: boolean;
  editionId: string | null;
  qualityProfileId: string | null;
};
type Detail = {
  work: {
    identityId: string;
    authorIdentityId: string;
    monitored: boolean;
    monitoring: { stored: boolean | null; author: boolean | null; effective: boolean | null };
  };
  author: { identityId: string; monitoring: { stored: boolean | null } } | null;
  formats: FormatTarget[];
};
type FollowAck = {
  ok: true;
  workId: string;
  authorId: string;
  follow: boolean;
  monitoring: { stored: boolean; author: boolean; effective: boolean };
  formats: FormatTarget[];
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function isFormatTarget(value: unknown): value is FormatTarget {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.format === "string" &&
    (value.requirement === "required" || value.requirement === "optional") &&
    (value.state === "wanted" || value.state === "fulfilled") &&
    typeof value.monitored === "boolean" &&
    (value.editionId === null || typeof value.editionId === "string") &&
    (value.qualityProfileId === null || typeof value.qualityProfileId === "string")
  );
}
function isDetail(value: unknown): value is Detail {
  if (
    !isRecord(value) ||
    !isRecord(value.work) ||
    !isRecord(value.author) ||
    !Array.isArray(value.formats)
  )
    return false;
  const w = value.work,
    a = value.author;
  return (
    typeof w.identityId === "string" &&
    typeof w.authorIdentityId === "string" &&
    typeof w.monitored === "boolean" &&
    isRecord(w.monitoring) &&
    typeof w.monitoring.stored === "boolean" &&
    typeof w.monitoring.author === "boolean" &&
    typeof w.monitoring.effective === "boolean" &&
    typeof a.identityId === "string" &&
    isRecord(a.monitoring) &&
    typeof a.monitoring.stored === "boolean" &&
    value.formats.every(isFormatTarget)
  );
}
function isAck(
  value: unknown,
  expected: Detail["formats"],
  workId: string,
  authorId: string,
  follow: boolean,
  authorMonitored: boolean
): value is FollowAck {
  if (
    !isRecord(value) ||
    value.ok !== true ||
    value.workId !== workId ||
    value.authorId !== authorId ||
    value.follow !== follow ||
    !isRecord(value.monitoring) ||
    typeof value.monitoring.stored !== "boolean" ||
    typeof value.monitoring.author !== "boolean" ||
    typeof value.monitoring.effective !== "boolean" ||
    value.monitoring.stored !== follow ||
    value.monitoring.author !== authorMonitored ||
    value.monitoring.effective !== (value.monitoring.stored && value.monitoring.author) ||
    !Array.isArray(value.formats) ||
    value.formats.length !== expected.length ||
    !value.formats.every(isFormatTarget)
  )
    return false;
  const actual = value.formats as Detail["formats"];
  const expectedIds = new Set(expected.map((target) => target.id)),
    actualIds = new Set(actual.map((target) => target.id));
  return (
    expectedIds.size === expected.length &&
    actualIds.size === actual.length &&
    expectedIds.size === actualIds.size &&
    expected.every((target) =>
      actual.some(
        (item) =>
          item.id === target.id &&
          item.format === target.format &&
          item.requirement === target.requirement &&
          item.monitored === target.monitored &&
          item.editionId === target.editionId &&
          item.qualityProfileId === target.qualityProfileId
      )
    )
  );
}

export function BookSeriesFollow({
  work,
  authorId,
  authorMonitored,
}: {
  work: BookSeriesWork;
  authorId: string;
  authorMonitored: boolean;
}) {
  const qc = useQueryClient(),
    session = useSession(),
    observe = useObserveMode(),
    scope = mixedReadScope(session.data);
  const role = session.data?.user.role;
  const isCurrentScope = () =>
    Boolean(
      scope &&
      isCurrentMixedReadScope(qc, scope) &&
      qc.getQueryState(["session"])?.status === "success" &&
      qc.getQueryData<typeof session.data>(["session"])?.user?.id === session.data?.user.id &&
      qc.getQueryData<typeof session.data>(["session"])?.user?.role === role
    );
  const [busy, setBusy] = useState(false),
    [uncertain, setUncertain] = useState(false),
    [message, setMessage] = useState("");
  const busyRef = useRef(false),
    issuedRef = useRef(false),
    aliveRef = useRef(true),
    controllerRef = useRef<AbortController | null>(null);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      controllerRef.current?.abort();
    };
  }, [work.identityId, authorId, scope?.[0], scope?.[1], role]);

  const required = work.formats.filter((target) => target.requirement === "required");
  const known =
    required.length > 0 &&
    required.every((target) => typeof target.monitored === "boolean") &&
    typeof work.monitored === "boolean";
  const already = known && work.monitored && required.every((target) => target.monitored);
  const parentPaused = authorMonitored === false;
  const workPaused = work.monitored === false;
  const enabled = Boolean(
    known &&
    scope &&
    session.isSuccess &&
    !session.isFetching &&
    role === "admin" &&
    observe.known &&
    observe.mutationsAllowed &&
    !busy &&
    !uncertain
  );

  const follow = async () => {
    if (!enabled || busyRef.current || issuedRef.current || !scope) return;
    busyRef.current = true;
    setBusy(true);
    setMessage("");
    const controller = new AbortController();
    controllerRef.current = controller;
    const active = () => aliveRef.current && !controller.signal.aborted && isCurrentScope();
    let issued = false;
    try {
      const [s, o] = await Promise.all([session.refetch(), observe.refetch()]);
      if (!active()) return;
      if (
        !s.isSuccess ||
        s.data?.user.role !== "admin" ||
        s.data.user.id !== session.data?.user.id ||
        !o.isSuccess ||
        o.data?.observe !== false ||
        !isCurrentScope()
      )
        throw new Error(t("bookSeries.followUnavailable"));
      const currentRaw = await api<unknown>(`/books/works/${encodeURIComponent(work.identityId)}`, {
        signal: controller.signal,
      });
      if (!active()) return;
      if (
        !isDetail(currentRaw) ||
        currentRaw.work.identityId !== work.identityId ||
        currentRaw.work.authorIdentityId !== authorId ||
        currentRaw.author?.identityId !== authorId ||
        currentRaw.work.monitored !== work.monitored ||
        currentRaw.author.monitoring.stored !== authorMonitored ||
        !sameKnownFormatFacts(currentRaw.formats, work.formats) ||
        currentRaw.formats.some((target) => !target.id) ||
        !currentRaw.formats.some((target) => target.requirement === "required")
      )
        throw new Error(t("bookSeries.followStale"));
      if (!active() || !isCurrentScope()) return;
      const shouldFollow =
        !currentRaw.work.monitored ||
        currentRaw.formats.some((target) => target.requirement === "required" && !target.monitored);
      const expectedTargets = currentRaw.formats.map(
        ({ id, format, editionId, requirement, monitored, qualityProfileId }) => ({
          id,
          format,
          editionId,
          requirement,
          monitored,
          qualityProfileId,
        })
      );
      const expectedAfter = currentRaw.formats.map((target) => ({
        ...target,
        monitored: target.requirement === "required" ? shouldFollow : target.monitored,
      }));
      issued = true;
      issuedRef.current = true;
      setUncertain(true);
      const ack = await api<unknown>(
        `/books/works/${encodeURIComponent(work.identityId)}/series-follow`,
        {
          method: "POST",
          signal: controller.signal,
          body: JSON.stringify({
            expectedWorkMonitored: currentRaw.work.monitored,
            expectedAuthorId: authorId,
            expectedAuthorMonitored: currentRaw.author.monitoring.stored as boolean,
            expectedTargets,
            follow: shouldFollow,
          }),
        }
      );
      if (!active()) return;
      if (
        !isAck(
          ack,
          expectedAfter,
          work.identityId,
          authorId,
          shouldFollow,
          currentRaw.author.monitoring.stored as boolean
        )
      )
        throw new Error(t("bookSeries.followUncertain"));
      issuedRef.current = false;
      setUncertain(false);
      await qc.invalidateQueries({ queryKey: ["books"] });
      if (active()) setMessage(t(shouldFollow ? "bookSeries.followed" : "bookSeries.unfollowed"));
    } catch (error) {
      if (!aliveRef.current || controller.signal.aborted || !isCurrentScope()) return;
      if (issued) {
        issuedRef.current = true;
        setUncertain(true);
        setMessage(t("bookSeries.followUncertain"));
      } else setMessage(error instanceof Error ? error.message : t("bookSeries.followUnavailable"));
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
      busyRef.current = false;
      if (aliveRef.current && isCurrentScope()) setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="secondary" disabled={!enabled} onClick={() => void follow()}>
        {busy
          ? t("bookSeries.followBusy")
          : uncertain
            ? t("bookSeries.followUncertain")
            : already
              ? t("bookSeries.unfollow")
              : t("bookSeries.follow")}
      </Button>
      {parentPaused ? (
        <span className="text-meta text-ink-3">{t("bookSeries.authorPaused")}</span>
      ) : null}
      {workPaused ? (
        <span className="text-meta text-ink-3">{t("bookSeries.workPaused")}</span>
      ) : null}
      {message ? (
        <span role="status" className="text-meta text-ink-3">
          {message}
        </span>
      ) : null}
    </div>
  );
}
