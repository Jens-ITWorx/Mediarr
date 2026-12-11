import type { FastifyInstance } from "fastify";
import { AppError, ErrorCode, videoComparisonQuerySchema, videoComparisonSchema } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { Runtime } from "../services/runtime.js";
import { authorizeAction, WAVE1_ROUTE_AUTHORIZATION } from "../plugins/auth.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { readVideoComparisonResult, assertVideoComparisonVisible } from "../services/videoComparison.js";

export function registerVideoComparisonRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.get("/search/video-comparison",{schema:{querystring:videoComparisonQuerySchema,response:{200:videoComparisonSchema},tags:["search"]}},async(req,reply)=>{
    authorizeAction(req,WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
    const q=videoComparisonQuerySchema.parse(req.query),controller=new AbortController();
    const abort=()=>controller.abort(new Error("Video comparison read disconnected")),close=()=>{if(!reply.raw.writableEnded)abort();};
    const readDb=db.withPlugin({transformQuery:({node})=>{controller.signal.throwIfAborted();return node;},transformResult:async({result})=>{controller.signal.throwIfAborted();return result;}});
    req.raw.once("aborted",abort);reply.raw.once("close",close);
    try{
      if(req.raw.aborted||reply.raw.destroyed)abort();controller.signal.throwIfAborted();
      const initial=await currentVideoComparisonScope(req,readDb),result=await readVideoComparisonResult(readDb,runtime,q,initial,controller.signal);
      controller.signal.throwIfAborted();const current=await currentVideoComparisonScope(req,readDb);
      if(current.key!==initial.key)throw new AppError(ErrorCode.FORBIDDEN,"Video comparison scope changed",403);
      await assertVideoComparisonVisible(readDb,q,result.comparison,current,result.visibility);controller.signal.throwIfAborted();
      if((await currentVideoComparisonScope(req,readDb)).key!==initial.key)throw new AppError(ErrorCode.FORBIDDEN,"Video comparison scope changed",403);
      return result.comparison;
    }finally{req.raw.off("aborted",abort);reply.raw.off("close",close);}
  });
}
