export type ToolState = 'requested'|'awaiting_approval'|'running'|'completed'|'denied'|'failed'|'cancelled'|'external_approval_pending'|'missing_capability';
export type ToolOutcome = {callId:string; name:string; state:ToolState; dispatched:boolean; executed:boolean; detail?:string};
const transitions: Record<ToolState, readonly ToolState[]> = {
  requested:['awaiting_approval','running','denied','failed','cancelled','missing_capability'],
  awaiting_approval:['running','denied','cancelled','failed'],
  running:['completed','failed','cancelled','external_approval_pending','denied'],
  completed:[],denied:[],failed:[],cancelled:[],external_approval_pending:[],missing_capability:[],
};
const terminal = (s:ToolState)=>transitions[s].length===0;
export class ToolOutcomeGuard<T> {
  private calls=new Map<string,ToolOutcome>();
  private buffered:T[]=[];
  private bytes=0;
  private ended=false;
  private overflow=false;
  constructor(private readonly maxBytes=8*1024*1024){}
  request(callId:string,name:string):void {
    if(this.ended||!callId||callId.length>256||!/^[a-zA-Z0-9_.:-]{1,120}$/.test(name)||this.calls.has(callId))throw Error('Duplicate or invalid tool call');
    this.calls.set(callId,{callId,name,state:'requested',dispatched:false,executed:false});
  }
  transition(callId:string,state:ToolState,detail?:string):ToolOutcome {
    const old=this.calls.get(callId);if(this.ended||!old||!transitions[old.state].includes(state))throw Error('Invalid tool transition');
    const next={...old,state,dispatched:old.dispatched||state==='running',executed:state==='completed',...(detail?{detail:detail.slice(0,600)}:{})};
    this.calls.set(callId,next);return {...next};
  }
  /** Only for provider-generated text/audio/transcripts; never buffer input or server-owned timeline events. */
  buffer(frame:T):void {
    if(this.ended)throw Error('Turn already ended');
    if(this.overflow)return;
    const count=Buffer.byteLength(JSON.stringify(frame));
    if(this.bytes+count>this.maxBytes){this.overflow=true;this.buffered=[];return;}
    this.bytes+=count;this.buffered.push(frame);
  }
  get pending():boolean{return [...this.calls.values()].some(x=>!terminal(x.state));}
  finish():{frames:T[];outcomes:ToolOutcome[];notices:string[];suppressed:boolean}{
    if(this.ended||this.pending)throw Error('Cannot finish an active tool turn');this.ended=true;
    const outcomes=[...this.calls.values()].map(x=>({...x}));
    // For tool-bearing turns, the server narrative is authoritative, including successful calls.
    // Callers display verified structured output separately. Provider speech cannot fabricate execution.
    const suppressed=outcomes.length>0||this.overflow;
    const notices=outcomes.map(formatOutcome);if(this.overflow)notices.push('The response exceeded the safe output limit.');
    return {frames:suppressed?[]:this.buffered,outcomes,notices,suppressed};
  }
  cancel():void {for(const x of this.calls.values())if(!terminal(x.state))this.transition(x.callId,'cancelled','The turn was interrupted.');this.buffered=[];}
}
export function formatOutcome(o:ToolOutcome):string {
  const detail=o.detail?` ${o.detail}`:'';
  switch(o.state){
    case 'completed':return `${o.name} completed. Review its verified result.${detail}`;
    case 'denied':return `${o.name} was denied.${o.dispatched?' Dispatch was attempted; no successful result is established.':' It did not run.'}${detail}`;
    case 'failed':return `${o.name} failed.${o.dispatched?' No successful result is established.':' It did not run.'}${detail}`;
    case 'cancelled':return `${o.name} was cancelled.${o.dispatched?' Completion was not verified.':' It did not run.'}${detail}`;
    case 'external_approval_pending':return `${o.name} is awaiting external approval. No completed result is established; do not submit it again.${detail}`;
    case 'missing_capability':return `${o.name} is not registered. It did not run.${detail}`;
    case 'awaiting_approval':return `${o.name} is awaiting approval. It has not run.${detail}`;
    case 'running':return `${o.name} started.${detail}`;
    default:return `${o.name} was requested but has not run.${detail}`;
  }
}
export function mayBuildCandidate(outcome:ToolOutcome):boolean{return outcome.state==='missing_capability'&&!outcome.dispatched&&!outcome.executed;}
