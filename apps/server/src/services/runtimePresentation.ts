import type { ApiMessageDescriptor, LocalizedApplicationMessage } from "@mediarr/contracts/core";
import { successMessage, successDescriptor } from "@mediarr/contracts/success-messages";

export function renameRequiresMessage(planId: string, metadataPending: boolean): LocalizedApplicationMessage {
  return successMessage(metadataPending ? "successMessage.runtime.renameMetadataRequired" : "successMessage.runtime.renameJournalRequired", { apiValue0: planId });
}

const renameStatusMessages = {
  planned: "successMessage.runtime.renameRemains.planned",
  executing: "successMessage.runtime.renameRemains.executing",
  metadata_pending: "successMessage.runtime.renameRemains.metadata_pending",
  completed: "successMessage.runtime.renameRemains.completed",
  needs_review: "successMessage.runtime.renameRemains.needs_review",
  cancelled: "successMessage.runtime.renameRemains.cancelled",
} as const;

export function renameRemainsMessage(planId: string, status: string): LocalizedApplicationMessage {
  if (!Object.prototype.hasOwnProperty.call(renameStatusMessages, status))
    return { message: `Rename ${planId} remains ${status}; review current evidence.` };
  return successMessage(renameStatusMessages[status as keyof typeof renameStatusMessages], { apiValue0: planId });
}

