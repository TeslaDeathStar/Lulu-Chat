import {useEffect,useRef,useState} from 'react';
import {ArrowLeft,X,Search,SlidersHorizontal,Plug,Palette,ShieldCheck,Server} from 'lucide-react';
import type {UserRole} from '../shared/types';
import type {SettingsTab} from './SettingsView';
import {roleLabel} from '../lib/rolePresentation';
import {CapabilityLabel} from './CapabilityLabel';
import {LuluEmblem} from './LuluEmblem';

export const settingsNavigationDesktopQuery='(min-width: 640px), (min-width: 480px) and (pointer: fine)';
export const settingsLabels:Record<SettingsTab,string>={profiles:'Model Profiles',providers:'Model Providers & Gateways',mcp:'MCP Tool Connector',shield:'Shield & Security',appearance:'Appearance'};
export const settingsDescriptions:Record<SettingsTab,string>={profiles:'Choose or configure model profiles and voices',providers:'Manage named provider connections, API keys and model lists',mcp:'Connected tool servers and built-in tool configuration',shield:'Security policies, users, audit log and session controls',appearance:'Theme, colors, Live presentation and companions'};
const groups=[
 {label:'Preferences',items:[{id:'profiles',icon:SlidersHorizontal,adminOnly:false},{id:'appearance',icon:Palette,adminOnly:false}]},
 {label:'Integrations',items:[{id:'providers',icon:Server,adminOnly:true},{id:'mcp',icon:Plug,adminOnly:true}]},
 {label:'Security',items:[{id:'shield',icon:ShieldCheck,adminOnly:true}]},
] as const;
export function visibleSettingsGroups(role:UserRole|undefined,search:string){const query=search.trim().toLowerCase();return groups.map(group=>({...group,items:group.items.filter(item=>(role==='admin'||!item.adminOnly)&&(!query||(settingsLabels[item.id]+' '+settingsDescriptions[item.id]).toLowerCase().includes(query)))})).filter(group=>group.items.length);}
interface Props{role?:UserRole;username?:string;selected:SettingsTab;mobileOpen:boolean;onSelect:(tab:SettingsTab)=>void;onBack:()=>void;onClose:()=>void}
export function SettingsNavigation({role,username,selected,mobileOpen,onSelect,onBack,onClose}:Props){
 const [search,setSearch]=useState('');const backButton=useRef<HTMLButtonElement>(null);
 const isDesktop=()=>window.matchMedia(settingsNavigationDesktopQuery).matches;
 useEffect(()=>{if(mobileOpen&&!isDesktop())backButton.current?.focus();},[mobileOpen]);
 useEffect(()=>{if(!mobileOpen)return;const escape=(e:KeyboardEvent)=>{if(e.key==='Escape'&&!isDesktop()){e.preventDefault();onClose();}};document.addEventListener('keydown',escape);return()=>document.removeEventListener('keydown',escape);},[mobileOpen,onClose]);
 const filtered=visibleSettingsGroups(role,search);
 return <aside id="settings-navigation" aria-label="Settings navigation" data-mobile-open={mobileOpen} className="lulu-settings-nav bg-[var(--bg-sidebar)]">
  <div className="lulu-settings-nav-fixed">
   <div className="flex items-center justify-between gap-2"><button ref={backButton} type="button" onClick={onBack} className="lulu-settings-nav-back flex items-center gap-2 rounded-lg text-sm font-medium hover:bg-[var(--bg-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"><ArrowLeft className="h-4 w-4" aria-hidden="true"/>Back to app</button><button type="button" onClick={onClose} aria-label="Close settings navigation" className="lulu-settings-mobile-close rounded-lg p-2 hover:bg-[var(--bg-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"><X className="h-4 w-4" aria-hidden="true"/></button></div>
   <div className="flex gap-2 items-center px-2 pt-3 min-w-0"><LuluEmblem size="sm"/><div className="min-w-0"><span className="block text-sm font-medium truncate">{username||'Account'}</span><span className="block text-[11px] text-[var(--text-muted)]">{roleLabel(role)}</span></div></div>
   <div className="relative mt-3"><Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--text-muted)]" aria-hidden="true"/><input aria-label="Search settings" type="search" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search" className="w-full min-w-0 rounded-full border border-[var(--border-default)] bg-transparent pl-9 pr-3 py-2 text-sm placeholder:text-[var(--text-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-ring)]"/></div>
  </div>
  <nav className="lulu-settings-nav-scroll" aria-label="Settings sections">
   {filtered.map(group=><div key={group.label}><p className="lulu-settings-nav-label">{group.label}</p><div className="space-y-0.5">{group.items.map(({id,icon:Icon,adminOnly})=><button key={id} type="button" aria-label={settingsLabels[id]} aria-current={selected===id?'page':undefined} onClick={()=>onSelect(id)} className={'lulu-settings-nav-item flex w-full items-start gap-2 rounded-lg text-left text-sm leading-snug transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] '+(selected===id?'bg-[var(--bg-surface-active)] text-[var(--text-primary)] font-medium':'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]')}><Icon className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true"/><span className="min-w-0 flex-1">{settingsLabels[id]}<span className="block mt-1"><CapabilityLabel level={adminOnly||id==='profiles'&&role==='admin'?'admin':'user'}/></span></span></button>)}</div></div>)}
   {!filtered.length&&<p className="px-2 text-xs text-[var(--text-muted)]" role="status">No matching settings.</p>}
  </nav>
 </aside>;
}
