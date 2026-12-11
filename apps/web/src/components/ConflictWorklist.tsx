import { useRef, useState, type KeyboardEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { Button, StateChip } from "./ui/index.js";

type ReviewState = "handled" | "later" | null;
interface Note {
  area: string;
  name: string;
  reason: string;
  state: ReviewState;
}

/**
 * ST119 (owner decision 2026-11-11): the "decision required" notes of one preview as a worklist.
 * J/K or the arrow keys move, A marks handled, S marks later, U undoes; every choice also offers an
 * immediate Undo. Marking only records the review: it changes no setting and no file. A note marked
 * handled no longer counts as open on the cutover checklist.
 */
export function ConflictWorklist({ reportId }: { reportId: string }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [last, setLast] = useState<{ items: Note[]; previous: ReviewState[] } | null>(null);
  const qc = useQueryClient();
  const key = ["migration-conflict-reviews", reportId];
  const reviews = useQuery({
    queryKey: key,
    queryFn: () => api<{ reviews: Note[] }>(`/migration/conflict-reviews?reportId=${encodeURIComponent(reportId)}`),
    enabled: open,
  });
  const write = useMutation({
    mutationFn: (input: { items: Note[]; state: ReviewState }) =>
      api("/migration/conflict-reviews", {
        method: "PUT",
        body: JSON.stringify({
          reportId,
          items: input.items.map(({ area, name, reason }) => ({ area, name, reason })),
          state: input.state,
        }),
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: key }),
  });
  const listRef = useRef<HTMLUListElement>(null);
  const notes = reviews.data?.reviews ?? [];
  const mark = (items: Note[], state: ReviewState) => {
    if (items.length === 0) return;
    setLast({ items, previous: items.map((item) => item.state) });
    write.mutate({ items, state });
  };
  const undo = () => {
    if (!last) return;
    const groups = new Map<ReviewState, Note[]>();
    last.items.forEach((item, index) => groups.set(last.previous[index]!, [...(groups.get(last.previous[index]!) ?? []), item]));
    for (const [state, items] of groups) write.mutate({ items, state });
    setLast(null);
  };
  const onKey = (event: KeyboardEvent<HTMLUListElement>) => {
    const current = notes[active];
    const key = event.key.toLowerCase();
    if (key === "j" || event.key === "ArrowDown") setActive((index) => Math.min(notes.length - 1, index + 1));
    else if (key === "k" || event.key === "ArrowUp") setActive((index) => Math.max(0, index - 1));
    else if (key === "a" && current) {
      mark([current], "handled");
      setActive((index) => Math.min(notes.length - 1, index + 1));
    } else if (key === "s" && current) {
      mark([current], "later");
      setActive((index) => Math.min(notes.length - 1, index + 1));
    } else if (key === "u") undo();
    else return;
    event.preventDefault();
  };
  const areas = [...new Set(notes.map((note) => note.area))];
  return (
    <div className="mt-3">
      <Button variant="ghost" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {t("st119.open")}
      </Button>
      {open && (
        <div className="mt-2 space-y-2 text-meta">
          <p className="text-ink-3">{t("st119.keys")}</p>
          {reviews.isError && <p role="alert" className="text-danger">{t("st119.failed")}</p>}
          {areas.length > 1 && (
            <div className="flex flex-wrap gap-2">
              {areas.map((area) => (
                <Button key={area} variant="ghost" onClick={() => mark(notes.filter((note) => note.area === area && note.state !== "handled"), "handled")}>
                  {t("st119.allOfType", { area })}
                </Button>
              ))}
            </div>
          )}
          <ul ref={listRef} tabIndex={0} onKeyDown={onKey} aria-label={t("st119.listLabel")} className="space-y-1 rounded-panel border border-rule p-2 focus-visible:outline">
            {notes.map((note, index) => (
              <li
                key={`${note.area}:${note.name}:${index}`}
                aria-current={index === active ? "true" : undefined}
                onClick={() => setActive(index)}
                className={`break-words rounded-control px-2 py-1 ${index === active ? "bg-raised" : ""}`}
              >
                <StateChip tone={note.state === "handled" ? "success" : note.state === "later" ? "warning" : "neutral"}>
                  {note.state === "handled" ? t("st119.handled") : note.state === "later" ? t("st119.later") : t("st119.open")}
                </StateChip>{" "}
                <span className="text-label uppercase">{note.area}</span> <span className="font-medium">{note.name}</span> — {note.reason}
              </li>
            ))}
          </ul>
          {last && (
            <p role="status" className="flex items-center gap-2 text-ink-2">
              {t("st119.marked", { count: last.items.length })}
              <Button variant="ghost" onClick={undo}>
                {t("st119.undo")}
              </Button>
            </p>
          )}
        </div>
      )}
    </div>
  );
}
