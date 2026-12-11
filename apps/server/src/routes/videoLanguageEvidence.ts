import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { videoLanguageEvidenceParamsSchema, videoLanguageEvidenceQuerySchema, videoLanguageEvidencePageSchema } from "@mediarr/contracts";
import { readVideoLanguageEvidence } from "../services/videoLanguageEvidence.js";

/** Same authenticated video-library read surface; registration itself has no queries or effects. */
export function registerVideoLanguageEvidenceRoutes(app:FastifyInstance,db:Db){
  app.get("/library/:kind/:id/language-evidence",{schema:{params:videoLanguageEvidenceParamsSchema,querystring:videoLanguageEvidenceQuerySchema,response:{200:videoLanguageEvidencePageSchema},tags:["library"]}},async(req,reply)=>{
    const {kind,id}=videoLanguageEvidenceParamsSchema.parse(req.params),query=videoLanguageEvidenceQuerySchema.parse(req.query);
    const controller=new AbortController(),abort=()=>controller.abort(new Error("Language evidence read aborted"));
    const disconnected=()=>{if(!reply.raw.writableEnded)abort();};
    req.raw.once("aborted",abort);reply.raw.once("close",disconnected);if(req.raw.aborted)abort();
    try{return await readVideoLanguageEvidence(db,kind,id,{limit:query.limit,...(query.slot!==undefined?{slot:query.slot}:{}),...(query.cursor!==undefined?{cursor:query.cursor}:{})},controller.signal);}
    finally{req.raw.off("aborted",abort);reply.raw.off("close",disconnected);}
  });
}
