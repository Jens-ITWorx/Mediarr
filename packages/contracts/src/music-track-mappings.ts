import { z } from "zod";

export const musicTrackMappingsParamsSchema = z.object({ albumId: z.string().uuid() }).strict();

/** Database mappings only: no physical availability, quality or acquisition proof. */
export interface MusicTrackMappingsSnapshot {
  albumId: string;
  artistId: string;
  title: string;
  editions: {
    id: string;
    name: string | null;
    isDefault: boolean;
    discCount: number;
    tracks: {
      id: string;
      discNumber: number;
      trackNumber: number;
      title: string;
      monitored: boolean;
      mappedFileCount: number;
    }[];
  }[];
}
