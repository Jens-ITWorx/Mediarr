import { describe, expect, it } from "vitest";
import {
  courseLayout,
  formatResumeTime,
  lessonState,
  moveLesson,
  moveModule,
  parseResumeTime,
  type CourseModule,
} from "./course-progress.js";

const modules: CourseModule[] = [
  {
    name: "Basics",
    position: 0,
    lessons: [
      { id: "a", title: "A", position: 0, file: null, progress: null },
      { id: "b", title: "B", position: 1, file: null, progress: null },
    ],
  },
  { name: "Projects", position: 1, lessons: [{ id: "c", title: "C", position: 0, file: null, progress: null }] },
];

describe("course order", () => {
  const layout = courseLayout(modules);

  it("names every lesson once, module by module", () => {
    expect(layout).toEqual([
      { name: "Basics", lessonIds: ["a", "b"] },
      { name: "Projects", lessonIds: ["c"] },
    ]);
  });

  it("moves a lesson within its module", () => {
    expect(moveLesson(layout, "b", -1)).toEqual([
      { name: "Basics", lessonIds: ["b", "a"] },
      { name: "Projects", lessonIds: ["c"] },
    ]);
  });

  it("moves a lesson across a module edge and drops a module left empty", () => {
    expect(moveLesson(layout, "b", 1)).toEqual([
      { name: "Basics", lessonIds: ["a"] },
      { name: "Projects", lessonIds: ["b", "c"] },
    ]);
    expect(moveLesson(layout, "c", -1)).toEqual([{ name: "Basics", lessonIds: ["a", "b", "c"] }]);
  });

  it("refuses to move past the start or end of the course and leaves the input alone", () => {
    expect(moveLesson(layout, "a", -1)).toBeNull();
    expect(moveLesson(layout, "c", 1)).toBeNull();
    expect(moveLesson(layout, "unknown", 1)).toBeNull();
    expect(layout[0]!.lessonIds).toEqual(["a", "b"]);
  });

  it("moves whole modules", () => {
    expect(moveModule(layout, 1, -1)).toEqual([
      { name: "Projects", lessonIds: ["c"] },
      { name: "Basics", lessonIds: ["a", "b"] },
    ]);
    expect(moveModule(layout, 0, -1)).toBeNull();
    expect(moveModule(layout, 1, 1)).toBeNull();
  });
});

describe("resume time", () => {
  it("reads minutes, hours and plain seconds", () => {
    expect(parseResumeTime("12:34")).toBe(754);
    expect(parseResumeTime(" 1:02:03 ")).toBe(3723);
    expect(parseResumeTime("90")).toBe(90);
    expect(parseResumeTime("0:00")).toBe(0);
  });

  it("refuses text that is not a time", () => {
    for (const bad of ["", "abc", "1:60", "1:61:00", "12:3", "-5"]) expect(parseResumeTime(bad), bad).toBeNull();
  });

  it("writes the time back the same way", () => {
    expect(formatResumeTime(754)).toBe("12:34");
    expect(formatResumeTime(3723)).toBe("1:02:03");
    expect(formatResumeTime(0)).toBe("0:00");
    expect(parseResumeTime(formatResumeTime(3723))).toBe(3723);
  });

  it("names the lesson state", () => {
    expect(lessonState(null)).toBe("new");
    expect(lessonState({ positionSeconds: 0, durationSeconds: null, finished: false, updatedAt: "x" })).toBe("new");
    expect(lessonState({ positionSeconds: 5, durationSeconds: null, finished: false, updatedAt: "x" })).toBe("started");
    expect(lessonState({ positionSeconds: 5, durationSeconds: null, finished: true, updatedAt: "x" })).toBe("finished");
  });
});
