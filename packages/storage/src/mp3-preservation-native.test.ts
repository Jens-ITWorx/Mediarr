import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp,readFile,writeFile,rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect,it } from "vitest";
import { readMp3Preservation,planMp3TagEdit,assertMp3TagsPreserved } from "./mp3-preservation.js";
import { mp3TagCopyReview } from "./mp3-tag-copy.js";
const run=(args:string[])=>promisify(execFile)("ffmpeg",args,{timeout:30000,maxBuffer:65536});
it.runIf(process.env.MEDIARR_MP3_ACCEPTANCE==="1")("preserves real native MPEG/Xing/LAME, attached artwork and unrelated frames while explicitly editing TPE2",async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"mediarr-native-tpe2-"));
  try{
    const original=path.join(root,"original.mp3"),copy=path.join(root,"copy.mp3");
    await run(["-v","error","-nostdin","-f","lavfi","-i","sine=frequency=440:sample_rate=44100","-f","lavfi","-i","color=c=red:s=16x16","-t","1","-map","0:a:0","-map","1:v:0","-c:a","libmp3lame","-c:v","mjpeg","-frames:v","1","-disposition:v","attached_pic","-id3v2_version","3","-metadata_header_padding","4096","-metadata","title=Old title","-metadata","album=Old album","-metadata","artist=Track performer","-metadata","album_artist=Old album artist","-metadata","track=3/12","-metadata","disc=1/2",original]);
    const bytes=await readFile(original),source=await readMp3Preservation(original);
    expect(source.albumArtist.value).toBe("Old album artist");expect(source.retainedFrames.some(frame=>frame.id==="APIC")).toBe(true);
    const tags={title:"Reviewed title",album:"Reviewed album",discNumber:2,trackNumber:4,albumArtist:"Various Artists"};
    const review=await mp3TagCopyReview(source,tags);expect(review.version).toBe(4);
    const edit=await planMp3TagEdit(source,review.tags);await writeFile(copy,Buffer.concat([edit.tagBytes,bytes.subarray(source.payload.offset)]),{flag:"wx"});
    const derived=await readMp3Preservation(copy);expect(()=>assertMp3TagsPreserved(source,derived,review.tags)).not.toThrow();
    expect(derived.albumArtist.value).toBe("Various Artists");expect(derived.payload).toEqual(source.payload);
    expect(derived.retainedFrames.filter(frame=>frame.id!=="TPE2")).toEqual(source.retainedFrames.filter(frame=>frame.id!=="TPE2"));
    const audio=(file:string)=>run(["-v","error","-nostdin","-i",file,"-map","0:a:0","-f","framemd5","-"]);
    expect((await audio(copy)).stdout).toBe((await audio(original)).stdout);
    expect(await readFile(original)).toEqual(bytes);
  }finally{await rm(root,{recursive:true,force:true});}
});
