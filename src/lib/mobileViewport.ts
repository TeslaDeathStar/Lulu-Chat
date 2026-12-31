// Safari's layout viewport and actual keyboard-visible viewport can differ.
// Do not override viewport geometry while the user is pinch-zoomed.
export interface ViewportSample {height:number;offsetTop:number;pageTop:number;scale:number;layoutHeight:number;editing:boolean}
export function mobileViewportMetrics(sample:ViewportSample){
 const {height,offsetTop,pageTop,scale,layoutHeight,editing}=sample;
 if(![height,offsetTop,pageTop,scale,layoutHeight].every(Number.isFinite)||height<=0||layoutHeight<=0||Math.abs(scale-1)>0.01)return null;
 return {height,offsetTop:Math.max(0,offsetTop),pageTop:Math.max(0,pageTop),keyboard:editing&&layoutHeight-height>80};
}
const editingText=()=>{const e=document.activeElement;if(e instanceof HTMLTextAreaElement)return !e.readOnly&&!e.disabled;if(e instanceof HTMLInputElement)return !e.readOnly&&!e.disabled&&!['button','checkbox','radio','range','file','submit','reset','hidden','color','image'].includes(e.type);return e instanceof HTMLElement&&e.isContentEditable;};

export function bindMobileViewport(){
 const mq=window.matchMedia('(hover: none) and (pointer: coarse)'),vp=window.visualViewport;
 const root=document.documentElement;let frame=0;
 const clear=()=>{root.style.removeProperty('--lulu-measured-height');root.style.removeProperty('--lulu-measured-offset');root.style.removeProperty('--lulu-measured-page-top');delete root.dataset.luluKeyboard;};
 const update=()=>{frame=0;
  if(!mq.matches||!vp){clear();return;}
  const metrics=mobileViewportMetrics({height:vp.height,offsetTop:vp.offsetTop,pageTop:vp.pageTop,scale:vp.scale,layoutHeight:window.innerHeight,editing:editingText()});
  if(!metrics){clear();return;}
  root.style.setProperty('--lulu-measured-height',metrics.height+'px');
  root.style.setProperty('--lulu-measured-offset',metrics.offsetTop+'px');
  root.style.setProperty('--lulu-measured-page-top',metrics.pageTop+'px');
  if(metrics.keyboard)root.dataset.luluKeyboard='true';else delete root.dataset.luluKeyboard;
 };
 const schedule=()=>{if(!frame)frame=requestAnimationFrame(update);};
 window.addEventListener('resize',schedule);window.addEventListener('pageshow',schedule);
 vp?.addEventListener('resize',schedule);vp?.addEventListener('scroll',schedule);
 document.addEventListener('focusin',schedule);document.addEventListener('focusout',schedule);
 mq.addEventListener?.('change',schedule);
 update();
 return ()=>{if(frame)cancelAnimationFrame(frame);window.removeEventListener('resize',schedule);window.removeEventListener('pageshow',schedule);vp?.removeEventListener('resize',schedule);vp?.removeEventListener('scroll',schedule);document.removeEventListener('focusin',schedule);document.removeEventListener('focusout',schedule);mq.removeEventListener?.('change',schedule);clear();};
}

// Measure the safe content box without guessed device inset sizes.
export function safeWorkspaceRect(){
 const root=document.getElementById('root');
 if(!root)return {left:0,top:0,right:window.innerWidth,bottom:window.innerHeight,width:window.innerWidth,height:window.innerHeight};
 const r=root.getBoundingClientRect(),css=getComputedStyle(root),n=(s:string)=>parseFloat(s)||0;
 const left=r.left+n(css.paddingLeft),top=r.top+n(css.paddingTop),right=r.right-n(css.paddingRight),bottom=r.bottom-n(css.paddingBottom);
 return {left,top,right,bottom,width:Math.max(0,right-left),height:Math.max(0,bottom-top)};
}