const effectAdmissionMessages = {
  "DB_MUTATE|normal|successMessage.guard.observe": "successMessage.effectAdmission.DB_MUTATE.normal.observe",
  "DB_MUTATE|paused|successMessage.guard.observe": "successMessage.effectAdmission.DB_MUTATE.paused.observe",
  "DB_MUTATE|maintenance|successMessage.guard.observe": "successMessage.effectAdmission.DB_MUTATE.maintenance.observe",
  "DB_MUTATE|safe|successMessage.guard.observe": "successMessage.effectAdmission.DB_MUTATE.safe.observe",
  "DB_MUTATE|drain|successMessage.guard.observe": "successMessage.effectAdmission.DB_MUTATE.drain.observe",
  "ACQUISITION|normal|successMessage.guard.observe": "successMessage.effectAdmission.ACQUISITION.normal.observe",
  "ACQUISITION|paused|successMessage.guard.observe": "successMessage.effectAdmission.ACQUISITION.paused.observe",
  "ACQUISITION|maintenance|successMessage.guard.observe": "successMessage.effectAdmission.ACQUISITION.maintenance.observe",
  "ACQUISITION|safe|successMessage.guard.observe": "successMessage.effectAdmission.ACQUISITION.safe.observe",
  "ACQUISITION|drain|successMessage.guard.observe": "successMessage.effectAdmission.ACQUISITION.drain.observe",
  "FILESYSTEM_WRITE|normal|successMessage.guard.observe": "successMessage.effectAdmission.FILESYSTEM_WRITE.normal.observe",
  "FILESYSTEM_WRITE|paused|successMessage.guard.observe": "successMessage.effectAdmission.FILESYSTEM_WRITE.paused.observe",
  "FILESYSTEM_WRITE|maintenance|successMessage.guard.observe": "successMessage.effectAdmission.FILESYSTEM_WRITE.maintenance.observe",
  "FILESYSTEM_WRITE|safe|successMessage.guard.observe": "successMessage.effectAdmission.FILESYSTEM_WRITE.safe.observe",
  "FILESYSTEM_WRITE|drain|successMessage.guard.observe": "successMessage.effectAdmission.FILESYSTEM_WRITE.drain.observe",
  "FILESYSTEM_DESTRUCTIVE|normal|successMessage.guard.observe": "successMessage.effectAdmission.FILESYSTEM_DESTRUCTIVE.normal.observe",
  "FILESYSTEM_DESTRUCTIVE|paused|successMessage.guard.observe": "successMessage.effectAdmission.FILESYSTEM_DESTRUCTIVE.paused.observe",
  "FILESYSTEM_DESTRUCTIVE|maintenance|successMessage.guard.observe": "successMessage.effectAdmission.FILESYSTEM_DESTRUCTIVE.maintenance.observe",
  "FILESYSTEM_DESTRUCTIVE|safe|successMessage.guard.observe": "successMessage.effectAdmission.FILESYSTEM_DESTRUCTIVE.safe.observe",
  "FILESYSTEM_DESTRUCTIVE|drain|successMessage.guard.observe": "successMessage.effectAdmission.FILESYSTEM_DESTRUCTIVE.drain.observe",
  "EXTERNAL_MUTATION|normal|successMessage.guard.observe": "successMessage.effectAdmission.EXTERNAL_MUTATION.normal.observe",
  "EXTERNAL_MUTATION|paused|successMessage.guard.observe": "successMessage.effectAdmission.EXTERNAL_MUTATION.paused.observe",
  "EXTERNAL_MUTATION|maintenance|successMessage.guard.observe": "successMessage.effectAdmission.EXTERNAL_MUTATION.maintenance.observe",
  "EXTERNAL_MUTATION|safe|successMessage.guard.observe": "successMessage.effectAdmission.EXTERNAL_MUTATION.safe.observe",
  "EXTERNAL_MUTATION|drain|successMessage.guard.observe": "successMessage.effectAdmission.EXTERNAL_MUTATION.drain.observe",
  "CONFIG_MUTATION|normal|successMessage.guard.observe": "successMessage.effectAdmission.CONFIG_MUTATION.normal.observe",
  "CONFIG_MUTATION|paused|successMessage.guard.observe": "successMessage.effectAdmission.CONFIG_MUTATION.paused.observe",
  "CONFIG_MUTATION|maintenance|successMessage.guard.observe": "successMessage.effectAdmission.CONFIG_MUTATION.maintenance.observe",
  "CONFIG_MUTATION|safe|successMessage.guard.observe": "successMessage.effectAdmission.CONFIG_MUTATION.safe.observe",
  "CONFIG_MUTATION|drain|successMessage.guard.observe": "successMessage.effectAdmission.CONFIG_MUTATION.drain.observe",
  "SCHEDULE|normal|successMessage.guard.observe": "successMessage.effectAdmission.SCHEDULE.normal.observe",
  "SCHEDULE|paused|successMessage.guard.observe": "successMessage.effectAdmission.SCHEDULE.paused.observe",
  "SCHEDULE|maintenance|successMessage.guard.observe": "successMessage.effectAdmission.SCHEDULE.maintenance.observe",
  "SCHEDULE|safe|successMessage.guard.observe": "successMessage.effectAdmission.SCHEDULE.safe.observe",
  "SCHEDULE|drain|successMessage.guard.observe": "successMessage.effectAdmission.SCHEDULE.drain.observe",
  "MAINTENANCE|normal|successMessage.guard.observe": "successMessage.effectAdmission.MAINTENANCE.normal.observe",
  "MAINTENANCE|paused|successMessage.guard.observe": "successMessage.effectAdmission.MAINTENANCE.paused.observe",
  "MAINTENANCE|maintenance|successMessage.guard.observe": "successMessage.effectAdmission.MAINTENANCE.maintenance.observe",
  "MAINTENANCE|safe|successMessage.guard.observe": "successMessage.effectAdmission.MAINTENANCE.safe.observe",
  "MAINTENANCE|drain|successMessage.guard.observe": "successMessage.effectAdmission.MAINTENANCE.drain.observe",
  "ACQUISITION|paused|successMessage.guard.acquire.paused": "successMessage.effectAdmission.ACQUISITION.paused.acquire_paused",
  "ACQUISITION|maintenance|successMessage.guard.acquire.maintenance": "successMessage.effectAdmission.ACQUISITION.maintenance.acquire_maintenance",
  "ACQUISITION|drain|successMessage.guard.acquire.drain": "successMessage.effectAdmission.ACQUISITION.drain.acquire_drain",
  "SCHEDULE|drain|successMessage.guard.schedule.drain": "successMessage.effectAdmission.SCHEDULE.drain.schedule_drain",
  "FILESYSTEM_DESTRUCTIVE|safe|successMessage.guard.destructive.safe": "successMessage.effectAdmission.FILESYSTEM_DESTRUCTIVE.safe.destructive_safe"
} as const;

export function effectAdmissionMessage(effectClass: string, jobType: string, grant: { mode: string; reason: string; reasonMessage?: ApiMessageDescriptor | undefined }): LocalizedApplicationMessage {
  const message = `effect ${effectClass} ("${jobType}") denied at admission in ${grant.mode} mode: ${grant.reason}`;
  const descriptor = grant.reasonMessage;
  if (!descriptor || Object.keys(descriptor.params ?? {}).length !== 0) return { message };
  const key = `${effectClass}|${grant.mode}|${descriptor.key}`;
  if (!Object.prototype.hasOwnProperty.call(effectAdmissionMessages, key)) return { message };
  return { message, displayMessage: successDescriptor(effectAdmissionMessages[key as keyof typeof effectAdmissionMessages], { apiValue0: jobType }) };
}
