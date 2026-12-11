import { fileAssignmentListQuery } from "@mediarr/contracts/requests/fileAssignmentListQuery";

export const fileAssignmentTargetPageQuery = fileAssignmentListQuery.pick({
  page: true,
  pageSize: true,
});

export {
  fileAssignmentDetailQuery,
  fileAssignmentListQuery,
  fileAssignmentReviewBody,
} from "@mediarr/contracts/requests/fileAssignmentListQuery";
