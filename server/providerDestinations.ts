// Owner-approved provider origins. Independent from credential binding in egress.ts.
const builtin=new Set(['https://api.openai.com','https://generativelanguage.googleapis.com']);
export function isApprovedProviderOrigin(value:string):boolean{
  try{
    const url=new URL(value);
    if(url.username||url.password||!['https:','http:'].includes(url.protocol))return false;
    const configured=(process.env.LULU_PROVIDER_ORIGINS??'').split(',').map(x=>x.trim()).filter(Boolean);
    const allowed=new Set(builtin);
    for(const item of configured){const u=new URL(item);if(u.origin!==item||u.username||u.password||!['http:','https:'].includes(u.protocol))return false;allowed.add(u.origin);}
    return allowed.has(url.origin);
  }catch{return false;}
}
