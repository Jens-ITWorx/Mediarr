import { createHash } from "node:crypto";
import { isMusicAudioExtension } from "@mediarr/contracts";
import { musicFilenameEvidence } from "./music-filename-evidence.js";
import type { WantedTrack } from "./matching.js";
import type { PeerCandidate } from "./types.js";

const normalized = (path: string) => path.replace(/\\/g, "/");
const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
const audio = (file: PeerCandidate["files"][number]) => !!file.extension && isMusicAudioExtension(file.extension);
const safePath = (path: string) => path.length > 0 && path.length <= 4096 &&
  !/[\u0000-\u001f\u007f-\u009f]/.test(path) && !path.includes("//") &&
  !path.split("/").some((part) => part === "." || part === "..");

/** Additional search claims, not codec/identity authority or remote-to-local path mappings. */
export function addDiscFolderCandidates(candidates: PeerCandidate[], editionTracks: WantedTrack[]): PeerCandidate[] {
  const discs = [...new Set(editionTracks.map((track) => track.discNumber))].sort((a, b) => a - b);
  if (discs.length < 2 || discs.length > 100 || editionTracks.length > 10_000 ||
    discs.some((disc) => !Number.isSafeInteger(disc) || disc < 1) || candidates.length > 5000) return candidates;
  const siblings = new Map<string, PeerCandidate[]>();
  const byFolder = new Map<string, PeerCandidate[]>();
  for (const candidate of candidates) {
    if (candidate.folder.length > 4096 || !candidate.username || candidate.username.length > 512 || /[\u0000-\u001f\u007f-\u009f]/.test(candidate.username)) continue;
    const folder = normalized(candidate.folder);
    const key = `${candidate.username}\0${folder}`;
    const sameFolder = byFolder.get(key) ?? [];
    sameFolder.push(candidate);
    byFolder.set(key, sameFolder);
    if (!safePath(folder) || !folder.includes("/")) continue;
    const parentKey = `${candidate.username}\0${parentOf(folder)}`;
    const sameParent = siblings.get(parentKey) ?? [];
    sameParent.push(candidate);
    siblings.set(parentKey, sameParent);
  }
  const aggregates: PeerCandidate[] = [];
  for (const [key, sources] of siblings) {
    if (sources.some((candidate) => candidate.files.length > 5000)) continue;
    const children = sources.filter((candidate) => candidate.files.some(audio));
    if (children.length !== discs.length) continue;
    const numbered = children.map((candidate) => {
      const folder = normalized(candidate.folder);
      const marker = /^(?:cd|disc|disk)\s*0*(\d+)$/i.exec(folder.slice(folder.lastIndexOf("/") + 1).trim());
      return { candidate, disc: marker ? Number(marker[1]) : null };
    }).sort((a, b) => (a.disc ?? 0) - (b.disc ?? 0));
    if (numbered.some((entry, index) => entry.disc !== discs[index])) continue;
    const parent = parentOf(normalized(children[0]!.folder));
    if (!parent || parent === "@@" || !safePath(parent)) continue;
    const roots = byFolder.get(key) ?? [];
    if (roots.length > 1 || roots.some((candidate) => candidate.files.length > 5000 || candidate.files.some(audio))) continue;
    const ordered = [...numbered.map((entry) => entry.candidate), ...roots];
    if (ordered.reduce((sum, candidate) => sum + candidate.files.length, 0) > 5000) continue;
    const files = ordered.flatMap((candidate) => candidate.files);
    if (files.length > 5000 || files.length === 0) continue;
    const paths = new Set<string>(), basenames = new Set<string>();
    let invalid = false;
    for (const candidate of ordered) for (const file of candidate.files) {
      const path = normalized(file.filename);
      if (!safePath(path) || parentOf(path) !== normalized(candidate.folder) ||
        !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0 || paths.has(path.toLowerCase())) {
        invalid = true; break;
      }
      paths.add(path.toLowerCase());
      if (audio(file)) {
        const claim = musicFilenameEvidence(file.filename);
        const basename = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
        const disc = numbered.find((entry) => entry.candidate === candidate)?.disc;
        // The durable import retains flat-batch basename association. A collision cannot
        // acquire independent discs safely, even if today's peer keeps directory structure.
        if (claim.conflict || claim.discNumber !== disc || basenames.has(basename)) {
          invalid = true; break;
        }
        basenames.add(basename);
      }
    }
    const totalSizeBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
    if (invalid || !Number.isSafeInteger(totalSizeBytes)) continue;
    const first = children[0]!;
    const conservative = (values: (number | null)[], pick: (...values: number[]) => number) =>
      values.every((value): value is number => value !== null && Number.isFinite(value) && value >= 0) ? pick(...values) : null;
    aggregates.push({
      ...first,
      id: `discs-${createHash("sha256").update(JSON.stringify([first.username, parent, numbered.map((entry) => entry.candidate.id)])).digest("hex")}`,
      folder: parent,
      files: files.map((file) => ({ ...file })),
      totalSizeBytes,
      audioFileCount: files.filter(audio).length,
      online: ordered.every((candidate) => candidate.online),
      hasFreeUploadSlot: ordered.every((candidate) => candidate.hasFreeUploadSlot),
      uploadSpeed: conservative(ordered.map((candidate) => candidate.uploadSpeed), Math.min),
      queueLength: conservative(ordered.map((candidate) => candidate.queueLength), Math.max),
      observedAt: ordered.map((candidate) => candidate.observedAt).sort().at(-1)!,
    });
  }
  return [...candidates, ...aggregates];
}
