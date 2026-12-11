import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { videoTitleAliasesParamsSchema,videoTitleAliasCreateSchema,videoTitleAliasesSnapshotSchema,videoTitleAliasCreateReceiptSchema } from "@mediarr/contracts";
import { requireAdmin } from "../plugins/auth.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { addVideoTitleAlias,readVideoTitleAliases } from "../services/videoTitleAliases.js";
import type { Runtime } from "../services/runtime.js";
export function registerVideoTitleAliasesRoutes(app:FastifyInstance,db:Db,runtime:Runtime){
  const schema={params:videoTitleAliasesParamsSchema,tags:["library"]};
  app.get("/library/:kind/:id/search-titles",{schema:{...schema,response:{200:videoTitleAliasesSnapshotSchema}}},req=>{
    const {kind,id}=videoTitleAliasesParamsSchema.parse(req.params);return readVideoTitleAliases(db,kind,id);
  });
  app.post("/library/:kind/:id/search-titles",{schema:{...schema,body:videoTitleAliasCreateSchema,response:{201:videoTitleAliasCreateReceiptSchema}}},async(req,reply)=>{
    const actor=requireAdmin(req),{kind,id}=videoTitleAliasesParamsSchema.parse(req.params);
    const result=await addVideoTitleAlias(db,kind,id,req.body,actor.id,currentAdminDatabaseWrite(req,runtime,"library.search-title.add",`${kind}:${id}`));
    reply.code(201);return result;
  });
}
