import {fetchEdgeAudio,fetchWhisperTranscription} from './api';
export type LocalVoicePhase='idle'|'starting'|'recording'|'transcribing'|'responding'|'speaking'|'ready';
export const LOCAL_VOICE_MAX_SECONDS=45;
export function pcmWav(samples:Float32Array,sourceRate:number):Uint8Array{
 if(!Number.isFinite(sourceRate)||sourceRate<8000||sourceRate>192000)throw new Error('Unsupported microphone sample rate.');
 const size=Math.min(LOCAL_VOICE_MAX_SECONDS*16000,Math.floor(samples.length*16000/sourceRate));
 if(size<4000)throw new Error('Record at least a quarter second before sending.');
 const data=new Uint8Array(44+size*2),view=new DataView(data.buffer);
 const ascii=(at:number,text:string)=>{for(let i=0;i<text.length;i++)data[at+i]=text.charCodeAt(i);};
 ascii(0,'RIFF');view.setUint32(4,data.length-8,true);ascii(8,'WAVEfmt ');view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);view.setUint32(24,16000,true);view.setUint32(28,32000,true);view.setUint16(32,2,true);view.setUint16(34,16,true);ascii(36,'data');view.setUint32(40,size*2,true);
 let power=0;const ratio=sourceRate/16000;
 for(let i=0;i<size;i++){const start=Math.floor(i*ratio),end=Math.max(start+1,Math.min(samples.length,Math.floor((i+1)*ratio)));let sum=0;for(let j=start;j<end;j++)sum+=samples[j];const f=Math.max(-1,Math.min(1,sum/(end-start)));const n=Math.round(f<0?f*32768:f*32767);view.setInt16(44+i*2,n,true);power+=n*n;}
 if(Math.sqrt(power/size)<20)throw new Error('No audible speech detected.');
 return data;
}
export function wavBase64(data:Uint8Array):string{
 let out='';for(let i=0;i<data.length;i+=0x8000)out+=String.fromCharCode(...data.subarray(i,i+0x8000));return btoa(out);
}
type VoiceCallbacks={isCurrent:()=>boolean;onPhase:(phase:LocalVoicePhase)=>void;onError:(message:string)=>void;onTranscript:(text:string,session:LocalVoiceSession)=>Promise<boolean>};
export class LocalVoiceSession{
 phase:LocalVoicePhase='ready';
 private closed=false;
 private ctx:AudioContext|null=null;
 private stream:MediaStream|null=null;
 private source:MediaStreamAudioSourceNode|null=null;
 private processor:ScriptProcessorNode|null=null;
 private player:AudioBufferSourceNode|null=null;
 private controller:AbortController|null=null;
 private chunks:Float32Array[]=[];
 private samples=0;
 private sampleRate=16000;
 private timer:number|undefined;
 constructor(readonly profileId:string,readonly account:string,private readonly callbacks:VoiceCallbacks){}
 private assertCurrent(){if(this.closed||!this.account||!this.callbacks.isCurrent())throw new Error('Voice session changed account, profile or conversation.');}
 private state(next:LocalVoicePhase){if(this.closed)return;this.phase=next;this.callbacks.onPhase(next);}
 private fail(error:unknown){if(this.closed)return;this.releaseMic();this.callbacks.onError(error instanceof Error?error.message:String(error));this.state('ready');}
 private releaseMic(){
  if(this.timer!==undefined){window.clearTimeout(this.timer);this.timer=undefined;}
  if(this.processor){this.processor.onaudioprocess=null;this.processor.disconnect();this.processor=null;}
  this.source?.disconnect();this.source=null;
  for(const track of this.stream?.getTracks()??[])track.stop();
  this.stream=null;
 }
 async startTurn(){
  if(this.closed||this.phase!=='ready')return;
  this.callbacks.onError('');this.state('starting');
  try{
   this.assertCurrent();
   if(!navigator.mediaDevices?.getUserMedia)throw new Error('Microphone access requires a secure browser context.');
   if(!this.ctx)this.ctx=new AudioContext();
   if(this.ctx.state==='suspended')await this.ctx.resume();
   if(this.closed)return;
   const stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true}});
   if(this.closed){for(const track of stream.getTracks())track.stop();return;}
   this.stream=stream;this.assertCurrent();this.sampleRate=this.ctx.sampleRate;this.chunks=[];this.samples=0;
   this.source=this.ctx.createMediaStreamSource(stream);
   this.processor=this.ctx.createScriptProcessor(4096,1,1);
   this.processor.onaudioprocess=event=>{
    if(this.closed||this.phase!=='recording')return;
    const channel=event.inputBuffer.getChannelData(0);
    const remaining=Math.max(0,Math.floor(LOCAL_VOICE_MAX_SECONDS*this.sampleRate)-this.samples);
    if(remaining){const chunk=channel.slice(0,remaining);this.chunks.push(chunk);this.samples+=chunk.length;}
    if(this.samples>=Math.floor(LOCAL_VOICE_MAX_SECONDS*this.sampleRate))void this.finishTurn();
   };
   this.source.connect(this.processor);this.processor.connect(this.ctx.destination);
   this.state('recording');this.timer=window.setTimeout(()=>void this.finishTurn(),LOCAL_VOICE_MAX_SECONDS*1000);
  }catch(e){this.fail(e);}
 }
 async finishTurn(){
  if(this.closed||this.phase!=='recording')return;
  this.releaseMic();this.state('transcribing');
  try{
   this.assertCurrent();
   const capture=new Float32Array(this.samples);let offset=0;for(const chunk of this.chunks){capture.set(chunk,offset);offset+=chunk.length;}this.chunks=[];this.samples=0;
   const audioWav=wavBase64(pcmWav(capture,this.sampleRate));
   const controller=new AbortController();this.controller=controller;
   const text=await fetchWhisperTranscription(this.profileId,audioWav,this.account,controller.signal);
   if(this.closed||controller.signal.aborted)return;
   this.assertCurrent();
   if(!text.trim())throw new Error('Whisper did not detect speech. Try another voice turn.');
   this.state('responding');
   if(!await this.callbacks.onTranscript(text,this))throw new Error('The voice turn was not acknowledged. Check chat history before retrying.');
  }catch(e){this.fail(e);}
 }
 beginTextTurn():boolean{
  if(this.closed||this.phase!=='ready'||!this.callbacks.isCurrent())return false;
  this.callbacks.onError('');this.state('responding');return true;
 }
 finishWithoutReply(message:string){if(!this.closed)this.fail(new Error(message));}
 async speakReply(text:string){
  if(this.closed||this.phase!=='responding')return;
  this.state('speaking');
  try{
   this.assertCurrent();
   const controller=new AbortController();this.controller=controller;
   // The selected Edge engine accepts 8,000 characters per call.
   const chunks:string[]=[];let rest=text.trim();
   while(rest.length>8000){let split=rest.lastIndexOf(' ',8000);if(split<4000)split=8000;chunks.push(rest.slice(0,split));rest=rest.slice(split).trimStart();}
   if(rest)chunks.push(rest);
   if(!this.ctx)this.ctx=new AudioContext();
   if(this.ctx.state==='suspended')await this.ctx.resume();
   for(const chunk of chunks){
    this.assertCurrent();
    const blob=await fetchEdgeAudio(this.profileId,chunk,controller.signal,this.account);
    if(this.closed||controller.signal.aborted)return;
    this.assertCurrent();
    const buffer=await this.ctx.decodeAudioData(await blob.arrayBuffer());
    if(this.closed||controller.signal.aborted)return;
    this.assertCurrent();
    const player=this.ctx.createBufferSource();this.player=player;player.buffer=buffer;player.connect(this.ctx.destination);
    await new Promise<void>(resolve=>{player.onended=()=>resolve();player.start();});
    if(this.closed)return;
    player.disconnect();this.player=null;
   }
   this.state('ready');
  }catch(e){this.fail(e);}
 }
 close(){
  if(this.closed)return;this.closed=true;this.controller?.abort();this.releaseMic();this.chunks=[];this.samples=0;
  try{this.player?.stop();}catch{}this.player?.disconnect();this.player=null;
  void this.ctx?.close().catch(()=>{});this.ctx=null;this.phase='idle';
 }
}
