import type {Conversation} from '../shared/types';
export type WriteConversation=(snapshot:Conversation,owner:string,revision:string|null,signal:AbortSignal)=>Promise<Conversation>;
export type RemoveConversation=(id:string,owner:string,revision:string|null,signal:AbortSignal)=>Promise<void>;
export type HistoryWriteState={pending:number;unsaved:number;error:string|null};
export type HistoryScope=Readonly<{owner:string;generation:number}>;
// A single ordered queue per workspace. Server acknowledgments advance only the
// revision; they never replace a newer local message snapshot.
export class ConversationWriter {
 private generation=0;
 private scope:HistoryScope|null=null;
 private abort=new AbortController();
 private tail:Promise<unknown>=Promise.resolve();
 private revisions=new Map<string,string>();
 private dirty=new Map<string,Conversation>();
 private errors=new Map<string,string>();
 private pending=0;
 constructor(private write:WriteConversation,private remove:RemoveConversation,private changed:(s:HistoryWriteState)=>void){}
 reset(owner:string|null,loaded:Conversation[]=[]):HistoryScope|null{
  this.abort.abort();this.abort=new AbortController();this.tail=Promise.resolve();this.revisions=new Map(loaded.map(c=>[c.id,c.updatedAt]));this.dirty.clear();this.errors.clear();this.pending=0;
  this.scope=owner?Object.freeze({owner,generation:++this.generation}):null;this.publish();return this.scope;
 }
 current(){return this.scope;}
 isCurrent(scope:HistoryScope|null){return !!scope&&this.scope===scope&&!this.abort.signal.aborted;}
 state():HistoryWriteState{return {pending:this.pending,unsaved:this.dirty.size,error:this.errors.values().next().value??null};}
 private publish(){this.changed(this.state());}
 private enqueue<T>(scope:HistoryScope,task:(signal:AbortSignal)=>Promise<T>):Promise<T>{
  if(!this.isCurrent(scope))return Promise.reject(Error('The conversation account changed.'));
  const signal=this.abort.signal;this.pending++;this.publish();
  const job=this.tail.then(()=>{if(!this.isCurrent(scope))throw Error('The conversation account changed.');return task(signal);});
  this.tail=job.catch(()=>{});
  return job.finally(()=>{if(this.isCurrent(scope)){this.pending--;this.publish();}});
 }
 save(scope:HistoryScope,snapshot:Conversation):Promise<Conversation>{
  if(!this.isCurrent(scope))return Promise.reject(Error('The conversation account changed.'));
  this.dirty.set(snapshot.id,snapshot);this.publish();
  return this.enqueue(scope,async signal=>{
   try{
    const saved=await this.write(snapshot,scope.owner,this.revisions.get(snapshot.id)??null,signal);
    if(!this.isCurrent(scope))throw Error('The conversation account changed.');
    if(saved.id!==snapshot.id||!saved.updatedAt)throw Error('Invalid history acknowledgement.');
    this.revisions.set(snapshot.id,saved.updatedAt);
    if(this.dirty.get(snapshot.id)===snapshot)this.dirty.delete(snapshot.id);
    this.errors.delete(snapshot.id);
    return saved;
   }catch(e){if(this.isCurrent(scope))this.errors.set(snapshot.id,e instanceof Error?e.message:'Conversation could not be saved.');throw e;}
  });
 }
 retain(scope:HistoryScope,snapshot:Conversation){if(this.isCurrent(scope)){this.dirty.set(snapshot.id,snapshot);this.publish();}}
 async flush(scope:HistoryScope):Promise<void>{
  await this.tail;if(!this.isCurrent(scope))throw Error('The conversation account changed.');
  if(this.dirty.size)throw Error(this.state().error??'Conversation history has not been saved.');
 }
 async retry(scope:HistoryScope):Promise<void>{
  await this.tail;if(!this.isCurrent(scope))throw Error('The conversation account changed.');
  for(const snapshot of [...this.dirty.values()])await this.save(scope,snapshot);
 }
 async delete(scope:HistoryScope,id:string):Promise<void>{
  await this.flush(scope);
  await this.enqueue(scope,async signal=>{
   const revision=this.revisions.get(id);if(revision)await this.remove(id,scope.owner,revision,signal);
   if(!this.isCurrent(scope))throw Error('The conversation account changed.');
   this.revisions.delete(id);
  });
 }
}
