import { backgroundFailureText } from "../lib/operator-copy.js";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { formatDuration, readStuckTasks } from "../lib/stuck-tasks.js";
import { formatRecent } from "../lib/format.js";
import { jobTypeLabel } from "../lib/held-back.js";
import { TASK_TARGET } from "../lib/palette-tasks.js";
import { t } from "../i18n/messages.js";
import { UiIcon } from "./UiIcon.js";

/**
 * SN018: a recurring task that runs far longer than usual or keeps failing appears on Start with
 * its name, how long it has been running (or how often it failed) and a link to the schedule.
 * Administrators only (the schedule is admin-operational). Nothing shows while all is well or the
 * read fails; Start's own health block covers an unreachable server.
 */
export function HomeStuckTasks({ enabled }: { enabled: boolean }) {
  const stuck = useQuery({
    queryKey: ["home", "stuck-tasks"],
    queryFn: async ({ signal }) => readStuckTasks(await api<unknown>("/system/stuck-tasks", { signal })),
    enabled,
    refetchInterval: 5 * 60_000,
    staleTime: 60_000,
    retry: false,
  });
  const tasks = stuck.isSuccess ? stuck.data : [];
  if (!enabled || tasks.length === 0) return null;
  return (
    <section aria-label={t("sn018.title")} className="mt-3 rounded-panel border border-warning/40 bg-warning/5 p-3 max-sm:order-2">
      <p className="flex items-center gap-1.5 text-label font-medium uppercase tracking-label text-warning">
        <UiIcon name="hourglass_top" />
        {t("sn018.title")}
      </p>
      <ul className="mt-2 grid gap-2">
        {tasks.map((task) => (
          <li key={`${task.kind}:${task.jobId}`} className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="min-w-0">
              <span className="block break-words text-ui font-medium">{jobTypeLabel(task.jobType)}</span>
              <span className="block text-meta text-ink-2">
                {task.kind === "overrunning"
                  ? task.typicalMs !== null
                    ? t("sn018.overrunning", { running: formatDuration(task.runningMs ?? 0), typical: formatDuration(task.typicalMs) })
                    : t("sn018.overrunningNoHistory", { running: formatDuration(task.runningMs ?? 0) })
                  : t("sn018.failing", { count: task.failures, age: task.since ? formatRecent(task.since) : "—" })}
              </span>
              {task.lastError && <div className="text-meta text-ink-3"><p>{backgroundFailureText(task.lastError)}</p><details className="mt-1 text-meta text-ink-3"><summary className="cursor-pointer">{t("pageCrash.details")}</summary><pre className="mt-1 whitespace-pre-wrap break-words">{task.lastError}</pre></details></div>}
            </div>
            <Link to="/system" hash={TASK_TARGET.slice(TASK_TARGET.indexOf("#") + 1)} className="shrink-0 text-meta text-accent hover:underline">
              {t("sn018.open")}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
