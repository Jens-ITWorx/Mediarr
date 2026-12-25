import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import {
  courseLayout,
  formatResumeTime,
  lessonState,
  moveLesson,
  moveModule,
  parseResumeTime,
  type CourseDetail,
  type CourseLayout,
  type CourseLesson,
} from "../lib/course-progress.js";
import { Button, FormField, PageHeader, Panel, StateChip, TextInput } from "../components/ui/index.js";

/**
 * One course (service matrix "Cursussen"): its modules and lessons in order, with each account's
 * own place per lesson and "continue where you left off". Administrators add lessons, set their
 * order, and point a lesson at a file that already sits in a library folder. Mediarr only records
 * that file; it never moves or deletes it.
 */
type Change = { path: string; method: "PUT" | "POST" | "DELETE"; body?: unknown };

export function CourseDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const qc = useQueryClient();
  const navigate = useNavigate();
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const key = ["courses", id] as const;
  const course = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api<CourseDetail>(`/courses/${encodeURIComponent(id)}`, { signal }),
  });
  const change = useMutation({
    mutationFn: ({ path, method, body }: Change) =>
      api<CourseDetail | { course: CourseDetail }>(`/courses/${encodeURIComponent(id)}${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    onSuccess: async (result) => {
      qc.setQueryData(key, "course" in result ? result.course : result);
      await qc.invalidateQueries({ queryKey: ["courses"], exact: true });
    },
  });
  const remove = useMutation({
    mutationFn: () => api(`/courses/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["courses"] });
      await navigate({ to: "/courses" });
    },
  });
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [lessonTitle, setLessonTitle] = useState("");
  const [lessonModule, setLessonModule] = useState("");
  const [editing, setEditing] = useState<{ title: string; description: string } | null>(null);

  if (course.isError)
    return (
      <div className="mx-auto max-w-[1600px] px-3 py-6 md:px-4">
        <p role="alert" className="text-ui text-danger">
          {t("courseDetailPage.loadFailed", { message: course.error.message })}
        </p>
        <Link to="/courses" className="text-accent underline">
          {t("courseDetailPage.back")}
        </Link>
      </div>
    );
  if (!course.data) return <p className="px-4 py-6 text-ui text-ink-3">{t("courseDetailPage.loading")}</p>;
  const data = course.data;
  const layout = courseLayout(data.modules);
  const busy = change.isPending || remove.isPending;
  const saveOrder = (next: CourseLayout[] | null) => {
    if (next) change.mutate({ path: "/order", method: "PUT", body: { modules: next } });
  };
  const addLesson = (event: FormEvent) => {
    event.preventDefault();
    if (!lessonTitle.trim()) return;
    change.mutate(
      {
        path: "/lessons",
        method: "POST",
        body: { title: lessonTitle.trim(), moduleName: lessonModule.trim() || null },
      },
      { onSuccess: () => setLessonTitle("") }
    );
  };
  const moduleNames = data.modules.flatMap((module) => (module.name ? [module.name] : []));

  return (
    <div className="mx-auto max-w-[1600px] space-y-6 px-3 pb-12 md:px-4">
      <PageHeader
        eyebrow={t("nav.courses")}
        title={data.title}
        {...(data.description ? { subtitle: data.description } : {})}
        actions={
          admin ? (
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={busy}
                onClick={() => setEditing({ title: data.title, description: data.description ?? "" })}
              >
                {t("courseDetailPage.edit")}
              </Button>
              {confirmRemove ? (
                <>
                  <Button variant="danger" disabled={busy} onClick={() => remove.mutate()}>
                    {t("courseDetailPage.confirmRemove")}
                  </Button>
                  <Button variant="ghost" onClick={() => setConfirmRemove(false)}>
                    {t("courseDetailPage.cancel")}
                  </Button>
                </>
              ) : (
                <Button variant="danger" disabled={busy} onClick={() => setConfirmRemove(true)}>
                  {t("courseDetailPage.remove")}
                </Button>
              )}
            </div>
          ) : undefined
        }
      />
      {confirmRemove && <p className="text-meta text-ink-3">{t("courseDetailPage.removeHint")}</p>}
      {editing && (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!editing.title.trim()) return;
            change.mutate(
              {
                path: "",
                method: "PUT",
                body: { title: editing.title.trim(), description: editing.description.trim() || null },
              },
              { onSuccess: () => setEditing(null) }
            );
          }}
        >
          <FormField label={t("coursesPage.courseTitle")} htmlFor="course-edit-title">
            <TextInput
              id="course-edit-title"
              className="w-72 max-w-full"
              maxLength={300}
              value={editing.title}
              onChange={(event) => setEditing({ ...editing, title: event.target.value })}
            />
          </FormField>
          <FormField label={t("coursesPage.description")} htmlFor="course-edit-description">
            <TextInput
              id="course-edit-description"
              className="w-96 max-w-full"
              maxLength={4000}
              value={editing.description}
              onChange={(event) => setEditing({ ...editing, description: event.target.value })}
            />
          </FormField>
          <Button type="submit" variant="primary" disabled={busy || !editing.title.trim()}>
            {t("courseDetailPage.save")}
          </Button>
          <Button variant="ghost" onClick={() => setEditing(null)}>
            {t("courseDetailPage.cancel")}
          </Button>
        </form>
      )}
      {(change.isError || remove.isError) && (
        <p role="alert" className="text-ui text-danger">
          {(change.error ?? remove.error)?.message}
        </p>
      )}

      <Panel title={t("courseDetailPage.continueTitle")}>
        {data.lessons === 0 ? (
          <p className="text-ui text-ink-3">{t("courseDetailPage.noLessons")}</p>
        ) : data.resume ? (
          <p className="text-ui">
            <a href={`#lesson-${data.resume.lessonId}`} className="text-accent underline">
              {data.resume.reason === "resume"
                ? t("coursesPage.continueAt", {
                    lesson: data.resume.title,
                    time: formatResumeTime(data.resume.positionSeconds),
                  })
                : t("coursesPage.startWith", { lesson: data.resume.title })}
            </a>
            {data.resume.moduleName ? (
              <span className="text-meta text-ink-3"> · {data.resume.moduleName}</span>
            ) : null}
          </p>
        ) : (
          <p className="text-ui">{t("courseDetailPage.allFinished")}</p>
        )}
        <p className="mt-1 text-meta text-ink-3">
          {t("coursesPage.lessonsFinished", { finished: data.finished, lessons: data.lessons })} ·{" "}
          {t("courseDetailPage.ownProgress")}
        </p>
      </Panel>

      <Panel title={t("courseDetailPage.lessonsTitle")}>
        <div className="space-y-6">
          {data.modules.map((module, moduleIndex) => (
            <section key={`${module.position}-${module.name ?? ""}`} aria-label={module.name ?? t("courseDetailPage.noModule")}>
              <div className="flex flex-wrap items-center gap-2 border-b border-rule pb-1">
                <h3 className="flex-1 text-ui font-medium">{module.name ?? t("courseDetailPage.noModule")}</h3>
                {admin && data.modules.length > 1 && (
                  <>
                    <Button
                      variant="ghost"
                      aria-label={t("courseDetailPage.moduleUp", { module: module.name ?? t("courseDetailPage.noModule") })}
                      disabled={busy || moduleIndex === 0}
                      onClick={() => saveOrder(moveModule(layout, moduleIndex, -1))}
                    >
                      ↑
                    </Button>
                    <Button
                      variant="ghost"
                      aria-label={t("courseDetailPage.moduleDown", { module: module.name ?? t("courseDetailPage.noModule") })}
                      disabled={busy || moduleIndex === data.modules.length - 1}
                      onClick={() => saveOrder(moveModule(layout, moduleIndex, 1))}
                    >
                      ↓
                    </Button>
                  </>
                )}
              </div>
              <ol className="divide-y divide-rule">
                {module.lessons.map((lesson) => (
                  <LessonRow
                    key={lesson.id}
                    lesson={lesson}
                    admin={admin}
                    busy={busy}
                    onChange={(next) => change.mutate({ ...next, path: `/lessons/${lesson.id}${next.path}` })}
                    onMove={(delta) => saveOrder(moveLesson(layout, lesson.id, delta))}
                  />
                ))}
              </ol>
            </section>
          ))}
        </div>
      </Panel>

      {admin && (
        <Panel title={t("courseDetailPage.addLesson")} description={t("courseDetailPage.addLessonHint")}>
          <form className="flex flex-wrap items-end gap-3" onSubmit={addLesson}>
            <FormField label={t("courseDetailPage.lessonTitle")} htmlFor="lesson-title">
              <TextInput
                id="lesson-title"
                className="w-72 max-w-full"
                maxLength={300}
                value={lessonTitle}
                disabled={busy}
                onChange={(event) => setLessonTitle(event.target.value)}
              />
            </FormField>
            <FormField label={t("courseDetailPage.module")} htmlFor="lesson-module" hint={t("courseDetailPage.moduleHint")}>
              <TextInput
                id="lesson-module"
                className="w-60 max-w-full"
                maxLength={200}
                list="lesson-module-names"
                value={lessonModule}
                disabled={busy}
                onChange={(event) => setLessonModule(event.target.value)}
              />
            </FormField>
            <datalist id="lesson-module-names">
              {moduleNames.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
            <Button type="submit" variant="primary" disabled={busy || !lessonTitle.trim()}>
              {t("courseDetailPage.addLessonButton")}
            </Button>
          </form>
        </Panel>
      )}
    </div>
  );
}

