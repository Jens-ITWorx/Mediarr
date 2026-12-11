import { useEffect, useId, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";
import { moveQualityGroupTo, qualityCutoffForGroup, qualityGroupSignature } from "../lib/quality-group-move.js";

export function moveQualityGroup(groups: string[][], index: number, direction: -1 | 1) {
  return moveQualityGroupTo(groups, index, index + direction) ?? groups.map(group => [...group]);
}
export function mergeQualityGroup(groups: string[][], index: number) {
  if (index < 1 || index >= groups.length) return groups.map((group) => [...group]);
  return groups.flatMap((group, at) =>
    at === index - 1 ? [[...group, ...groups[index]!]] : at === index ? [] : [[...group]]
  );
}
export function splitQualityGroup(groups: string[][], index: number) {
  return groups.flatMap((group, at) =>
    at === index ? group.map((quality) => [quality]) : [[...group]]
  );
}

/** Eligibility remains independent: every known quality retains one explicit rank group. */
export function QualityGroupsEditor({
  groups,
  qualities,
  disabled,
  onChange,
  cutoff,
  allowedQualities,
  onCutoffChange,
}: {
  groups: string[][] | null;
  qualities: string[];
  disabled: boolean;
  onChange: (value: string[][] | null) => void;
  cutoff?: string;
  allowedQualities?: readonly string[];
  onCutoffChange?: (quality: string) => void;
}) {
  type Move = { kind: "group" | "cutoff"; input: "keyboard" | "pointer"; from: number; to: number; snapshot: string };
  const [moving, setMoving] = useState<Move | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const pending = useRef<Move | null>(null);
  const mounted = useRef(true);
  const handles = useRef(new Map<string, HTMLButtonElement>());
  const focusAfterMove = useRef<string | null>(null);
  const instructionId = useId();
  const signature = qualityGroupSignature(groups);
  const snapshot = JSON.stringify([signature, cutoff, allowedQualities]);
  const current = useRef({ groups, disabled, snapshot, cutoff, allowedQualities, onChange, onCutoffChange });
  current.current = { groups, disabled, snapshot, cutoff, allowedQualities, onChange, onCutoffChange };
  const canMove = !disabled && signature !== null;
  const canMoveCutoff = canMove && cutoff !== undefined && allowedQualities !== undefined && onCutoffChange !== undefined;
  const cutoffIndex = groups?.findIndex(group => group.includes(cutoff ?? "")) ?? -1;
  const updateMove = (move: Move | null) => { pending.current = move; setMoving(move); };
  const cancel = () => { updateMove(null); setAnnouncement(t("qualityDrag.cancelled")); };
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; pending.current = null; };
  }, []);
  useEffect(() => {
    if (pending.current && (disabled || pending.current.snapshot !== snapshot)) {
      pending.current = null;
      setMoving(null);
      setAnnouncement(t("qualityDrag.cancelled"));
    }
    if (focusAfterMove.current) {
      handles.current.get(focusAfterMove.current)?.focus({ preventScroll: true });
      focusAfterMove.current = null;
    }
  }, [disabled, snapshot]);
  const validMove = () => {
    const move = pending.current;
    const latest = current.current;
    return mounted.current && move && !latest.disabled && latest.groups && move.snapshot === latest.snapshot
      ? { move, latest } : null;
  };
  const begin = (kind: Move["kind"], input: Move["input"], index: number) => {
    if (!canMove || (kind === "cutoff" && !canMoveCutoff)) return;
    updateMove({ kind, input, from: index, to: index, snapshot });
    setAnnouncement(kind === "cutoff" ? t("qualityDrag.cutoffPicked") : t("qualityDrag.picked", { index: index + 1 }));
  };
  const target = (index: number) => {
    const checked = validMove();
    if (!checked) return;
    const { move, latest } = checked;
    if (index < 0 || index >= latest.groups!.length) return;
    if (move.kind === "cutoff") {
      const quality = qualityCutoffForGroup(latest.groups!, index, latest.allowedQualities ?? [], latest.cutoff ?? "");
      if (!quality) { setAnnouncement(t("qualityDrag.unavailableGroup")); return; }
      setAnnouncement(t("qualityDrag.cutoffTarget", { quality }));
    } else setAnnouncement(t("qualityDrag.target", { from: move.from + 1, to: index + 1 }));
    updateMove({ ...move, to: index });
  };
  const commit = (index?: number) => {
    if (!mounted.current) return;
    const checked = validMove();
    if (!checked) { cancel(); return; }
    const { move, latest } = checked;
    const to = index ?? move.to;
    if (move.kind === "group") {
      const next = moveQualityGroupTo(latest.groups!, move.from, to);
      if (!next) { cancel(); return; }
      updateMove(null);
      if (move.from === to) setAnnouncement(t("qualityDrag.unchanged"));
      else {
        focusAfterMove.current = JSON.stringify(latest.groups![move.from]);
        latest.onChange(next);
        setAnnouncement(t("qualityDrag.moved", { from: move.from + 1, to: to + 1 }));
      }
    } else {
      const quality = qualityCutoffForGroup(latest.groups!, to, latest.allowedQualities ?? [], latest.cutoff ?? "");
      if (!quality || !latest.onCutoffChange) { cancel(); return; }
      updateMove(null);
      if (quality === latest.cutoff) setAnnouncement(t("qualityDrag.unchanged"));
      else {
        focusAfterMove.current = "cutoff";
        latest.onCutoffChange(quality);
        setAnnouncement(t("qualityDrag.cutoffMoved", { quality }));
      }
    }
  };
  const keyboard = (event: KeyboardEvent<HTMLButtonElement>, kind: Move["kind"], index: number) => {
    if (!canMove || (kind === "cutoff" && !canMoveCutoff)) return;
    const move = pending.current;
    if (!move && [" ", "Enter"].includes(event.key)) { event.preventDefault(); begin(kind, "keyboard", index); return; }
    if (move?.input !== "keyboard") return;
    if (move.kind !== kind || (kind === "group" && move.from !== index)) return;
    if (event.key === "Escape" || event.key === "Tab") { if (event.key === "Escape") event.preventDefault(); cancel(); return; }
    if ([" ", "Enter"].includes(event.key)) { event.preventDefault(); commit(); return; }
    const direction = event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : 0;
    if (direction) {
      event.preventDefault();
      let next = move.to + direction;
      while (move.kind === "cutoff" && groups && next >= 0 && next < groups.length &&
        !qualityCutoffForGroup(groups, next, allowedQualities ?? [], cutoff ?? "")) next += direction;
      target(next);
    }
  };
  const pointerStart = (event: DragEvent<HTMLButtonElement>, kind: Move["kind"], index: number) => {
    if (!canMove || (kind === "cutoff" && !canMoveCutoff)) { event.preventDefault(); return; }
    event.stopPropagation();
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-mediarr-quality-rank", kind);
    begin(kind, "pointer", index);
  };
  const registerHandle = (key: string, node: HTMLButtonElement | null) => {
    if (node) handles.current.set(key, node); else handles.current.delete(key);
  };
  return (
    <section className="mt-5 space-y-2" aria-label={t("qualityGroupsEditor.qualityRankingGroups")}>
      <h3 className="font-medium">{t("qualityGroupsEditor.qualityRankingGroups")}</h3>
      <p className="text-meta text-ink-3">{t("qualityGroupsEditor.groupsRunFromLowestTo")}</p>
      {groups !== null && <p id={instructionId} className="text-meta text-ink-3">{t("qualityDrag.instructions")}</p>}
      <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">{announcement}</p>
      {groups !== null && signature === null && <p role="alert" className="text-meta text-warning">{t("qualityDrag.invalid")}</p>}
      {groups === null ? (
        <>
          <p className="text-sm">{t("qualityGroupsEditor.legacyRankingTheFixedQuality")}</p>
          <Button
            disabled={disabled}
            onClick={() => onChange(qualities.map((quality) => [quality]))}
          >{t("qualityGroupsEditor.customizeQualityGroups")}</Button>
        </>
      ) : (
        <>
          <Button disabled={disabled || moving !== null} onClick={() => onChange(null)}>{t("qualityGroupsEditor.useLegacyQualityRanking")}</Button>
          <ol className="space-y-2">
            {groups.map((group, index) => (
              <li key={JSON.stringify(group)} className={`rounded-control border p-2 ${moving?.to === index ? "border-accent bg-accent-muted/20" : "border-rule"}`}
                onDragOver={event => {
                  if (pending.current?.input !== "pointer" || !validMove()) return;
                  event.preventDefault();
                  const eligible = pending.current.kind === "group" || qualityCutoffForGroup(groups, index, allowedQualities ?? [], cutoff ?? "") !== null;
                  event.dataTransfer.dropEffect = eligible ? "move" : "none";
                  target(index);
                }}
                onDrop={event => {
                  if (pending.current?.input !== "pointer") return;
                  event.preventDefault(); event.stopPropagation(); commit(index);
                }}>
                <div className="flex min-w-0 items-center gap-2">
                  <Button variant="ghost" className="shrink-0" disabled={!canMove}
                    ref={node => registerHandle(JSON.stringify(group), node)}
                    aria-label={t("qualityDrag.handle", { index: index + 1, qualities: group.join(" = ") })}
                    aria-describedby={instructionId} aria-pressed={moving?.kind === "group" && moving.from === index}
                    draggable={canMove} onDragStart={event => pointerStart(event, "group", index)}
                    onDragEnd={() => { if (pending.current) cancel(); }}
                    onKeyDown={event => keyboard(event, "group", index)}
                    onBlur={() => { if (pending.current?.input === "keyboard") cancel(); }}>
                    <UiIcon name="drag_indicator" /><span>{t("qualityDrag.move")}</span>
                  </Button>
                  <p className="min-w-0 break-words text-sm">{t("qualityGroupsEditor.group", { index: index + 1, group: group.join(" = ") })}</p>
                </div>
                {cutoff !== undefined && cutoffIndex === index && <div className="mt-2 border-t-2 border-accent pt-2">
                  <Button variant="ghost" disabled={!canMoveCutoff} ref={node => registerHandle("cutoff", node)}
                    aria-label={t("qualityDrag.cutoffHandle", { quality: cutoff })} aria-describedby={instructionId}
                    aria-pressed={moving?.kind === "cutoff"} draggable={canMoveCutoff}
                    onDragStart={event => pointerStart(event, "cutoff", index)}
                    onDragEnd={() => { if (pending.current) cancel(); }}
                    onKeyDown={event => keyboard(event, "cutoff", index)}
                    onBlur={() => { if (pending.current?.input === "keyboard") cancel(); }}>
                    <UiIcon name="drag_indicator" />{t("qualityDrag.cutoff", { quality: cutoff })}
                  </Button>
                </div>}
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button
                    disabled={!canMove || moving !== null || index === 0}
                    aria-label={t("qualityGroupsEditor.moveQualityGroupLower", { index: index + 1 })}
                    onClick={() => onChange(moveQualityGroup(groups, index, -1))}
                  >{t("qualityGroupsEditor.lower")}</Button>
                  <Button
                    disabled={!canMove || moving !== null || index === groups.length - 1}
                    aria-label={t("qualityGroupsEditor.moveQualityGroupHigher", { index: index + 1 })}
                    onClick={() => onChange(moveQualityGroup(groups, index, 1))}
                  >{t("qualityGroupsEditor.higher")}</Button>
                  <Button
                    disabled={!canMove || moving !== null || index === 0}
                    aria-label={t("qualityGroupsEditor.mergeQualityGroupWithLower", { index: index + 1 })}
                    onClick={() => onChange(mergeQualityGroup(groups, index))}
                  >{t("qualityGroupsEditor.mergeWithLower")}</Button>
                  <Button
                    disabled={!canMove || moving !== null || group.length < 2}
                    aria-label={t("qualityGroupsEditor.splitQualityGroup", { index: index + 1 })}
                    onClick={() => onChange(splitQualityGroup(groups, index))}
                  >{t("qualityGroupsEditor.splitIntoQualities")}</Button>
                </div>
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
