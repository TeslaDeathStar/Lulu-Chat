import {useState} from 'react';

export type LivePresentation = 'classic' | 'desk';
export type WelcomePresentation = 'face' | 'standing';
export type HudCorner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
export type HudTint = 'violet' | 'graphite' | 'teal' | 'rose';
export interface LivePresentationPrefs {
  welcome: WelcomePresentation;
  live: LivePresentation;
  corner: HudCorner;
  tint: HudTint;
  opacity: number;
  fontSize: number;
  textColor: string;
}
export const DEFAULT_LIVE_PRESENTATION: LivePresentationPrefs = {welcome:'face',live:'classic',corner:'bottom-right',tint:'violet',opacity:85,fontSize:14,textColor:'#f5f3ff'};
const choices = <T extends string>(v:unknown, values:readonly T[], fallback:T):T => typeof v==='string' && (values as readonly string[]).includes(v) ? v as T : fallback;
const bounded = (v:unknown,min:number,max:number,fallback:number):number => typeof v==='number'&&Number.isFinite(v)?Math.min(max,Math.max(min,Math.round(v))):fallback;
export function normalizeLivePresentation(value:unknown):LivePresentationPrefs {
  const v = value&&typeof value==='object'&&!Array.isArray(value)?value as Partial<LivePresentationPrefs>:{};
  return {welcome:choices(v.welcome,['face','standing'],DEFAULT_LIVE_PRESENTATION.welcome),live:choices(v.live,['classic','desk'],DEFAULT_LIVE_PRESENTATION.live),corner:choices(v.corner,['top-left','top-right','bottom-left','bottom-right'],DEFAULT_LIVE_PRESENTATION.corner),tint:choices(v.tint,['violet','graphite','teal','rose'],DEFAULT_LIVE_PRESENTATION.tint),opacity:bounded(v.opacity,55,100,DEFAULT_LIVE_PRESENTATION.opacity),fontSize:bounded(v.fontSize,12,22,DEFAULT_LIVE_PRESENTATION.fontSize),textColor:typeof v.textColor==='string'&&/^#[0-9a-fA-F]{6}$/.test(v.textColor)?v.textColor:DEFAULT_LIVE_PRESENTATION.textColor};
}
const key=(owner:string)=>'lulu.live-presentation.v1:'+encodeURIComponent(owner);
export function readLivePresentation(owner?:string):LivePresentationPrefs {
  if(!owner||typeof window==='undefined')return DEFAULT_LIVE_PRESENTATION;
  try{return normalizeLivePresentation(JSON.parse(window.localStorage.getItem(key(owner))??'null'))}catch{return DEFAULT_LIVE_PRESENTATION;}
}
export function saveLivePresentation(owner:string,prefs:LivePresentationPrefs):void {
  if(!owner||typeof window==='undefined')throw new Error('An authenticated account is required.');
  window.localStorage.setItem(key(owner),JSON.stringify(normalizeLivePresentation(prefs)));
}
export function useLivePresentation(owner?:string){
  const [record,setRecord]=useState(()=>({owner,prefs:readLivePresentation(owner),error:''}));
  const state=record.owner===owner?record:{owner,prefs:readLivePresentation(owner),error:''};
  function update(patch:Partial<LivePresentationPrefs>){
    if(!owner)return;
    const prefs=normalizeLivePresentation({...state.prefs,...patch});
    try{saveLivePresentation(owner,prefs);setRecord({owner,prefs,error:''});}
    catch{setRecord({owner,prefs,error:'Appearance changes could not be saved in this browser.'});}
  }
  return {...state,update};
}
export const HUD_TINTS:Record<HudTint,string>={violet:'25,19,40',graphite:'20,20,22',teal:'15,33,38',rose:'39,21,33'};