function LessonRow({
  lesson,
  admin,
  busy,
  onChange,
  onMove,
}: {
  lesson: CourseLesson;
  admin: boolean;
  busy: boolean;
  onChange: (change: Change) => void;
  onMove: (delta: -1 | 1) => void;
}) {
  const state = lessonState(lesson.progress);
  const [time, setTime] = useState(lesson.progress ? formatResumeTime(lesson.progress.positionSeconds) : "");
  const [filePath, setFilePath] = useState("");
  const seconds = parseResumeTime(time);
  const savePlace = (finished: boolean) =>
    onChange({
      path: "/progress",
      method: "PUT",
      body: {
        positionSeconds: seconds ?? lesson.progress?.positionSeconds ?? 0,
        durationSeconds: lesson.progress?.durationSeconds ?? null,
        finished,
      },
    });
  return (
    <li id={`lesson-${lesson.id}`} className="space-y-2 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="min-w-0 flex-1 font-medium">{lesson.title}</span>
        {state === "finished" ? (
          <StateChip tone="success">{t("courseDetailPage.finished")}</StateChip>
        ) : state === "started" ? (
          <StateChip tone="info">
            {t("courseDetailPage.startedAt", { time: formatResumeTime(lesson.progress!.positionSeconds) })}
          </StateChip>
        ) : (
          <StateChip tone="neutral">{t("courseDetailPage.notStarted")}</StateChip>
        )}
        {admin && (
          <>
            <Button variant="ghost" aria-label={t("courseDetailPage.lessonUp", { lesson: lesson.title })} disabled={busy} onClick={() => onMove(-1)}>
              ↑
            </Button>
            <Button variant="ghost" aria-label={t("courseDetailPage.lessonDown", { lesson: lesson.title })} disabled={busy} onClick={() => onMove(1)}>
              ↓
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => onChange({ path: "", method: "DELETE" })}>
              {t("courseDetailPage.removeLesson")}
            </Button>
          </>
        )}
      </div>
      <p className="break-all text-meta text-ink-3">
        {lesson.file
          ? lesson.file.missing
            ? t("courseDetailPage.fileMissing", { path: lesson.file.path })
            : t("courseDetailPage.file", { path: lesson.file.path })
          : t("courseDetailPage.noFile")}
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <FormField label={t("courseDetailPage.resumeAt")} htmlFor={`lesson-time-${lesson.id}`} error={time.trim() && seconds === null ? t("courseDetailPage.timeInvalid") : null}>
          <TextInput
            id={`lesson-time-${lesson.id}`}
            className="w-28"
            inputMode="numeric"
            placeholder="12:34"
            value={time}
            disabled={busy}
            onChange={(event) => setTime(event.target.value)}
          />
        </FormField>
        <Button disabled={busy || seconds === null} onClick={() => savePlace(false)}>
          {t("courseDetailPage.savePlace")}
        </Button>
        {state !== "finished" ? (
          <Button disabled={busy} onClick={() => savePlace(true)}>
            {t("courseDetailPage.markFinished")}
          </Button>
        ) : null}
        {state !== "new" ? (
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setTime("");
              onChange({ path: "/progress", method: "DELETE" });
            }}
          >
            {t("courseDetailPage.markNotStarted")}
          </Button>
        ) : null}
      </div>
      {admin && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (filePath.trim()) onChange({ path: "/file", method: "PUT", body: { path: filePath.trim() } });
          }}
        >
          <FormField label={t("courseDetailPage.filePath")} htmlFor={`lesson-file-${lesson.id}`} hint={t("courseDetailPage.filePathHint")}>
            <TextInput
              id={`lesson-file-${lesson.id}`}
              className="w-96 max-w-full"
              maxLength={4096}
              value={filePath}
              disabled={busy}
              onChange={(event) => setFilePath(event.target.value)}
            />
          </FormField>
          <Button type="submit" disabled={busy || !filePath.trim()}>
            {t("courseDetailPage.attachFile")}
          </Button>
          {lesson.file ? (
            <Button variant="ghost" disabled={busy} onClick={() => onChange({ path: "/file", method: "PUT", body: { path: null } })}>
              {t("courseDetailPage.detachFile")}
            </Button>
          ) : null}
        </form>
      )}
    </li>
  );
}
