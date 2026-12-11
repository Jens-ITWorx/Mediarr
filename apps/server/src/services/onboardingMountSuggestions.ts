import { createHash } from "node:crypto";
import { lstat, opendir } from "node:fs/promises";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  containPath,
  isWithin,
  realPathAllowingMissing,
  isMediarrInternalEntryName,
  observeMountFilesystem,
  type RegisteredRoot,
} from "@mediarr/storage";

export const ONBOARDING_MOUNT_LIMITS = {
  roots: 24,
  suggestions: 32,
  entries: 5000,
  directories: 512,
  depth: 4,
} as const;
const domains = [
  "movie",
  "series",
  "music",
  "book",
  "audiobook",
  "comic",
  "podcast",
  "periodical",
  "creator",
  "rom",
  "adult",
] as const;
export type OnboardingRootDomain = (typeof domains)[number];
type Evidence =
  "configured-root" | "folder-name" | "file-types" | "mixed-or-unknown" | "unavailable";
type Family = "video" | "audio" | "audiobook" | "book" | "comic" | "pdf" | "disc" | "rom";
type Filesystem = {
  status: "observed" | "unsupported-platform" | "unavailable";
  type: string | null;
  pooled: boolean | null;
};
export interface OnboardingRootSuggestion {
  id: string;
  rootId: string;
  relativePath: string;
  path: string;
  suggestedDomain: OnboardingRootDomain | null;
  fileCount: number | null;
  countComplete: boolean;
  evidence: Evidence;
  filesystem: Filesystem;
  writable: boolean;
}
const extensionPairs = (family: Family, values: string[]): [string, Family][] =>
  values.map((ext): [string, Family] => [`.${ext}`, family]);
const extensions = new Map<string, Family>([
  ...extensionPairs("video", [
    "mkv",
    "mp4",
    "avi",
    "m4v",
    "ts",
    "webm",
    "wmv",
    "mov",
    "mpg",
    "mpeg",
  ]),
  ...extensionPairs("audio", ["mp3", "flac", "m4a", "opus", "ogg", "wav", "aac"]),
  ...extensionPairs("audiobook", ["m4b"]),
  ...extensionPairs("book", ["epub", "mobi", "azw3"]),
  ...extensionPairs("comic", ["cbz", "cbr", "cb7", "cbt"]),
  ...extensionPairs("pdf", ["pdf"]),
  ...extensionPairs("disc", ["iso", "chd"]),
  ...extensionPairs("rom", [
    "gba",
    "gbc",
    "gb",
    "nds",
    "3ds",
    "n64",
    "z64",
    "v64",
    "nes",
    "sfc",
    "smc",
    "gen",
    "md",
    "pce",
  ]),
]);
const aliases: Readonly<Record<OnboardingRootDomain, readonly string[]>> = {
  movie: ["movie", "movies", "film", "films", "filmen"],
  series: ["tv", "series", "shows", "television", "serien"],
  music: ["music", "muziek", "musique", "musik"],
  book: ["books", "book", "boeken", "ebooks", "ebook"],
  audiobook: ["audiobooks", "audiobook", "luisterboeken", "hoerbucher", "hörbücher"],
  comic: ["comics", "comic", "strips", "manga"],
  podcast: ["podcasts", "podcast"],
  periodical: ["periodicals", "magazines", "tijdschriften", "newspapers"],
  creator: ["creators", "makers", "webvideo", "youtube"],
  rom: ["games", "game", "roms", "rom"],
  adult: ["adult", "xxx", "porn", "volwassen"],
};
function nameDomain(value: string): OnboardingRootDomain | null {
  const words = value
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const found = domains.filter((domain) => aliases[domain].some((alias) => words.includes(alias)));
  return found.length === 1 ? found[0]! : null;
}
const normalizeDomain = (domain: string | undefined): OnboardingRootDomain | null =>
  domain === "episode" ? "series" : (domains.find((item) => item === domain) ?? null);
const canonicalPath = (value: string) =>
  process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const internal = (name: string) =>
  name.startsWith(".") ||
  isMediarrInternalEntryName(name) ||
  ["$recycle.bin", "system volume information", "@eadir", "#recycle", "lost+found"].includes(
    name.toLowerCase()
  );
const privateRoot = (root: RegisteredRoot) =>
  root.id === "library:adult" || root.domain === "adult";
type Identity = { dev: string; ino: string };
const same = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino;

