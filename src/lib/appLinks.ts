export type AppLink={id:string;label:string;url:string};
export const APP_LINKS_KEY='lulu.app-links.v1';
// Generic installations start with only the current application; add your own real app URLs.
export const DEFAULT_APP_LINKS:readonly AppLink[]=[];
const RESERVED_LINKS:readonly AppLink[]=[];
const MAX_LINKS=30;
const key=(url:string)=>url.replace(/\/+$/,'');
const isLocal=(host:string):boolean=>{
 const name=host.toLowerCase().replace(/^\[|\]$/g,'');
 if(name==='localhost'||name==='::1')return true;
 if(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+local$/.test(name))return true;
 if(/^(?:fc|fd)[0-9a-f]{2}:/.test(name))return true;
 const bytes=name.split('.');if(bytes.length!==4||bytes.some(x=>!/^\d{1,3}$/.test(x)||Number(x)>255))return false;
 const [a,b]=bytes.map(Number);
 return a===127||a===10||(a===172&&b>=16&&b<=31)||(a===192&&b===168);
};
export function normalizeAppUrl(raw:unknown):string{
 if(typeof raw!=='string'||!raw||raw.length>2048||/[\s\u0000-\u001f\u007f\\?#]/.test(raw)||!/^https?:\/\//i.test(raw))throw Error('Enter a complete HTTPS or approved local HTTP URL, without credentials, query or fragment.');
 let u:URL;try{u=new URL(raw);}catch{throw Error('Invalid app URL.');}
 if(u.username||u.password||u.search||u.hash||!u.hostname||(u.protocol!=='https:'&&(u.protocol!=='http:'||!isLocal(u.hostname))))throw Error('Use HTTPS or an explicit local/private HTTP address.');
 // Never save known secret-like material in a link path.
 let decoded:string;try{decoded=decodeURIComponent(u.pathname);}catch{throw Error('Malformed URL path.');}
 if(/[\u0000-\u001f\u007f\\?#]/.test(decoded)||/(?:gh[pousr]_[a-z0-9]{12,}|github_pat_[a-z0-9_]{12,}|sk[-_][a-z0-9_-]{12,}|(?:token|secret|password|api[-_]?key|authorization)[=/:][^/]+)/i.test(decoded))throw Error('Do not include credentials or tokens in app links.');
 return u.href;
}
export function normalizeAppLink(input:unknown):AppLink{
 if(!input||typeof input!=='object'||Array.isArray(input))throw Error('Invalid app link.');
 const r=input as Record<string,unknown>;
 if(Object.keys(r).length!==3||typeof r.id!=='string'||!/^[A-Za-z0-9_-]{1,80}$/.test(r.id)||(r.id==='lulu'||RESERVED_LINKS.some(x=>x.id===r.id))||typeof r.label!=='string'||/[\u0000-\u001f\u007f]/.test(r.label)||!r.label.trim()||r.label.trim().toLowerCase()==='lulu chat'||r.label.trim().length>80)throw Error('Enter an app name of 1–80 characters.');
 return {id:r.id,label:r.label.trim(),url:normalizeAppUrl(r.url)};
}
export function validateCustomLinks(raw:unknown):AppLink[]{
 if(!Array.isArray(raw)||raw.length>MAX_LINKS)throw Error('At most 30 custom app links are allowed.');
 const rows=raw.map(normalizeAppLink);
 const all=[...RESERVED_LINKS,...rows];
 if(new Set(all.map(x=>x.id)).size!==all.length||new Set(all.map(x=>x.label.toLowerCase())).size!==all.length||new Set(all.map(x=>key(x.url))).size!==all.length)throw Error('App names and destinations must be unique.');
 return rows;
}
type LinkStorage=Pick<Storage,'getItem'|'setItem'>;
export function readCustomLinks(storage?:LinkStorage):AppLink[]{
 try{const raw=(storage??window.localStorage).getItem(APP_LINKS_KEY);return raw===null?[]:validateCustomLinks(JSON.parse(raw));}catch{return [];}
}
export function writeCustomLinks(rows:AppLink[],storage?:LinkStorage):AppLink[]{
 const safe=validateCustomLinks(rows);(storage??window.localStorage).setItem(APP_LINKS_KEY,JSON.stringify(safe));return safe;
}
export function allAppLinks(custom:AppLink[]):AppLink[]{return [...DEFAULT_APP_LINKS,...validateCustomLinks(custom)];}
