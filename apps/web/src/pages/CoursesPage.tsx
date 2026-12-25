import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { LIST_STALE_TIME_MS } from "../lib/library-list.js";
import { formatResumeTime, type CourseDetail, type CourseSummary } from "../lib/course-progress.js";
import { Button, EmptyState, FormField, PageHeader, Panel, StateChip, TextInput } from "../components/ui/index.js";

/**
 * Courses (service matrix "Cursussen"): courses are entered by hand. Every account sees its own
 * progress and can continue where it left off; administrators add courses here and build the
 * lessons on the course page.
 */
export function CoursesPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const courses = useQuery({
    queryKey: ["courses"],
    queryFn: ({ signal }) => api<{ courses: CourseSummary[] }>("/courses", { signal }),
    staleTime: LIST_STALE_TIME_MS,
  });
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const create = useMutation({
    mutationFn: () =>
      api<CourseDetail>("/courses", {
        method: "POST",
        body: JSON.stringify({ title: title.trim(), description: description.trim() || null }),
      }),
    onSuccess: async (course) => {
      setTitle("");
      setDescription("");
      await qc.invalidateQueries({ queryKey: ["courses"] });
      await navigate({ to: "/courses/$id", params: { id: course.identityId } });
    },
  });
  const onCreate = (event: FormEvent) => {
    event.preventDefault();
    if (title.trim()) create.mutate();
  };

  return (
    <div className="mx-auto max-w-[1600px] space-y-6 px-3 pb-12 md:px-4">
      <PageHeader title={t("nav.courses")} subtitle={t("coursesPage.subtitle")} />
      {admin && (
        <Panel title={t("coursesPage.addTitle")} description={t("coursesPage.addHint")}>
          <form className="flex flex-wrap items-end gap-3" onSubmit={onCreate}>
            <FormField label={t("coursesPage.courseTitle")} htmlFor="course-title">
              <TextInput
                id="course-title"
                className="w-72 max-w-full"
                value={title}
                maxLength={300}
                disabled={create.isPending}
                onChange={(event) => setTitle(event.target.value)}
              />
            </FormField>
            <FormField label={t("coursesPage.description")} htmlFor="course-description">
              <TextInput
                id="course-description"
                className="w-96 max-w-full"
                value={description}
                maxLength={4000}
                disabled={create.isPending}
                onChange={(event) => setDescription(event.target.value)}
              />
            </FormField>
            <Button type="submit" variant="primary" disabled={!title.trim() || create.isPending}>
              {create.isPending ? t("coursesPage.adding") : t("coursesPage.add")}
            </Button>
          </form>
          {create.isError && (
            <p role="alert" className="mt-2 text-ui text-danger">
              {create.error.message}
            </p>
          )}
        </Panel>
      )}
      {courses.isError ? (
        <p role="alert" className="text-ui text-danger">
          {t("coursesPage.loadFailed", { message: courses.error.message })}
        </p>
      ) : courses.isSuccess && courses.data.courses.length === 0 ? (
        <EmptyState
          title={t("coursesPage.emptyTitle")}
          description={admin ? t("coursesPage.emptyAdmin") : t("coursesPage.emptyViewer")}
          action={
            admin ? (
              <Button variant="primary" onClick={() => document.getElementById("course-title")?.focus()}>
                {t("coursesPage.add")}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <ul className="divide-y divide-rule border-y border-rule">
          {(courses.data?.courses ?? []).map((course) => (
            <li key={course.identityId} className="flex flex-wrap items-center gap-3 py-3">
              <div className="min-w-0 flex-1">
                <Link
                  to="/courses/$id"
                  params={{ id: course.identityId }}
                  className="font-medium text-ink underline-offset-2 hover:underline"
                >
                  {course.title}
                </Link>
                {course.description ? <p className="truncate text-meta text-ink-3">{course.description}</p> : null}
              </div>
              <span className="text-meta text-ink-2">
                {t("coursesPage.lessonsFinished", { finished: course.finished, lessons: course.lessons })}
              </span>
              {course.lessons > 0 && course.resume === null ? (
                <StateChip tone="success">{t("coursesPage.done")}</StateChip>
              ) : course.resume ? (
                <Link
                  to="/courses/$id"
                  params={{ id: course.identityId }}
                  hash={`lesson-${course.resume.lessonId}`}
                  className="text-meta text-accent underline"
                >
                  {course.resume.reason === "resume"
                    ? t("coursesPage.continueAt", { lesson: course.resume.title, time: formatResumeTime(course.resume.positionSeconds) })
                    : t("coursesPage.startWith", { lesson: course.resume.title })}
                </Link>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
