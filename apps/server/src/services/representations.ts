import type { Db } from "@mediarr/database";
import { RepresentationProfileRepository, RootFolderRepository } from "@mediarr/domain";

/**
 * Seeds the representation foundation on first boot (idempotent): a root folder per video
 * domain from the configured library roots, and a default SINGLE-slot representation profile
 * per domain. A single default slot reproduces today's one-file-per-item behavior exactly —
 * multi-representation is opt-in by assigning a multi-slot profile. See ADR 0005.
 */
export async function ensureDefaultRepresentations(
  db: Db,
  libraryRoots: { movie: string; series: string }
): Promise<void> {
  const roots = new RootFolderRepository(db);
  const profiles = new RepresentationProfileRepository(db);

  const movieRootId = await roots.create({ domain: "movie", path: libraryRoots.movie, label: "Movies" });
  const seriesRootId = await roots.create({ domain: "series", path: libraryRoots.series, label: "TV" });
  // 4K/UHD roots for the Servarr HD+UHD profile (split-by-default; sibling of the HD root)
  const movie4kId = await roots.create({ domain: "movie", path: `${libraryRoots.movie}-4k`, label: "Movies 4K" });
  const series4kId = await roots.create({ domain: "series", path: `${libraryRoots.series}-4k`, label: "TV 4K" });

  const seedDefault = async (domain: string, rootFolderId: string, label: string): Promise<void> => {
    const existing = await profiles.defaultFor(domain);
    if (existing) return;
    await profiles.create({
      name: "Default (single)",
      domain,
      isDefault: true,
      slots: [
        {
          key: "default",
          label,
          qualityProfileId: null, // falls back to the domain's default quality profile
          rootFolderId,
          clientTag: null,
          required: true,
        },
      ],
    });
  };

  await seedDefault("movie", movieRootId, "Standard");
  await seedDefault("series", seriesRootId, "Standard");

  // Servarr HD+UHD profile (M20): both slots required=false, so nothing is acquired until a
  // compat persona (Seerr HD / Seerr 4K) or the user explicitly MONITORS a slot. This is what
  // lets the two Seerr personas request HD and UHD independently on one movie.
  const seedHdUhd = async (domain: string, hdRoot: string, uhdRoot: string): Promise<void> => {
    const list = await profiles.list(domain);
    if (list.some((p) => p.name === "Servarr HD+UHD")) return;
    await profiles.create({
      name: "Servarr HD+UHD",
      domain,
      isDefault: false,
      slots: [
        { key: "1080p", label: "HD", qualityProfileId: null, rootFolderId: hdRoot, clientTag: "hd", required: false },
        { key: "2160p", label: "UHD", qualityProfileId: null, rootFolderId: uhdRoot, clientTag: "uhd", required: false },
      ],
    });
  };
  await seedHdUhd("movie", movieRootId, movie4kId);
  await seedHdUhd("series", seriesRootId, series4kId);
}

/** The stable name of the built-in profile that carries the HD (1080p) and UHD (2160p) slots. */
export const SERVARR_HD_UHD_PROFILE = "Servarr HD+UHD";
