/**
 * Courses (service matrix "Cursussen"): the order of modules and lessons as the page edits it, and
 * the resume times an account types. The server stores the order with one `PUT /courses/:id/order`
 * that names every lesson exactly once; these helpers build that layout from one arrow click.
 */
export interface CourseLessonProgress {
  positionSeconds: number;
  durationSeconds: number | null;
  finished: boolean;
  updatedAt: string;
}
export interface CourseLesson {
  id: string;
  title: string;
  position: number;
  file: { id: string; path: string; sizeBytes: number; missing: boolean } | null;
  progress: CourseLessonProgress | null;
}
export interface CourseModule {
  name: string | null;
  position: number;
  lessons: CourseLesson[];
}
export interface CourseResume {
  lessonId: string;
  title: string;
  moduleName: string | null;
  positionSeconds: number;
  reason: "resume" | "next";
}
export interface CourseDetail {
  identityId: string;
  title: string;
  description: string | null;
  modules: CourseModule[];
  lessons: number;
  finished: number;
  resume: CourseResume | null;
}
export interface CourseSummary {
  identityId: string;
  title: string;
  description: string | null;
  lessons: number;
  finished: number;
  resume: CourseResume | null;
}
export interface CourseLayout {
  name: string | null;
  lessonIds: string[];
}

export function courseLayout(modules: readonly CourseModule[]): CourseLayout[] {
  return modules.map((module) => ({ name: module.name, lessonIds: module.lessons.map((lesson) => lesson.id) }));
}

/**
 * Moves one lesson one place up (-1) or down (+1). At the edge of a module it moves into the
 * neighbouring module (to its end when going up, to its start when going down). Returns null when
 * the lesson is already first or last in the course, or is unknown.
 */
export function moveLesson(layout: readonly CourseLayout[], lessonId: string, delta: -1 | 1): CourseLayout[] | null {
  const next = layout.map((module) => ({ name: module.name, lessonIds: [...module.lessonIds] }));
  const moduleIndex = next.findIndex((module) => module.lessonIds.includes(lessonId));
  if (moduleIndex < 0) return null;
  const lessons = next[moduleIndex]!.lessonIds;
  const index = lessons.indexOf(lessonId);
  const target = index + delta;
  if (target >= 0 && target < lessons.length) {
    lessons.splice(index, 1);
    lessons.splice(target, 0, lessonId);
    return next;
  }
  const neighbour = next[moduleIndex + delta];
  if (!neighbour) return null;
  lessons.splice(index, 1);
  if (delta < 0) neighbour.lessonIds.push(lessonId);
  else neighbour.lessonIds.unshift(lessonId);
  return next.filter((module) => module.lessonIds.length > 0);
}

/** Moves a whole module one place up or down; null at the edge. */
export function moveModule(layout: readonly CourseLayout[], moduleIndex: number, delta: -1 | 1): CourseLayout[] | null {
  const target = moduleIndex + delta;
  if (moduleIndex < 0 || moduleIndex >= layout.length || target < 0 || target >= layout.length) return null;
  const next = layout.map((module) => ({ name: module.name, lessonIds: [...module.lessonIds] }));
  const [moved] = next.splice(moduleIndex, 1);
  next.splice(target, 0, moved!);
  return next;
}

/** "12:34", "1:02:03" or a plain number of seconds; null when it is not a time. */
export function parseResumeTime(input: string): number | null {
  const text = input.trim();
  if (/^\d{1,7}$/.test(text)) return Number(text);
  const parts = /^(?:(\d{1,4}):)?(\d{1,4}):(\d{2})$/.exec(text);
  if (!parts) return null;
  const [hours, minutes, seconds] = [Number(parts[1] ?? 0), Number(parts[2]), Number(parts[3])];
  if (seconds >= 60 || (parts[1] !== undefined && minutes >= 60)) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

export function formatResumeTime(totalSeconds: number): string {
  const total = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

/** The lesson state shown next to a lesson for the signed-in account. */
export function lessonState(progress: CourseLessonProgress | null): "finished" | "started" | "new" {
  if (progress?.finished) return "finished";
  return progress && progress.positionSeconds > 0 ? "started" : "new";
}
