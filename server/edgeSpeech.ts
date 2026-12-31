import type {ModelProfile} from '../src/shared/types.ts';
export type EdgeVoice = {name:string; language:string; gender:string};
export function edgeBase(value=process.env.LULU_EDGE_TTS_URL):URL {
  if(!value)throw new Error('Edge TTS is not configured on the server.');
  const url=new URL(value);
  if(url.protocol!=='http:' || url.hostname!=='127.0.0.1' || !url.port || url.username || url.password || url.search || url.hash || url.pathname!=='/')throw new Error('Edge TTS must use a dedicated loopback-only private service route.');
  return url;
}
export function validateEdgeVoice(value:unknown):string|undefined{
  if(value===undefined)return undefined;
  if(typeof value!=='string'||(value!==''&&!/^[A-Za-z0-9-]{1,100}$/.test(value)))throw new Error('Invalid Edge TTS voice.');
  return value;
}
// Bound the upstream body while reading; never buffer oversize responses.
async function boundedBytes(response:Response,limit:number):Promise<Uint8Array>{
  if(!response.body)throw new Error('Edge TTS returned an empty response.');
  const reader=response.body.getReader();const chunks:Uint8Array[]=[];let count=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;
    count+=value.byteLength;if(count>limit)throw new Error('Edge TTS response exceeded the permitted size.');
    chunks.push(value);
  }}finally{await reader.cancel().catch(()=>undefined);}
  return Buffer.concat(chunks);
}
export async function listEdgeVoices():Promise<EdgeVoice[]>{
  const r=await fetch(new URL('v1/voices',edgeBase()),{redirect:'error',signal:AbortSignal.timeout(5000)});
  if(!r.ok)throw new Error('Edge TTS voice service is unavailable.');
  const body=JSON.parse(Buffer.from(await boundedBytes(r,256_000)).toString('utf8')) as {voices?:unknown};
  if(!Array.isArray(body.voices))throw new Error('Edge TTS returned an invalid voice inventory.');
  return body.voices.filter((v):v is EdgeVoice=>!!v&&typeof v.name==='string'&&typeof v.language==='string'&&v.language.length<=64&&typeof v.gender==='string'&&v.gender.length<=32&&/^[A-Za-z0-9-]{1,100}$/.test(v.name));
}
export async function synthesizeEdge(profile:ModelProfile,input:unknown):Promise<Uint8Array>{
  if(profile.providerType==='gemini_live')throw new Error('Gemini Live uses its own voice service.');
  const voice=validateEdgeVoice(profile.edgeTtsVoice);
  if(!voice)throw new Error('Select an Edge TTS voice for this profile.');
  if(typeof input!=='string'||!input.trim()||input.length>8000)throw new Error('Speech requires 1–8,000 characters.');
  if(!(await listEdgeVoices()).some(v=>v.name===voice))throw new Error('Selected Edge TTS voice is no longer offered.');
  const r=await fetch(new URL('v1/audio/speech',edgeBase()),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:'tts-1',input,voice,response_format:'mp3'}),redirect:'error',signal:AbortSignal.timeout(30000)});
  if(!r.ok||!r.headers.get('content-type')?.toLowerCase().startsWith('audio/mpeg'))throw new Error('Edge TTS failed to produce MP3 audio.');
  const data=await boundedBytes(r,8_000_000);
  if(data.byteLength<4||data.byteLength>8_000_000)throw new Error('Edge TTS returned an invalid audio size.');
  return data;
}
