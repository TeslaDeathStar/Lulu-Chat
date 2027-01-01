import {DEFAULT_LIVE_PRESENTATION,useLivePresentation,type LivePresentationPrefs,type HudCorner,type HudTint} from '../lib/livePresentation';
const selectClass='w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-input)] px-3 py-2 text-sm';
export function LivePresentationSettings({owner}:{owner:string}){
 const {prefs,update,error}=useLivePresentation(owner);
 return <section aria-label="Live presentation settings" className="my-8 space-y-4 rounded-xl border border-[var(--border-default)] bg-[var(--bg-card)] p-4">
  <div><h2 className="text-base font-semibold">Lulu presentation</h2><p className="mt-1 text-xs text-[var(--text-muted)]">Choose the welcome and Live views. Support Desk uses static artwork with the actual live conversation transcript. Settings are saved for this account in this browser.</p></div>
  <div className="grid gap-4 sm:grid-cols-2">
   <label className="space-y-1 text-xs font-medium">Welcome artwork<select aria-label="Welcome artwork" value={prefs.welcome} onChange={e=>update({welcome:e.target.value as LivePresentationPrefs['welcome']})} className={selectClass}><option value="face">Circular portrait</option><option value="standing">Standing Lulu</option></select></label>
   <label className="space-y-1 text-xs font-medium">Live presentation<select aria-label="Live presentation" value={prefs.live} onChange={e=>update({live:e.target.value as LivePresentationPrefs['live']})} className={selectClass}><option value="classic">Classic portrait</option><option value="desk">Support Desk</option></select></label>
   <label className="space-y-1 text-xs font-medium">Transcript corner<select aria-label="Transcript corner" value={prefs.corner} onChange={e=>update({corner:e.target.value as HudCorner})} className={selectClass}><option value="bottom-right">Bottom right</option><option value="top-right">Top right</option><option value="bottom-left">Bottom left</option><option value="top-left">Top left</option></select></label>
   <label className="space-y-1 text-xs font-medium">Transcript tint<select aria-label="Transcript tint" value={prefs.tint} onChange={e=>update({tint:e.target.value as HudTint})} className={selectClass}><option value="violet">Violet</option><option value="graphite">Graphite</option><option value="teal">Teal</option><option value="rose">Rose</option></select></label>
   <label className="space-y-1 text-xs font-medium">Transcript opacity (%)<select aria-label="Transcript opacity" value={prefs.opacity} onChange={e=>update({opacity:Number(e.target.value)})} className={selectClass}>{Array.from({length:46},(_,i)=>55+i).map(v=><option key={v} value={v}>{v}%</option>)}</select></label>
   <label className="space-y-1 text-xs font-medium">Transcript font size (px)<select aria-label="Transcript font size" value={prefs.fontSize} onChange={e=>update({fontSize:Number(e.target.value)})} className={selectClass}>{Array.from({length:11},(_,i)=>12+i).map(v=><option key={v} value={v}>{v} px</option>)}</select></label>
   <label className="space-y-1 text-xs font-medium">Transcript text color<input aria-label="Transcript text color" type="color" value={prefs.textColor} onChange={e=>update({textColor:e.target.value})} className={selectClass+' h-10'}/></label>
  </div>
  <button type="button" onClick={()=>update(DEFAULT_LIVE_PRESENTATION)} className="rounded-lg border border-[var(--border-default)] px-3 py-2 text-xs hover:bg-[var(--bg-surface-hover)]">Reset Lulu presentation</button>
  {error&&<p role="alert" className="text-xs text-amber-500">{error}</p>}
 </section>
}
