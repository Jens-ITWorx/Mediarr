import type { AddDownloadInput } from "./types.js";

export const SCOPED_FILM_PILOT_CATEGORY = "mediarr-captain-pilot";

export type ScopedFilmPilotAddInput = Pick<AddDownloadInput, "fileContent" | "fileName" | "url">;

export interface ScopedFilmPilotBinding {
  expectedInfohash: string;
  expectedSavePath: string;
  verifyMappedPaths(
    savePath: string,
    contentPath: string,
    files: readonly string[]
  ): Promise<boolean>;
}

export interface ScopedFilmPilotEvidence {
  externalId: string;
  category: typeof SCOPED_FILM_PILOT_CATEGORY;
  savePath: string;
  contentPath: string;
  files: readonly string[];
  paused: boolean;
  nativeState: string;
}

type Disposition =
  "not-submitted" | "submission-unknown" | "paused" | "pause-unconfirmed" | "resume-unknown";

export class ScopedFilmPilotError extends Error {
  readonly code = "SCOPED_FILM_PILOT_REFUSED";

  constructor(
    readonly reason: string,
    readonly externalId: string,
    readonly disposition: Disposition
  ) {
    super(`Deluge film pilot: ${reason} (${disposition})`);
    this.name = "ScopedFilmPilotError";
  }
}
