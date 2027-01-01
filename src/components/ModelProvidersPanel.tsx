import {useEffect,useRef,useState} from 'react';
import {Server,Plus,MoreHorizontal,RefreshCw} from 'lucide-react';
import {apiFetch} from '../lib/api';
import type {ProviderType} from '../shared/types';

type CredentialSource='connection'|'legacy'|'none';
type Row={id:string;type:ProviderType;endpoint:string;name:string;enabled:boolean;custom:boolean;profileCount:number;credentialConfigured:boolean;credentialSource?:CredentialSource;connectionManaged?:boolean;status:string;originApprovalRequired?:boolean;lastTest?:{checkedAt:string;ok:boolean;models:string[];error?:string}};
type Choice='ollama'|'gateway'|'openai'|'gemini_api'|'gemini_live';

const GEMINI='https://generativelanguage.googleapis.com';
const OPENAI='https://api.openai.com/v1';
const providerChoices:Record<Choice,{type:ProviderType;label:string;endpoint:string;fixed:boolean}>={
  ollama:{type:'ollama',label:'Ollama',endpoint:'',fixed:false},
  gateway:{type:'openai_compatible',label:'OpenAI-compatible gateway',endpoint:'',fixed:false},
  openai:{type:'openai_compatible',label:'OpenAI',endpoint:OPENAI,fixed:true},
  gemini_api:{type:'gemini_api',label:'Gemini API',endpoint:GEMINI,fixed:true},
  gemini_live:{type:'gemini_live',label:'Gemini Live',endpoint:GEMINI,fixed:true},
};
const field="mt-1 w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-input)] px-3 py-2 text-sm text-[var(--text-primary)]";
const button="px-3 py-2 rounded-md border border-[var(--border-default)] text-sm hover:bg-[var(--bg-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] disabled:opacity-50";
const primary="px-3 py-2 rounded-md bg-[var(--accent)] text-[var(--accent-fg)] text-sm font-medium hover:bg-[var(--accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] disabled:opacity-50";
const label="block text-xs text-[var(--text-muted)]";
const labels:Record<string,string>={configured_unverified:'Configured · untested',not_configured:'Not configured',last_test_passed:'Last test passed',last_test_failed:'Last test failed',disabled:'Disabled',origin_not_approved:'Origin approval required'};

