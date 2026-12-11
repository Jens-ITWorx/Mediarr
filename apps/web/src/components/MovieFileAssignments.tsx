import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  movieAssignmentLabel,
  movieAssignmentPath,
  type MovieAssignmentTarget,
} from "../lib/series-file-assignments.js";
import { FileAssignmentsManager } from "./SeriesFileAssignments.js";
import { Button } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { t } from "../i18n/messages.js";

export function MovieFileAssignments({
  movieId,
  movieTitle,
}: {
  movieId: string;
  movieTitle: string;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const close = () => {
    if (!busy) setOpen(false);
  };

  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>{t("movieFileAssignments.manageMovieFiles")}</Button>
      <WorkspaceDialog
        open={open}
        onClose={close}
        title={t("movieFileAssignments.manageMovieFiles2", { movieTitle })}
        width="4xl"
      >
        {open ? (
          <FileAssignmentsManager<MovieAssignmentTarget>
            key={movieId}
            domain="movie"
            itemId={movieId}
            itemLabel="Movie"
            pathFor={(fileAssetId) => movieAssignmentPath(movieId, fileAssetId)}
            targetLabel={movieAssignmentLabel}
            targetOwnerId={(target) => target.editionId}
            targetRegionLabel={t("residual.available_movie_editions_2268d4")}
            legacyMappingLabel={t("residual.legacy_edition_mapping_76ae52")}
            noTargetsMessage={t("residual.no_movie_edition_representations_available_df8f49")}
            onChanged={() => {
              void queryClient.invalidateQueries({ queryKey: ["movie", movieId] });
              void queryClient.invalidateQueries({ queryKey: ["movie-representations", movieId] });
            }}
            onBusyChange={setBusy}
          />
        ) : null}
      </WorkspaceDialog>
    </>
  );
}
