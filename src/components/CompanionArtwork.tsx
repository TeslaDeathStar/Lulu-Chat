import {useEffect,useState,useRef} from 'react';
import type {CompanionAsset,CompanionGallery} from '../shared/companion';
import {fetchCompanionArtwork,fetchCompanionGallery} from '../lib/api';

// An old tab must discard its visible art when hidden or re-focused, then
// revalidate the immutable user ID from authenticated status before rendering.
export function useCompanionGallery(owner?:string){
 const [gallery,setGallery]=useState<CompanionGallery|null>(null),[error,setError]=useState('');const active=useRef(false),requestRef=useRef<AbortController|undefined>(undefined),refreshRef=useRef<(()=>void)|undefined>(undefined);
 useEffect(()=>{active.current=true;
  function clear(){requestRef.current?.abort();requestRef.current=undefined;setGallery(null);}
  function refresh(){clear();setError('');if(!owner||document.visibilityState==='hidden')return;const c=new AbortController();requestRef.current=c;void fetchCompanionGallery(owner,c.signal).then(g=>{if(!c.signal.aborted&&g.ownerId===owner)setGallery(g);}).catch(e=>{if(!c.signal.aborted)setError(e instanceof Error?e.message:'Companion gallery unavailable.');});}
  refreshRef.current=refresh;const visibility=()=>document.visibilityState==='hidden'?clear():refresh();
  document.addEventListener('visibilitychange',visibility);window.addEventListener('focus',refresh);refresh();
  return()=>{active.current=false;refreshRef.current=undefined;requestRef.current?.abort();document.removeEventListener('visibilitychange',visibility);window.removeEventListener('focus',refresh);};
 },[owner]);
 const update=(g:CompanionGallery)=>{if(active.current&&g.ownerId===owner)refreshRef.current?.();};
 return {gallery:gallery?.ownerId===owner?gallery:null,update,error};
}
export function CompanionArtwork({owner,asset,size=48}:{owner:string;asset:CompanionAsset;size?:number}){
 const key=owner+':'+asset.id;const [image,setImage]=useState<{key:string;url:string}|null>(null);
 useEffect(()=>{let url:string|undefined;const controller=new AbortController();setImage(null);void fetchCompanionArtwork(owner,asset.id,controller.signal).then(b=>{if(controller.signal.aborted)return;url=URL.createObjectURL(b);setImage({key,url});}).catch(()=>{if(!controller.signal.aborted)setImage(null);});return()=>{controller.abort();if(url)URL.revokeObjectURL(url);};},[key,owner,asset.id]);
 return image?.key===key?<img src={image.url} alt={asset.name+' companion'} className="shrink-0 rounded-lg object-contain" style={{width:size,height:size}}/>:null;
}
export function CompanionDisplay({owner}:{owner:string}){const {gallery}=useCompanionGallery(owner);const asset=gallery?.assets.find(x=>x.id===gallery.selectedId&&!x.archivedAt);return gallery&&asset?<CompanionArtwork owner={gallery.ownerId} asset={asset} size={36}/>:null;}

export function LuluCustomArtwork({owner,asset,fallback,alt}:{owner:string;asset:CompanionAsset;fallback:string;alt:string}){
 const key=owner+':'+asset.id;const [image,setImage]=useState<{key:string;url:string}|null>(null);
 useEffect(()=>{let url:string|undefined;const c=new AbortController();setImage(null);void fetchCompanionArtwork(owner,asset.id,c.signal).then(b=>{if(c.signal.aborted)return;url=URL.createObjectURL(b);setImage({key,url});}).catch(()=>{if(!c.signal.aborted)setImage(null);});return()=>{c.abort();if(url)URL.revokeObjectURL(url);};},[key,owner,asset.id]);
 return <img src={image?.key===key?image.url:fallback} alt={image?.key===key?'Custom Lulu portrait':alt} referrerPolicy="no-referrer" className="h-full w-full rounded-full object-cover object-top"/>;
}
