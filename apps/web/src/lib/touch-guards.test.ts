import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { autoFocusWithFinePointer } from "./pointer.js";

const src = join(dirname(fileURLToPath(import.meta.url)), "..");

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx$/.test(name) && !name.includes(".test.") ? [path] : [];
  });
}

const files = sources(src).map((path) => ({
  path: relative(src, path).replaceAll("\\", "/"),
  text: readFileSync(path, "utf8"),
}));

describe("touch screens", () => {
  it("never hides an action until hover (MA063)", () => {
    // Revealing on hover is fine for decoration only; a control would not exist on a phone.
    const offenders = files.flatMap(({ path, text }) =>
      text
        .split("\n")
        .filter((line) => /group-hover:(opacity-100|visible|block|flex|inline-flex)\b/.test(line))
        .filter((line) => !line.includes("pointer-events-none"))
        // Only something that is hidden until hover counts; a dimmed poster that brightens is still there.
        .filter((line) => /(^|[s"`])(opacity-0|invisible|hidden)/.test(line))
        .map((line) => `${path}: ${line.trim()}`)
    );
    expect(offenders).toEqual([]);
  });

  it("opens the keyboard by itself only where typing is the whole task (MA062)", () => {
    // Search steps, sign-in and password re-entry: typing is the only action. Form dialogs use autoFocusWithFinePointer().
    const typingOnly = new Set([
      "components/AddTitleFlow.tsx",
      "components/BackupDownloadButton.tsx",
      "components/DownloadClientCredentials.tsx",
      "components/MusicRenditionTagCopy.tsx",
      "components/SavedViews.tsx",
      "pages/AudiobooksLibraryPage.tsx",
      "pages/BooksLibraryPage.tsx",
      "pages/CreatorsLibraryPage.tsx",
      "pages/LoginPage.tsx",
      "pages/MusicLibraryPage.tsx",
      "pages/PodcastsLibraryPage.tsx",
    ]);
    const bare = files
      .filter(({ text }) => /\bautoFocus\b(?!=)/.test(text))
      .map(({ path }) => path)
      .filter((path) => !typingOnly.has(path));
    expect(bare).toEqual([]);
  });

  it("focuses form fields unless the pointer is coarse", () => {
    expect(autoFocusWithFinePointer()).toBe(true);
  });
});