function proposalDomain(
  hint: OnboardingRootDomain | null,
  evidence: Evidence,
  families: Map<Family, number>,
  episodic: number,
  conflict: boolean
): { domain: OnboardingRootDomain | null; evidence: Evidence } {
  const total = [...families.values()].reduce((sum, value) => sum + value, 0);
  if (conflict) return { domain: null, evidence: "mixed-or-unknown" };
  const compatible: Record<OnboardingRootDomain, readonly Family[]> = {
    movie: ["video", "disc"],
    series: ["video"],
    music: ["audio"],
    audiobook: ["audio", "audiobook"],
    book: ["book", "pdf"],
    comic: ["comic"],
    podcast: ["audio"],
    periodical: ["pdf", "book", "comic"],
    creator: ["video", "audio"],
    rom: ["rom", "disc"],
    adult: ["video"],
  };
  if (
    hint &&
    [...families.keys()].every((family) => compatible[hint].includes(family)) &&
    !(hint === "movie" && episodic > 0)
  )
    return { domain: hint, evidence };
  if (hint) return { domain: null, evidence: "mixed-or-unknown" };
  if (total > 0 && families.size === 1) {
    const family = families.keys().next().value;
    if (family === "book" || family === "comic" || family === "audiobook" || family === "rom")
      return { domain: family, evidence: "file-types" };
    if (family === "video" && episodic === total)
      return { domain: "series", evidence: "file-types" };
  }
  return { domain: null, evidence: "mixed-or-unknown" };
}

