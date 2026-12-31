import {useEffect,useRef,useState,type ReactNode} from 'react';
import {Check,ChevronDown,Ellipsis,ArrowUp,ArrowDown,Pencil,Trash2,Plus,X} from 'lucide-react';
import {APP_LINKS_KEY,DEFAULT_APP_LINKS,allAppLinks,normalizeAppLink,readCustomLinks,writeCustomLinks,type AppLink} from '../lib/appLinks';
type Props={activeId:'lulu';brand:ReactNode;label:string};
export function AppSwitcher({activeId,brand,label}:Props){
 const wrap=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null);
 const [open,setOpen]=useState(false),[edit,setEdit]=useState(false),[custom,setCustom]=useState(()=>readCustomLinks());
 const [form,setForm]=useState<{id:string;label:string;url:string}|null>(null),[error,setError]=useState('');
 const close=()=>{setOpen(false);setEdit(false);setForm(null);setError('');trigger.current?.focus();};
 useEffect(()=>{const sync=(event:StorageEvent)=>{if(event.key===APP_LINKS_KEY||event.key===null)setCustom(readCustomLinks());};
  window.addEventListener('storage',sync);return()=>window.removeEventListener('storage',sync);
 },[]);
 useEffect(()=>{if(!open)return;const outside=(event:PointerEvent)=>{if(!wrap.current?.contains(event.target as Node)){setOpen(false);setEdit(false);setForm(null);setError('');}};document.addEventListener('pointerdown',outside);return()=>document.removeEventListener('pointerdown',outside);},[open]);
 const persist=(change:(rows:AppLink[])=>AppLink[])=>{
  try{setCustom(writeCustomLinks(change(readCustomLinks())));setError('');return true;}
  catch(e){setError(e instanceof Error?e.message:'Could not save app links in this browser.');return false;}
 };
 const save=(e:React.FormEvent)=>{e.preventDefault();if(!form)return;
  try{const link=normalizeAppLink(form);if(persist(rows=>rows.some(x=>x.id===link.id)?rows.map(x=>x.id===link.id?link:x):[...rows,link]))setForm(null);}
  catch(e){setError(e instanceof Error?e.message:'Invalid app link.');}
 };
 const move=(id:string,delta:number)=>persist(rows=>{const i=rows.findIndex(x=>x.id===id),j=i+delta;if(i<0||j<0||j>=rows.length)return rows;const result=[...rows];[result[i],result[j]]=[result[j],result[i]];return result;});
 const buttonClass='rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] disabled:opacity-30';
 return <div ref={wrap} className="relative min-w-0 flex-1" onKeyDown={e=>{if(e.key==='Escape'&&open){e.preventDefault();close();}}}>
  <button ref={trigger} type="button" aria-label="Switch app" aria-expanded={open} aria-haspopup="dialog" onClick={()=>{if(open)close();else{setCustom(readCustomLinks());setOpen(true);}}} className="flex w-full min-w-0 items-center gap-2 text-left rounded-lg px-1 py-1 hover:bg-[var(--bg-surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]">
    <span className="shrink-0">{brand}</span><span className="font-[var(--font-display)] text-[14.5px] font-semibold tracking-tight text-[var(--text-primary)] truncate">{label}</span><ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true"/>
  </button>
  {open&&<div role="dialog" aria-label="Switch app" className="absolute left-0 top-full z-[120] mt-1 w-[min(258px,calc(100vw-30px))] max-h-[min(65dvh,420px)] overflow-y-auto rounded-2xl border border-[var(--border-default)] bg-[var(--bg-elevated)] p-1.5 shadow-[var(--shadow-popover)] backdrop-blur-2xl">
    <div className="flex items-center justify-between gap-2 px-2 pb-1"><span className="text-[11px] text-[var(--text-muted)] font-medium">{edit?'Manage app links':'Apps'}</span>
      <button type="button" className={buttonClass} aria-label={edit?'Finish editing app links':'Edit app links'} title={edit?'Done':'Edit app links'} aria-pressed={edit} onClick={()=>{setEdit(!edit);setForm(null);setError('');}}>{edit?<Check size={15}/>:<Ellipsis size={16}/>}</button>
    </div>
    <button type="button" aria-current="page" onClick={()=>{if(!edit)close();}} className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-[13px] text-[var(--text-primary)]"><span>{label}</span><Check className="h-4 w-4 text-[var(--accent-text)]" aria-label="Current app"/></button>
    {allAppLinks(custom).map((link,index)=>{
      const fixed=index<DEFAULT_APP_LINKS.length,active=link.id===activeId,i=index-DEFAULT_APP_LINKS.length;
      return <div key={link.id} className="flex items-center gap-1 rounded-lg">
        <a href={link.url} target="_blank" rel="noopener noreferrer" aria-current={active?'page':undefined} onClick={e=>{if(active||edit){e.preventDefault();if(active&&!edit)close();}}} className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-[13px] text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]">
          <span className="truncate" title={link.label}>{link.label}</span>{active&&<Check className="h-4 w-4 shrink-0 text-[var(--accent-text)]" aria-label="Current app"/>}
        </a>
        {edit&&!fixed&&<div className="flex items-center gap-0.5 shrink-0">
          <button type="button" aria-label={`Move ${link.label} up`} title="Move up" disabled={i===0} onClick={()=>move(link.id,-1)} className={buttonClass}><ArrowUp size={13}/></button>
          <button type="button" aria-label={`Move ${link.label} down`} title="Move down" disabled={i===custom.length-1} onClick={()=>move(link.id,1)} className={buttonClass}><ArrowDown size={13}/></button>
          <button type="button" aria-label={`Edit ${link.label}`} title="Edit" onClick={()=>{setForm({...link});setError('');}} className={buttonClass}><Pencil size={13}/></button>
          <button type="button" aria-label={`Remove ${link.label}`} title="Remove" onClick={()=>{if(window.confirm('Remove this custom app link?')){persist(rows=>rows.filter(x=>x.id!==link.id));if(form?.id===link.id)setForm(null);}}} className={buttonClass}><Trash2 size={13}/></button>
        </div>}
      </div>;
    })}
    {edit&&!form&&<button type="button" onClick={()=>{setForm({id:'custom-'+crypto.randomUUID(),label:'',url:''});setError('');}} className="mt-1 rounded-lg px-2.5 py-2 text-xs text-[var(--accent-text)] hover:bg-[var(--bg-surface-hover)] flex items-center gap-2"><Plus size={14}/>Add app</button>}
    {edit&&form&&<form onSubmit={save} className="mt-1 space-y-2 border-t border-[var(--border-subtle)] p-2">
      <label className="block text-xs text-[var(--text-muted)]">App name<input value={form.label} required maxLength={80} onChange={e=>setForm({...form,label:e.target.value})} className="mt-1 block w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1.5 text-sm text-[var(--text-primary)]"/></label>
      <label className="block text-xs text-[var(--text-muted)]">App URL<input type="url" value={form.url} required maxLength={2048} onChange={e=>setForm({...form,url:e.target.value})} className="mt-1 block w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1.5 text-sm text-[var(--text-primary)]"/></label>
      <p className="text-[11px] text-[var(--text-muted)]">Saved only in this browser. App links open in a new tab to preserve your draft. Never enter passwords, tokens or secret links.</p>
      <div className="flex items-center gap-2"><button type="submit" className="rounded-lg bg-[var(--accent)] px-2.5 py-1.5 text-xs text-[var(--accent-fg)]">Save</button><button type="button" onClick={()=>{setForm(null);setError('');}} className={buttonClass}><X size={15} aria-label="Cancel"/></button></div>
    </form>}
    {error&&<p role="alert" className="p-2 text-xs text-red-600 dark:text-red-300">{error}</p>}
  </div>}
 </div>;
}
