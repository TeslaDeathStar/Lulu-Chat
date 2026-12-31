import type {ModelProfile} from '../src/shared/types.ts';
const MAX_WAV=44+16000*2*45;
export function whisperBase(value=process.env.LULU_WHISPER_STT_URL):URL{
 if(!value)throw new Error('Whisper speech-to-text is not connected to Lulu.');
 const url=new URL(value);
 if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw new Error('Whisper must use a dedicated loopback-only private service route.');
 return url;
}
async function boundedJson(response:Response):Promise<unknown>{
 if(!response.body||!response.headers.get('content-type')?.toLowerCase().startsWith('application/json'))throw new Error('Invalid Whisper response.');
 const reader=response.body.getReader();const chunks:Uint8Array[]=[];let size=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>65536)throw Error('Whisper response too large.');chunks.push(value);}}
 finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export async function whisperAvailable():Promise<boolean>{
 try{
  const r=await fetch(new URL('health',whisperBase()),{redirect:'error',signal:AbortSignal.timeout(3000)});
  if(!r.ok)return false;
  return (await boundedJson(r) as {status?:unknown}).status==='ok';
 }catch{return false;}
}
export function validateWhisperWav(value:unknown):Buffer{
 if(typeof value!=='string'||value.length>Math.ceil(MAX_WAV/3)*4||value.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))throw new Error('Invalid microphone audio.');
 const wav=Buffer.from(value,'base64');
 if(wav.toString('base64')!==value||wav.length<44+16000/2||wav.length>MAX_WAV||wav.length%2!==0)throw new Error('Record between 0.25 and 45 seconds of audio.');
 if(wav.toString('ascii',0,4)!=='RIFF'||wav.readUInt32LE(4)!==wav.length-8||wav.toString('ascii',8,16)!=='WAVEfmt '||wav.readUInt32LE(16)!==16||wav.readUInt16LE(20)!==1||wav.readUInt16LE(22)!==1||wav.readUInt32LE(24)!==16000||wav.readUInt32LE(28)!==32000||wav.readUInt16LE(32)!==2||wav.readUInt16LE(34)!==16||wav.toString('ascii',36,40)!=='data'||wav.readUInt32LE(40)!==wav.length-44)throw new Error('Expected mono 16 kHz PCM16 WAV microphone audio.');
 let power=0;for(let i=44;i<wav.length;i+=2){const n=wav.readInt16LE(i);power+=n*n;}
 if(Math.sqrt(power/((wav.length-44)/2))<20)throw new Error('No audible speech detected.');
 return wav;
}
let busy=false;
export async function transcribeWhisper(profile:ModelProfile,audio:unknown):Promise<string>{
 if(profile.providerType==='gemini_live'||!profile.whisperSttEnabled)throw new Error('Whisper is not enabled for this selected profile.');
 const wav=validateWhisperWav(audio);
 if(busy)throw new Error('Whisper is busy. Try again in a moment.');
 busy=true;
 try{
  if(!await whisperAvailable())throw new Error('Whisper speech-to-text is not connected to Lulu.');
  const body=new FormData();body.append('file',new Blob([new Uint8Array(wav)],{type:'audio/wav'}),'microphone.wav');body.append('response_format','json');body.append('language','auto');
  const r=await fetch(new URL('inference',whisperBase()),{method:'POST',body,redirect:'error',signal:AbortSignal.timeout(90000)});
  if(!r.ok)throw new Error('Whisper could not transcribe this voice turn.');
  const out=await boundedJson(r) as {text?:unknown};
  if(typeof out.text!=='string'||out.text.length>8000)throw new Error('Whisper returned an invalid transcription.');
  return out.text.trim();
 }finally{busy=false;}
}