/** Registered mount metadata only. This function never inspects a parent, media bytes or an arbitrary request path. */
export async function onboardingMountSuggestions(input: {
  roots: readonly RegisteredRoot[];
  adult: boolean;
  rootId?: string;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  observeFilesystem?: typeof observeMountFilesystem;
  /** Tests may lower ceilings; no request can increase or configure them. */
  budget?: { entries?: number; directories?: number; milliseconds?: number };
}) {
  input.signal?.throwIfAborted();
  const platform = input.platform ?? process.platform;
  const roots = input.roots.map((root) => ({
    ...root,
    ...(root.excludedPaths ? { excludedPaths: [...root.excludedPaths] } : {}),
  }));
  if (
    input.rootId &&
    !roots.some(
      (root) =>
        root.id === input.rootId &&
        ["library", "downloads", "import"].includes(root.kind) &&
        (input.adult || !privateRoot(root))
    )
  )
    throw new AppError(ErrorCode.NOT_FOUND, "Registered mount not found.", 404);
  const reasons = new Set<string>();
  const suggestions: OnboardingRootSuggestion[] = [];
  const entryLimit = Math.min(
    ONBOARDING_MOUNT_LIMITS.entries,
    Math.max(1, input.budget?.entries ?? ONBOARDING_MOUNT_LIMITS.entries)
  );
  const directoryLimit = Math.min(
    ONBOARDING_MOUNT_LIMITS.directories,
    Math.max(1, input.budget?.directories ?? ONBOARDING_MOUNT_LIMITS.directories)
  );
  const deadline = Date.now() + Math.min(3000, Math.max(1, input.budget?.milliseconds ?? 3000));
  let entries = 0,
    directories = 0;
  const available = () => {
    input.signal?.throwIfAborted();
    if (Date.now() >= deadline) {
      reasons.add("time-limit");
      return false;
    }
    if (entries >= entryLimit) {
      reasons.add("entry-limit");
      return false;
    }
    return true;
  };
  const hidden: { path: string; real: string; identity: Identity | null }[] = [];
  if (!input.adult)
    for (const root of roots.filter(privateRoot)) {
      let real = path.resolve(root.path);
      let identity: Identity | null = null;
      try {
        real = await realPathAllowingMissing(root.path);
        const info = await lstat(root.path, { bigint: true });
        identity = { dev: String(info.dev), ino: String(info.ino) };
      } catch {
        /* Still hide its declared namespace. */
      }
      hidden.push({ path: path.resolve(root.path), real, identity });
    }
  const concealed = (absolute: string, real: string, identity?: Identity) =>
    !input.adult &&
    (nameDomain(path.basename(absolute)) === "adult" ||
      hidden.some(
        (root) =>
          isWithin(root.path, absolute) ||
          isWithin(root.real, real) ||
          Boolean(identity && root.identity && same(identity, root.identity))
      ));
  async function directoryProof(folder: string, root: RegisteredRoot): Promise<Identity> {
    const contained = await containPath(folder, [root]);
    const relative = path.relative(path.resolve(root.path), contained.absolutePath);
    let current = path.resolve(root.path);
    for (const part of ["", ...relative.split(path.sep).filter(Boolean)]) {
      current = part ? path.join(current, part) : current;
      const info = await lstat(current, { bigint: true });
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("unavailable");
    }
    const info = await lstat(contained.absolutePath, { bigint: true });
    const identity = { dev: String(info.dev), ino: String(info.ino) };
    if (concealed(contained.absolutePath, contained.realPath, identity)) throw new Error("hidden");
    return identity;
  }
  async function filesystem(folder: string): Promise<Filesystem> {
    if (platform !== "linux") return { status: "unsupported-platform", type: null, pooled: null };
    try {
      const mount = await (input.observeFilesystem ?? observeMountFilesystem)(folder);
      if (mount) return { status: "observed", type: mount.type, pooled: mount.pooled };
    } catch {
      /* Mount facts stay unknown. */
    }
    return { status: "unavailable", type: null, pooled: null };
  }
  async function count(folder: string, root: RegisteredRoot, directOnly = false) {
    const families = new Map<Family, number>();
    let total = 0,
      episodic = 0,
      complete = true;
    const initial = await directoryProof(folder, root);
    const queue = [{ path: folder, depth: 0 }];
    while (queue.length) {
      if (!available()) {
        complete = false;
        break;
      }
      if (directories >= directoryLimit) {
        reasons.add("directory-limit");
        complete = false;
        break;
      }
      const next = queue.shift()!;
      let proof: Identity;
      try {
        proof = await directoryProof(next.path, root);
      } catch {
        complete = false;
        continue;
      }
      directories++;
      const dir = await opendir(next.path);
      try {
        if (!same(proof, await directoryProof(next.path, root))) throw new Error("changed");
        while (available()) {
          const entry = await dir.read();
          if (!entry) break;
          entries++;
          if (internal(entry.name) || entry.isSymbolicLink()) continue;
          const file = path.join(next.path, entry.name);
          const contained = await containPath(file, [root]).catch(() => null);
          if (!contained || concealed(file, contained.realPath)) continue;
          const info = await lstat(file, { bigint: true }).catch(() => null);
          if (!info || info.isSymbolicLink()) {
            complete = false;
            continue;
          }
          if (info.isDirectory()) {
            if (directOnly) continue;
            if (next.depth >= ONBOARDING_MOUNT_LIMITS.depth) {
              reasons.add("depth-limit");
              complete = false;
              continue;
            }
            if (
              !concealed(file, contained.realPath, { dev: String(info.dev), ino: String(info.ino) })
            )
              queue.push({ path: file, depth: next.depth + 1 });
            continue;
          }
          if (!info.isFile()) continue;
          const family = extensions.get(path.extname(entry.name).toLowerCase());
          if (!family) continue;
          families.set(family, (families.get(family) ?? 0) + 1);
          total++;
          if (
            family === "video" &&
            /(?:\bS\d{1,3}E\d{1,4}(?:E\d{1,4})*\b|\b\d{1,2}x\d{1,3}\b)/i.test(
              entry.name.replace(/[._-]/g, " ")
            )
          )
            episodic++;
        }
        if (!available()) complete = false;
        if (!same(proof, await directoryProof(next.path, root))) throw new Error("changed");
      } finally {
        await dir.close();
      }
    }
    if (!same(initial, await directoryProof(folder, root))) throw new Error("changed");
    return { families, total, episodic, complete };
  }
  const visible = roots.filter(
    (root) =>
      ["library", "downloads", "import"].includes(root.kind) && (input.adult || !privateRoot(root))
  );
  const selected = input.rootId ? visible.filter((root) => root.id === input.rootId) : visible;
  if (input.rootId && !selected.length)
    throw new AppError(ErrorCode.NOT_FOUND, "Registered mount not found.", 404);
  const unique = new Map<string, typeof selected>();
  for (const root of selected) {
    const key = canonicalPath(root.path);
    unique.set(key, [...(unique.get(key) ?? []), root]);
  }
  if (unique.size > ONBOARDING_MOUNT_LIMITS.roots) reasons.add("root-limit");
  if (!unique.size) reasons.add("no-registered-roots");
  for (const declarations of [...unique.values()].slice(0, ONBOARDING_MOUNT_LIMITS.roots)) {
    if (suggestions.length >= ONBOARDING_MOUNT_LIMITS.suggestions) {
      reasons.add("suggestion-limit");
      break;
    }
    if (!available()) break;
    const root = declarations[0]!;
    const hints = new Set(
      declarations
        .map((item) => normalizeDomain(item.domain))
        .filter((domain): domain is OnboardingRootDomain => domain !== null)
    );
    const configured = hints.size === 1 ? [...hints][0]! : null;
    const named = nameDomain(path.basename(root.path));
    try {
      await directoryProof(root.path, root);
    } catch (error) {
      if (error instanceof Error && error.message === "hidden") continue;
      reasons.add("unavailable");
      suggestions.push({
        id: createHash("sha256").update(`${root.id}\0`).digest("hex").slice(0, 24),
        rootId: root.id,
        relativePath: "",
        path: path.resolve(root.path),
        suggestedDomain: null,
        fileCount: null,
        countComplete: false,
        evidence: "unavailable",
        filesystem: {
          status: platform === "linux" ? "unavailable" : "unsupported-platform",
          type: null,
          pooled: null,
        },
        writable: false,
      });
      continue;
    }
    const folders: { path: string; direct: boolean }[] = [];
    if (configured || named || hints.size > 1)
      folders.push({ path: path.resolve(root.path), direct: false });
    else {
      // Count direct media first, so a large flat mount still reports a useful lower bound.
      const direct = await count(path.resolve(root.path), root, true);
      if (direct.total > 0 || !direct.complete) {
        const inferred = proposalDomain(
          null,
          "file-types",
          direct.families,
          direct.episodic,
          false
        );
        suggestions.push({
          id: createHash("sha256").update(`${root.id}\0`).digest("hex").slice(0, 24),
          rootId: root.id,
          relativePath: "",
          path: path.resolve(root.path),
          suggestedDomain: inferred.domain,
          fileCount: direct.total,
          countComplete: direct.complete,
          evidence: inferred.evidence,
          filesystem: await filesystem(root.path),
          writable: declarations.every((item) => item.kind === "library" && item.writable),
        });
      }
      const dir = await opendir(root.path);
      try {
        while (available()) {
          const entry = await dir.read();
          if (!entry) break;
          entries++;
          if (internal(entry.name) || entry.isSymbolicLink() || !entry.isDirectory()) continue;
          const candidate = path.join(path.resolve(root.path), entry.name);
          try {
            await directoryProof(candidate, root);
          } catch {
            continue;
          }
          folders.push({ path: candidate, direct: false });
          if (folders.length + suggestions.length >= ONBOARDING_MOUNT_LIMITS.suggestions) {
            reasons.add("suggestion-limit");
            break;
          }
        }
      } finally {
        await dir.close();
      }
    }
    for (const folder of folders) {
      if (suggestions.length >= ONBOARDING_MOUNT_LIMITS.suggestions) {
        reasons.add("suggestion-limit");
        break;
      }
      if (!available()) break;
      const hint = configured ?? nameDomain(path.basename(folder.path));
      if (hint === "adult" && !input.adult) continue;
      try {
        const observed = await count(folder.path, root, folder.direct);
        if (folder.direct && observed.total === 0) continue;
        if (!hint && observed.total === 0 && observed.complete) continue;
        const inferred = proposalDomain(
          hint,
          configured ? "configured-root" : "folder-name",
          observed.families,
          observed.episodic,
          hints.size > 1
        );
        const relativePath = path
          .relative(path.resolve(root.path), folder.path)
          .split(path.sep)
          .join("/");
        suggestions.push({
          id: createHash("sha256").update(`${root.id}\0${relativePath}`).digest("hex").slice(0, 24),
          rootId: root.id,
          relativePath,
          path: folder.path,
          suggestedDomain: inferred.domain,
          fileCount: observed.total,
          countComplete: observed.complete,
          evidence: inferred.evidence,
          filesystem: await filesystem(folder.path),
          writable: declarations.every((item) => item.kind === "library" && item.writable),
        });
      } catch {
        reasons.add("unavailable");
      }
    }
  }
  input.signal?.throwIfAborted();
  return {
    suggestions,
    incomplete: reasons.size > 0 || suggestions.some((row) => !row.countComplete),
    reasons: [...reasons].sort(),
    limits: ONBOARDING_MOUNT_LIMITS,
  };
}
