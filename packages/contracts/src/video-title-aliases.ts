import { z } from "zod";
export function normalizeVideoSearchTitle(value:string):string{return value.normalize("NFC").trim().replace(/\s+/gu," ");}
export const videoTitleAliasTextSchema=z.string().refine(value=>!/[\u0000-\u001f\u007f]/u.test(value),"Use a single-line search title").transform(normalizeVideoSearchTitle).pipe(z.string().min(1).max(200));
export const videoTitleAliasesParamsSchema=z.object({kind:z.enum(["movie","series"]),id:z.string().uuid()}).strict();
export const videoTitleAliasCreateSchema=z.object({expectedRevision:z.string().regex(/^[a-f0-9]{64}$/),title:videoTitleAliasTextSchema}).strict();
export const videoTitleAliasesSnapshotSchema=z.object({kind:z.enum(["movie","series"]),id:z.string().uuid(),canonicalTitle:z.string().min(1).max(1000),revision:z.string().regex(/^[a-f0-9]{64}$/),aliases:z.array(z.object({id:z.string().uuid(),title:z.string().min(1).max(200),type:z.enum(["primary","aka","scene","romanized","translated"]),language:z.string().max(100).nullable(),region:z.string().max(100).nullable(),createdAt:z.string().datetime()}).strict()).max(20),hasMore:z.boolean()}).strict().refine(value=>new Set(value.aliases.map(alias=>alias.id)).size===value.aliases.length,"Duplicate alias identity");
export const videoTitleAliasCreateReceiptSchema=z.object({snapshot:videoTitleAliasesSnapshotSchema,addedAliasId:z.string().uuid()}).strict().refine(value=>value.snapshot.aliases.some(alias=>alias.id===value.addedAliasId),"Added search title missing from receipt");
export type VideoTitleAliasesSnapshot=z.infer<typeof videoTitleAliasesSnapshotSchema>;
