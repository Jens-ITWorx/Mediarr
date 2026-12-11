/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const expectedRevision = z.number().int().min(0);

export const memberSchema = z.object({
  resourceRef: z.string().trim().min(1).max(300),
  memberIdentityId: z.string().uuid().nullable().optional(),
  title: z.string().trim().min(1).max(300),
  year: z.number().int().min(1000).max(9999).nullable().optional(),
});

export const getCollectionsByIdParamsSchema = z.object({ id: z.string().uuid() });

export const deleteCollectionsByIdBodySchema = z.object({ expectedRevision });

export const putCollectionsByIdMembersBodySchema = z.object({
  members: z.array(memberSchema).max(5000),
  expectedRevision,
});

export const postCollectionsBodySchema_d8f6 = z.record(z.string(), z.unknown()).optional();

export const putCollectionsByIdBodySchema_cd94 = z.boolean().optional();

export const postCollectionsBodySchema_ca78 = z.string().trim().max(300).nullable().optional();

export const postCollectionsBodySchema_364d = z.string().trim().max(60).nullable().optional();

export const postCollectionsBodySchema_392c = z.string().max(4000).nullable().optional();

export const putCollectionsByIdBodySchema = z.string().trim().min(1).max(200).optional();

export const getCollectionsByIdQuerySchema = z.object({
  includeDeleted: z.enum(["true", "false", "1", "0"]).optional(),
});

export const postCollectionsBodySchema_ea60 = z.array(memberSchema).max(5000).default([]);

export const postCollectionsBodySchema_9631 = z.boolean().default(false);

export const postCollectionsBodySchema = z.string().trim().min(1).max(200);

export const getCollectionsQuerySchema_69af = z.enum(["true", "false", "1", "0"]).optional();

export const getCollectionsQuerySchema = z.string().trim().max(200).optional();