function choiceFor(r:Row):Choice{
  if(r.type==='openai_compatible')return r.endpoint===OPENAI?'openai':'gateway';
  return r.type;
}
function validEndpoint(value:string):URL|null{
  try{
    const url=new URL(value.trim());
    return ['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&!url.search&&!url.hash?url:null;
  }catch{return null;}
}
function credentialLabel(r:Row){
  return r.credentialSource==='connection'?'Connection key saved':r.credentialSource==='legacy'?'Existing server key':r.credentialConfigured?'Credential configured':'No connection key';
}
async function call(url:string,method='GET',body?:unknown){
  const res=await apiFetch(url,{method,headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  let data:any;try{data=await res.json();}catch{throw Error('Provider request failed (HTTP '+res.status+').');}
  if(!res.ok)throw Error(data.error||'Provider request failed');
  return data;
}
export function ProviderConnectionPicker({onSelect,disabled,connectionId,providerType,endpoint,revision=0}:{onSelect:(type:ProviderType,url:string,connectionId:string|null,modelIds?:string[])=>void;disabled?:boolean;connectionId?:string|null;providerType:ProviderType;endpoint:string;revision?:number}){
  const[rows,setRows]=useState<Row[]>([]);
  useEffect(()=>{let active=true;void call('/api/model-providers').then(x=>{if(active)setRows(x.providers);}).catch(()=>{});return()=>{active=false};},[revision]);
  const eligible=rows.filter(r=>r.enabled&&!r.originApprovalRequired&&r.status!=='origin_not_approved'&&r.status!=='not_configured');
  const profileEndpoint=(r:Row)=>r.type.startsWith('gemini')&&r.endpoint===GEMINI?'':r.endpoint;
  const selected=connectionId??eligible.find(r=>!r.connectionManaged&&r.type===providerType&&profileEndpoint(r)===endpoint)?.id??'';
  const unavailable=Boolean(selected&&!eligible.some(r=>r.id===selected));
  return <label className={label}>Saved provider connection<select aria-label="Saved provider connection" disabled={disabled} className={field} value={selected} onChange={e=>{
    const r=eligible.find(x=>x.id===e.target.value);
    if(r)onSelect(r.type,profileEndpoint(r),r.connectionManaged?r.id:null,r.lastTest?.ok?r.lastTest.models:undefined);
    else onSelect(providerType,endpoint,null);
  }}>
    <option value="">Manual / existing server route</option>
    {unavailable&&<option value={selected} disabled>{rows.find(r=>r.id===selected)?.name??'Previously selected connection'} (unavailable)</option>}
    {eligible.map(r=><option key={r.id} value={r.id}>{r.name} · {r.endpoint} {r.connectionManaged?'':'(existing route)'}</option>)}
  </select></label>;
}

type Editor={mode:'add'|'edit'|'replace';row?:Row};
export function ModelProvidersPanel({onConnectionsChanged}:{onConnectionsChanged?:()=>void}){
  const[geminiEligible,setGeminiEligible]=useState(false);
  const[legacyTests,setLegacyTests]=useState<Record<string,NonNullable<Row['lastTest']>>>({});
  const[rows,setRows]=useState<Row[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[menu,setMenu]=useState(''),[editor,setEditor]=useState<Editor|null>(null);
  const[name,setName]=useState(''),[endpoint,setEndpoint]=useState(''),[choice,setChoice]=useState<Choice>('ollama'),[approved,setApproved]=useState(false),[remove,setRemove]=useState<Row|null>(null);
  // The key remains only in an uncontrolled password field until submission. No React
  // state, URL, browser storage, saved input value, or rendered provider response contains it.
  const keyField=useRef<HTMLInputElement>(null);
  const meta=providerChoices[choice],parsed=validEndpoint(endpoint);
  const custom=editor?.row?editor.row.endpoint!==GEMINI&&editor.row.endpoint!==OPENAI:!meta.fixed;
  const canStoreKey=!editor?.row||editor.row.connectionManaged===true;
  const origin=parsed?.origin??'';
  const approvalNeeded=custom&&(!editor?.row||(editor.row.originApprovalRequired||editor.row.status==='origin_not_approved'));
  const [keyEntered,setKeyEntered]=useState(false);
  function clearKey(){if(keyField.current)keyField.current.value='';setKeyEntered(false);}
  function close(){clearKey();setEditor(null);setApproved(false);}
  function begin(row?:Row,mode:Editor['mode']='add'){
    clearKey();setRemove(null);setMenu('');setError('');setNotice('');
    setEditor({mode:row?mode==='replace'?'replace':'edit':'add',row});
    setName(row?.name??providerChoices.ollama.label);setEndpoint(row?.endpoint??'');setChoice(row?choiceFor(row):'ollama');setApproved(false);
  }
  function changeChoice(next:Choice){
    clearKey();setChoice(next);setName(providerChoices[next].label);setEndpoint(providerChoices[next].endpoint);setApproved(false);
  }
  const refresh=async()=>{
    const x=await call('/api/model-providers');
    setRows(x.providers);setGeminiEligible(x.geminiEligible===true);
  };
  useEffect(()=>{void refresh().catch(e=>setError((e as Error).message));},[]);
  const act=async(fn:()=>Promise<unknown>)=>{
    setBusy(true);setError('');setNotice('');setMenu('');
    try{await fn();await refresh();onConnectionsChanged?.();}catch(e){setError((e as Error).message);}finally{setBusy(false);}
  };
  const runTest=async(id:string)=>{
    const data=await call('/api/model-providers/'+encodeURIComponent(id)+'/test','POST',{});
    const result=data.provider as Row;
    if(!result.connectionManaged&&result.lastTest)setLegacyTests(previous=>({...previous,[id]:result.lastTest!}));
    if(result.lastTest?.ok)setNotice('Connection verified · '+result.lastTest.models.length+' models listed.');
    else setError(result.lastTest?.error||'Connection test did not succeed.');
  };
  async function save(test:boolean){
    if(!editor||busy)return;
    if(!parsed||!name.trim()||(approvalNeeded&&!approved)){setError('Enter a valid endpoint and approve its exact origin before saving.');return;}
    const credential=canStoreKey?keyField.current?.value??'':'';
    // Clear before awaiting: even a failed request requires re-entry.
    clearKey();
    if(credential&&parsed.protocol!=='https:'){setError('Credentials require HTTPS. Use a secure endpoint, or leave the key blank.');return;}
    if(editor.mode==='replace'&&!credential){setError('Enter a new connection key.');return;}
    const payload=editor.row?{name:name.trim(),...(credential?{credential}:{}),...(custom&&approved?{approvedOrigin:origin}:{})}:{name:name.trim(),type:meta.type,endpoint:endpoint.trim(),...(custom&&approved?{approvedOrigin:origin}:{}),...(credential?{credential}:{})};
    await act(async()=>{
      const result=await call('/api/model-providers'+(editor.row?'/'+encodeURIComponent(editor.row.id):''),editor.row?'PUT':'POST',payload);
      close();
      // Saving and testing are separate backend operations; a test failure must not
      // leave the editor open with an Add that would create a duplicate row.
      setNotice('Connection saved.');
      if(test&&result.provider?.id)await runTest(result.provider.id);
    });
  }
  return <section className="space-y-5" aria-label="Provider connections">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-base font-medium flex items-center gap-2">Provider connections <span className="rounded border border-amber-500/35 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-300">Admin</span></h2><p className="mt-1 text-sm text-[var(--text-muted)]">Add an API or local gateway, then test its model list. Up to two Gemini account connections total (API and Live combined), and two OpenAI API connections. Ollama and compatible gateways are additional. A connection test lists available models without generating a reply.</p></div>
      <div className="flex gap-2">
        <button type="button" className={button} disabled={busy} onClick={()=>void act(async()=>{})}><RefreshCw className="inline h-3.5 w-3.5 mr-1"/>Refresh</button>
        <button type="button" className={primary} disabled={busy} onClick={()=>begin()}><Plus className="inline h-4 w-4 mr-1"/>Add connection</button>
      </div>
    </div>
    {error&&<p role="alert" className="text-sm text-red-400 break-words">{error}</p>}
    {notice&&<p role="status" className="text-sm text-emerald-400 break-words">{notice}</p>}
    {editor&&<form aria-label="Provider connection editor" className="space-y-3 rounded-lg border border-[var(--border-default)] p-4" onSubmit={e=>{e.preventDefault();void save(false)}}>
      <h3 className="text-sm font-medium">{editor.mode==='replace'?'Replace connection key':editor.row?'Edit connection':'Add connection'}</h3>
      {!editor.row&&<label className={label}>Provider<select aria-label="Provider" className={field} value={choice} onChange={e=>changeChoice(e.target.value as Choice)}>
        <option value="ollama">Ollama</option><option value="gateway">OpenAI-compatible gateway</option><option value="openai">OpenAI</option><option disabled={!geminiEligible} value="gemini_api">Gemini API</option><option disabled={!geminiEligible} value="gemini_live">Gemini Live</option>
      </select></label>}
      {!geminiEligible&&!editor.row&&<p className="text-xs text-[var(--text-muted)]">Gemini requires this installation’s administrator eligibility setting before a connection can be added.</p>}
      <label className={label}>Connection name<input className={field} value={name} onChange={e=>setName(e.target.value)} required maxLength={80} /></label>
      <label className={label}>Endpoint URL<input className={field} value={endpoint} onChange={e=>{setEndpoint(e.target.value);setApproved(false);clearKey();}} readOnly={!!editor.row||meta.fixed} required type="url" placeholder={choice==='ollama'?'http://192.168.1.10:11434':'https://gateway.example.com/v1'}/></label>
      {!!editor.row&&<p className="text-xs text-[var(--text-muted)]">The endpoint is locked. Add a new connection to use a different endpoint.</p>}
      {custom&&<label className="flex items-start gap-2 text-xs text-[var(--text-muted)]">
        <input type="checkbox" className="mt-0.5 shrink-0" checked={approved} disabled={!origin} required={approvalNeeded} onChange={e=>setApproved(e.target.checked)} />
        <span>{editor.row?'Approve or re-approve':'Approve'} this exact origin: <span className="font-mono text-[var(--text-primary)] break-all">{origin||'enter the endpoint above'}</span>. The approval is limited to this origin, not other network destinations.</span>
      </label>}
      {canStoreKey?<><label className={label}>{editor.mode==='replace'?'New API key':choice==='ollama'?'API key (optional)':'API key'}
        <input ref={keyField} className={field} type="password" autoComplete="new-password" spellCheck={false} autoCapitalize="none" placeholder={editor.row?.credentialConfigured?'Leave blank to keep existing key':'Enter connection key'} onInput={e=>setKeyEntered(e.currentTarget.value.length>0)} disabled={!parsed||parsed.protocol!=='https:'} required={editor.mode==='replace'} />
      </label>
      <p className="text-xs text-[var(--text-muted)]">{parsed?.protocol==='http:'?'HTTP endpoints cannot receive credentials. Use HTTPS to add an API key.':'A new key is stored securely on the server for this connection and never shown again. Leave blank to keep existing settings.'}</p>
      {choice!=='ollama'&&!editor.row&&<p className="text-xs text-[var(--text-muted)]">A connection without its own required key can be saved for later setup, but does not use an existing server key.</p>}</>:<p className="text-xs text-[var(--text-muted)]">This existing server route does not accept a new key. Add a separate named connection with its own key.</p>}
      {keyEntered&&editor.row?.credentialSource==='connection'&&<p className="text-xs text-amber-400">Saving replaces the existing connection key.</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={button} disabled={busy} onClick={close}>Cancel</button>
        <button type="submit" className={button} disabled={busy||!parsed||!name.trim()||(approvalNeeded&&!approved)||(editor.mode==='replace'&&!keyEntered)}>Save</button>
        <button type="button" className={primary} disabled={busy||!parsed||!name.trim()||(approvalNeeded&&!approved)||(editor.mode==='replace'&&!keyEntered)} onClick={()=>void save(true)}>Save & test</button>
      </div>
    </form>}
    <div className="divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
      {rows.length===0&&<p className="py-5 text-sm text-[var(--text-muted)]">No configured provider connections.</p>}
      {rows.map(row=>{const localTest=legacyTests[row.id];const r={...row,lastTest:row.lastTest??localTest,status:!row.connectionManaged&&localTest?(localTest.ok?'last_test_passed':'last_test_failed'):row.status};return <div key={r.id} className="py-4 grid grid-cols-[20px_minmax(0,1fr)] gap-x-3 gap-y-2 sm:flex sm:gap-3 sm:items-start">
        <Server className="h-5 w-5 shrink-0 text-[var(--text-muted)] mt-1"/>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium break-words">{r.name} <span className="ml-1 text-xs font-normal text-[var(--text-muted)]">{r.profileCount} profile{r.profileCount===1?'':'s'}</span></h3>
          <p className="mt-1 text-xs break-all text-[var(--text-muted)]">{r.endpoint}</p>
          <p className="mt-1 text-xs text-[var(--text-muted)]">{labels[r.status]??r.status} · {credentialLabel(r)}{r.connectionManaged?'':' · Existing route'}</p>
          {r.lastTest&&<details className="mt-2 text-xs text-[var(--text-muted)]" open={r.lastTest.ok}>
            <summary>{r.lastTest.ok?r.lastTest.models.length+' models listed':r.lastTest.error||'Connection test failed'} · {new Date(r.lastTest.checkedAt).toLocaleString()}</summary>
            {r.lastTest.models.map(model=><p key={model} className="break-all py-0.5">{model}</p>)}
          </details>}
          {remove?.id===r.id&&<div role="alertdialog" aria-label="Confirm connection key removal" className="mt-3 rounded border border-red-500/40 p-3 space-y-2 text-xs">
            <p>Remove the saved connection key for {r.name}? This may disconnect its profiles. It will not revoke the key at the provider or change a legacy server key.</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={button} disabled={busy} onClick={()=>setRemove(null)}>Cancel</button>
              <button type="button" className={button+" text-red-400"} disabled={busy} onClick={()=>void act(async()=>{await call('/api/model-providers/'+encodeURIComponent(r.id),'PUT',{credential:null});setRemove(null);setNotice('Connection key removed.');})}>Remove saved key</button>
            </div>
          </div>}
        </div>
        <div className="relative col-start-2 flex items-center gap-2 shrink-0">
          <button type="button" className={button} disabled={busy||!r.enabled||(r.originApprovalRequired||r.status==='origin_not_approved')} onClick={()=>void act(()=>runTest(r.id))}>Test / models</button>
          {r.connectionManaged&&<button type="button" className={button} aria-label={'Actions for '+r.name} aria-expanded={menu===r.id} disabled={busy} onClick={()=>setMenu(menu===r.id?'':r.id)}><MoreHorizontal className="h-4 w-4"/></button>}
          {r.connectionManaged&&menu===r.id&&<div className="absolute right-0 top-full mt-1 z-10 min-w-44 border border-[var(--border-default)] rounded-md bg-[var(--bg-surface)] shadow-lg text-sm">
            <button type="button" className="block w-full text-left px-3 py-2 hover:bg-[var(--bg-surface-hover)]" onClick={()=>begin(r,'edit')}>Edit connection</button>
            {r.connectionManaged&&validEndpoint(r.endpoint)?.protocol==='https:'&&<button type="button" className="block w-full text-left px-3 py-2 hover:bg-[var(--bg-surface-hover)]" onClick={()=>begin(r,'replace')}>{r.credentialSource==='connection'?'Replace key':'Add connection key'}</button>}
            {r.connectionManaged&&r.credentialSource==='connection'&&<button type="button" className="block w-full text-left px-3 py-2 text-red-400 hover:bg-[var(--bg-surface-hover)]" onClick={()=>{setMenu('');setRemove(r);}}>Remove key</button>}
            <button type="button" className="block w-full text-left px-3 py-2 hover:bg-[var(--bg-surface-hover)]" onClick={()=>void act(()=>call('/api/model-providers/'+encodeURIComponent(r.id),'PUT',{enabled:!r.enabled}))}>{r.enabled?'Disable':'Enable'}</button>
          </div>}
        </div>
      </div>})}
    </div>
  </section>;
}
