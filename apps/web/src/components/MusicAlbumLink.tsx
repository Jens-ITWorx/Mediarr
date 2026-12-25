import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";

/**
 * An album in the music library opens its artist's page, where the album's tracks, editions and
 * files live. Without a known artist (an older server) the album stays plain text.
 */
export function MusicAlbumLink({
  artistId,
  className,
  children,
}: {
  artistId: string | null | undefined;
  className?: string;
  children?: ReactNode;
}) {
  if (!artistId) return <>{children}</>;
  return (
    <Link to="/music/artists/$id" params={{ id: artistId }} className={className}>
      {children}
    </Link>
  );
}
