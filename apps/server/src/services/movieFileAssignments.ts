import type { Db } from "@mediarr/database";
import {
  FileAssignmentsService,
  type FileAssignmentListOptions,
  type FileAssignmentTargetPageOptions,
} from "./fileAssignments.js";

export class MovieFileAssignmentsService {
  private readonly service: FileAssignmentsService;
  constructor(db: Db, authorizeCurrent: (db: Db) => Promise<boolean>) {
    this.service = new FileAssignmentsService(db, authorizeCurrent, "movie");
  }
  list(movieId: string, options?: FileAssignmentListOptions) {
    return this.service.list(movieId, options);
  }
  async detail(movieId: string, fileId: string, reviewMode?: "selection") {
    const { currentParentIds, ...review } = await this.service.detail(movieId, fileId, reviewMode);
    return { ...review, currentEditionIds: currentParentIds };
  }
  async review(movieId: string, fileId: string, targetIds: string[]) {
    const { currentParentIds, ...review } = await this.service.review(movieId, fileId, targetIds);
    return { ...review, currentEditionIds: currentParentIds };
  }
  targetPage(movieId: string, fileId: string, options?: FileAssignmentTargetPageOptions) {
    return this.service.targetPage(movieId, fileId, options);
  }
  replace(
    input: Omit<Parameters<FileAssignmentsService["replace"]>[0], "scopeId"> & { movieId: string }
  ) {
    const { movieId, ...rest } = input;
    return this.service.replace({ ...rest, scopeId: movieId });
  }
}
