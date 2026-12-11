import type { Db } from "@mediarr/database";
import {
  FileAssignmentsService,
  type FileAssignmentListOptions,
  type FileAssignmentTargetPageOptions,
} from "./fileAssignments.js";

export class SeriesFileAssignmentsService {
  private readonly service: FileAssignmentsService;
  constructor(db: Db, authorizeCurrent: (db: Db) => Promise<boolean>) {
    this.service = new FileAssignmentsService(db, authorizeCurrent, "series");
  }
  list(seriesId: string, options?: FileAssignmentListOptions) {
    return this.service.list(seriesId, options);
  }
  async detail(seriesId: string, fileId: string, reviewMode?: "selection") {
    const { currentParentIds, ...review } = await this.service.detail(seriesId, fileId, reviewMode);
    return { ...review, currentEpisodeIds: currentParentIds };
  }
  async review(seriesId: string, fileId: string, targetIds: string[]) {
    const { currentParentIds, ...review } = await this.service.review(seriesId, fileId, targetIds);
    return { ...review, currentEpisodeIds: currentParentIds };
  }
  targetPage(seriesId: string, fileId: string, options?: FileAssignmentTargetPageOptions) {
    return this.service.targetPage(seriesId, fileId, options);
  }
  replace(
    input: Omit<Parameters<FileAssignmentsService["replace"]>[0], "scopeId"> & { seriesId: string }
  ) {
    const { seriesId, ...rest } = input;
    return this.service.replace({ ...rest, scopeId: seriesId });
  }
}
