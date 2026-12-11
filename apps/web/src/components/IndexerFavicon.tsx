import { useState } from "react";
import { mixedReadScope, useSession } from "../auth.js";
import { indexerFaviconPath, indexerLetter } from "../lib/indexer-favicon.js";
export function IndexerFaviconMark({
  id,
  name,
  ready,
}: {
  id: string;
  name: string;
  ready: boolean;
}) {
  const [loaded, setLoaded] = useState(false),
    [failed, setFailed] = useState(false),
    src = ready ? indexerFaviconPath(id) : null;
  return (
    <span
      aria-hidden="true"
      className="relative inline-flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-control border border-rule bg-interactive text-meta font-medium text-ink-2"
    >
      {!loaded && indexerLetter(name)}
      {src && !failed && (
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          width={24}
          height={24}
          className={`absolute inset-0 h-full w-full object-contain ${loaded ? "opacity-100" : "opacity-0"}`}
          onLoad={() => setLoaded(true)}
          onError={() => {
            setFailed(true);
            setLoaded(false);
          }}
        />
      )}
    </span>
  );
}
export function IndexerFavicon({
  id,
  name,
  revision,
}: {
  id: string;
  name: string;
  revision: string;
}) {
  const session = useSession(),
    scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return (
    <IndexerFaviconMark
      key={JSON.stringify([id, revision, ...scope])}
      id={id}
      name={name}
      ready={session.fetchStatus === "idle"}
    />
  );
}
