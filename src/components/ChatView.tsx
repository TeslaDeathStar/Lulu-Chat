import {CompanionDisplay,useCompanionGallery} from './CompanionArtwork';
import {PRODUCT_NAME} from '../lib/rolePresentation';
import {CapabilityLabel} from './CapabilityLabel';
import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Radio,
  PanelLeftOpen,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type { ChatMessage, ModelProfile, ShieldTier } from '../shared/types';
import type { LiveConnectionState } from '../lib/liveClient';
import { LuluEmblem, LuluWelcomePortrait } from './LuluEmblem';
import {HUD_TINTS,useLivePresentation,type HudCorner,type LivePresentation} from '../lib/livePresentation';
import {fetchEdgeAudio} from '../lib/api';
import { ToolTimeline } from './ToolTimeline';

function EdgeReadAloud({profileId,text}:{profileId:string;text:string}){
  const current=useRef<{player?:HTMLAudioElement;url?:string;request?:AbortController}>({});
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const stop=()=>{const s=current.current;current.current={};s.request?.abort();if(s.player){s.player.onended=null;s.player.onerror=null;s.player.pause();}if(s.url)URL.revokeObjectURL(s.url);};
  useEffect(()=>()=>stop(),[profileId,text]);
  const speak=async()=>{
    if(current.current.request){stop();setBusy(false);return;}
    setError('');setBusy(true);
    const request=new AbortController();current.current={request};
    try{
      const blob=await fetchEdgeAudio(profileId,text,request.signal);
      if(request.signal.aborted||current.current.request!==request)return;
      const url=URL.createObjectURL(blob),player=new Audio(url);
      current.current={request,url,player};
      const done=(message:string)=>{if(current.current.request!==request)return;stop();setBusy(false);setError(message);};
      player.onended=()=>done('');
      player.onerror=()=>done('Audio playback failed.');
      await player.play();
    }catch(e){if(!request.signal.aborted&&current.current.request===request){stop();setBusy(false);setError(e instanceof Error?e.message:'Speech failed.');}}
  };
  return <div className="mt-2 space-y-1">
    <button type="button" onClick={()=>void speak()} className="text-xs text-[var(--accent-text)]">{busy?'Stop speech':'Read aloud · Edge (online)'}</button>
    {error&&<p role="alert" className="text-xs text-red-500">{error}</p>}
  </div>;
}

interface ChatViewProps {
  companionOwnerId?:string;
  conversationTitle?: string;
  messages: ChatMessage[];
  activeProfile: ModelProfile | null;
  shieldTier: ShieldTier;
  canManageTools?:boolean;
  connectedToolCount: number | null;
  builtinToolCount: number | null;
  pendingApprovalCount: number | null;
  liveState: LiveConnectionState;
  localVoiceActive?: boolean;
  liveMeta: { model?: string; voiceName?: string; endpoint?: string } | null;
  liveError: { status?: number; code?: string; message: string } | null;
  onApproveTool: (approvalId: string, decision: 'approve' | 'deny') => Promise<void>;
  onOpenMcpSettings: () => void;
  onOpenSidebar: () => void;
  composer: React.ReactNode;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function formatShieldLabel(tier: ShieldTier): string {
  if (tier === 'ask') return 'Shield: Ask for approval';
  if (tier === 'full_access') return 'Shield: Full access';
  return 'Shield: Approve for me';
}

function ThoughtDisclosure({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mb-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <span>Reasoning</span>
      </button>
      {open && (
        <div className="border-t border-[var(--border-subtle)] px-3 py-2 text-xs leading-relaxed text-[var(--text-muted)] whitespace-pre-wrap">
          {text}
        </div>
      )}
    </div>
  );
}

function ErrorExcerptDisclosure({ excerpt }: { excerpt: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2 border-t border-red-500/25 pt-1.5">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-1 text-[11px] text-red-700 dark:text-red-300/80 hover:opacity-80 transition-opacity"
      >
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        <span>{open ? 'Hide truncated proxy excerpt' : 'Show truncated proxy excerpt'}</span>
      </button>
      {open && (
        <pre className="mt-1.5 max-h-36 overflow-auto rounded-lg border border-red-500/25 bg-[var(--bg-code)] p-2 font-mono text-[11px] leading-relaxed text-red-800 dark:text-red-200/85 whitespace-pre-wrap break-words">
          {excerpt}
        </pre>
      )}
    </div>
  );
}

export function ChatView({
  companionOwnerId,
  conversationTitle,
  messages,
  activeProfile,
  shieldTier,
  canManageTools=false,
  connectedToolCount,
  builtinToolCount,
  pendingApprovalCount,
  liveState,
  localVoiceActive=false,
  liveMeta,
  liveError,
  onApproveTool,
  onOpenMcpSettings,
  onOpenSidebar,
  composer,
}: ChatViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const {prefs:appearance,update:changePresentation,error:presentationError}=useLivePresentation(companionOwnerId);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages,appearance.live]);

  const showEmpty = messages.length === 0;
  const showLivePortrait=localVoiceActive||liveState==='connecting'||liveState==='connected';
  const supportLive=showLivePortrait&&appearance.live==='desk';
  const {gallery}=useCompanionGallery(companionOwnerId);
  const portraitAsset=gallery?.assets.find(x=>x.id===gallery.portraitId&&!x.archivedAt);
  const customPortrait=gallery&&portraitAsset?{owner:gallery.ownerId,asset:portraitAsset}:undefined;

  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Minimal distinct workspace bar */}
      <header className="relative z-10 flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/85 backdrop-blur-md px-3 sm:px-5">
        <div className="flex items-center gap-2.5 min-w-0">
          <button type="button" aria-label="Expand sidebar" onClick={onOpenSidebar} className="shrink-0 rounded-md p-1.5 hover:bg-[var(--bg-chip-hover)] md:hidden"><PanelLeftOpen className="h-5 w-5" /></button>
          <Sparkles className="h-4 w-4 shrink-0 text-[var(--accent-text)]" aria-hidden="true" />{companionOwnerId&&<CompanionDisplay key={companionOwnerId} owner={companionOwnerId}/>}
          <span className="min-w-0 truncate text-[13px] font-medium text-[var(--text-primary)]">
            {conversationTitle || PRODUCT_NAME}
          </span>
        </div>

        {canManageTools&&<button type="button" onClick={onOpenMcpSettings} title="Configure Tools & MCP" aria-label="Configure Tools & MCP" className="flex shrink-0 items-center gap-1.5 text-[10px] sm:gap-2 sm:text-xs text-[var(--text-muted)] hover:text-[var(--accent-text)]">
          <span>{builtinToolCount===null||connectedToolCount===null?'Tools unavailable':`${builtinToolCount+connectedToolCount} tools`}</span>
          <span className="text-[var(--text-subtle)]">·</span>
          <span>{pendingApprovalCount===null?'Approvals unknown':`${pendingApprovalCount} pending`}</span><CapabilityLabel level="admin"/>
        </button>}
      </header>

      {/* Live WebSocket status or failure banner */}
      {(liveState !== 'idle' || liveError) && (
        <div className="relative z-10 shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2">
          <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 text-xs">
            {liveState === 'failed' || liveError ? (
              <div className="flex items-start gap-2 text-red-700 dark:text-red-300">
                <XCircle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400 mt-0.5" />
                <div>
                  <span className="font-medium text-red-800 dark:text-red-200">
                    WS /ws/live failed
                    {liveError?.status ? ` (${liveError.status})` : ''}
                    {liveError?.code ? ` · ${liveError.code}` : ''}:
                  </span>{' '}
                  <span>{liveError?.message || 'Live session connection failed.'}</span>
                </div>
              </div>
            ) : liveState === 'connecting' ? (
              <div className="flex items-center gap-2 text-[var(--accent-text)]">
                <Radio className="h-3.5 w-3.5 animate-pulse" />
                <span>Connecting to Lulu Live…</span>
              </div>
            ) : (
              <div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-300">
                <span className="h-2 w-2 rounded-full bg-emerald-500 dark:bg-emerald-400 shrink-0" />
                <span>
                  Lulu Live connected
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {showLivePortrait&&companionOwnerId&&<div className="relative z-10 flex shrink-0 items-center justify-end gap-2 border-b border-[var(--border-subtle)] px-3 py-1 text-xs"><label className="flex items-center gap-2">Live view<select aria-label="Live view" value={appearance.live} onChange={e=>changePresentation({live:e.target.value as LivePresentation})} className="rounded-md border border-[var(--border-default)] bg-[var(--bg-input)] px-2 py-1"><option value="classic">Classic</option><option value="desk">Support Desk</option></select></label></div>}
      {presentationError&&<p role="alert" className="shrink-0 px-3 py-1 text-xs text-amber-500">{presentationError}</p>}
      {showEmpty && !supportLive ? (
        /* Distinct Lulu Chat centered empty canvas with emblem-scoped rim halo (never tinting the full canvas) */
        <div className="lulu-chat-empty lulu-empty-ambient relative z-10 flex min-h-0 flex-1 flex-col items-center justify-center px-3 sm:px-6 pb-6 sm:pb-12">
          <div className="lulu-empty-wave" aria-hidden="true"><div/><div/></div>
          <div className="mb-6 sm:mb-10 flex shrink-0 flex-col items-center text-center max-w-lg">
            <div className="relative mb-4">
              <div
                aria-hidden="true"
                className="lulu-empty-portrait-halo"
              />
              {showLivePortrait?<LuluEmblem size="lg" livePortrait customPortrait={customPortrait} className="relative lulu-live-portrait" />:appearance.welcome==='standing'&&!customPortrait?<LuluWelcomePortrait />:<LuluEmblem size="lg" customPortrait={customPortrait} className="relative lulu-welcome-face" />}
            </div>

            <h1 className="text-[28px] font-semibold tracking-tight text-[var(--text-primary)]">
              {PRODUCT_NAME}
            </h1>

          </div>

          <div className="w-full">{composer}</div>

        </div>
      ) : (
        /* Active conversation thread + bottom composer */
        <>
          {showLivePortrait&&!supportLive&&<div className="lulu-live-portrait-strip flex shrink-0 justify-center py-2" aria-label="Lulu Live portrait"><LuluEmblem size="lg" livePortrait customPortrait={customPortrait} className="lulu-live-portrait"/></div>}
          <div className={supportLive?'lulu-support-scene':'contents'} data-corner={supportLive?appearance.corner:undefined}>
            {supportLive&&<img src="/lulu-support-desk.png" alt="Lulu seated at the support desk" className="lulu-support-art" referrerPolicy="no-referrer"/>}
            <section className={supportLive?'lulu-support-hud':'contents'} aria-label={supportLive?'Live transcript':undefined} style={supportLive?{backgroundColor:'rgba('+HUD_TINTS[appearance.tint]+','+appearance.opacity/100+')',color:appearance.textColor,fontSize:appearance.fontSize}:undefined}>
              {supportLive&&<div className="lulu-hud-header"><span className="font-semibold">LIVE TRANSCRIPT</span><label className="flex items-center gap-1 text-xs">Move<select aria-label="Move transcript" value={appearance.corner} onChange={e=>changePresentation({corner:e.target.value as HudCorner})} className="max-w-32 rounded-md border border-white/25 bg-black/70 px-1 py-1 text-white"><option value="bottom-right">Bottom right</option><option value="top-right">Top right</option><option value="bottom-left">Bottom left</option><option value="top-left">Top left</option></select></label></div>}
              <div ref={scrollRef} className={supportLive?'lulu-support-transcript':'relative z-10 flex-1 overflow-y-auto px-4 sm:px-6 pt-7 pb-10'}>
                {supportLive&&showEmpty&&<p className="text-sm opacity-80">No transcript yet. Speak or type to start the conversation.</p>}
                <div className={supportLive?'space-y-4':'mx-auto max-w-3xl space-y-7'}>
              {messages.map((msg) => {
                if (msg.role === 'user') {
                  return (
                    <div key={msg.id} className="flex justify-end">
                      <div className="max-w-[82%] space-y-2">
                        {msg.attachments && msg.attachments.length > 0 && (
                          <div className="flex flex-wrap justify-end gap-2">
                            {msg.attachments.map((att) =>
                              att.mimeType.startsWith('image/') && att.dataBase64 ? (
                                <div
                                  key={att.id}
                                  className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]"
                                >
                                  <img
                                    src={`data:${att.mimeType};base64,${att.dataBase64}`}
                                    alt={att.name}
                                    className="max-h-44 max-w-[260px] object-contain"
                                  />
                                  <div className="px-2 py-1 text-[11px] text-[var(--text-muted)] truncate max-w-[260px]">
                                    {att.isScreenFrame ? 'Screen frame' : att.name}
                                  </div>
                                </div>
                              ) : (
                                <div
                                  key={att.id}
                                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)]"
                                >
                                  <FileText className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                                  <span className="truncate max-w-[200px]">{att.name}</span>
                                </div>
                              )
                            )}
                          </div>
                        )}

                        {msg.content && (
                          <div className="lulu-user-message-text rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-user-bubble)] px-4 py-2.5 text-[15px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-words">
                            {msg.content}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                }

                return (
                  <div key={msg.id} className="flex items-start gap-3.5">
                    <LuluEmblem size="md" className="mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs text-[var(--text-subtle)]">
                        <span className="font-medium text-[var(--text-secondary)]">Lulu</span>
                        {msg.model && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono text-[var(--text-muted)]">{msg.model}</span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">{formatTime(msg.createdAt)}</span>
                        {msg.status === 'aborted' && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-amber-700 dark:text-amber-400">Stopped</span>
                          </>
                        )}
                        {msg.status === 'failed' && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-red-700 dark:text-red-400">Failed</span>
                          </>
                        )}
                      </div>

                      {msg.thought && <ThoughtDisclosure text={msg.thought} />}

                      {canManageTools&&msg.tools && msg.tools.length > 0 && (
                        <ToolTimeline items={msg.tools} onApprove={onApproveTool} />
                      )}

                      {msg.content && (
                        <div className="lulu-prose break-words">
                          <ReactMarkdown
                            remarkPlugins={[remarkGfm]}
                            components={{
                              a: ({ href, children }) => {
                                const safeHref =
                                  href && (href.startsWith('http://') || href.startsWith('https://'))
                                    ? href
                                    : undefined;
                                return (
                                  <a
                                    href={safeHref}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                  >
                                    {children}
                                  </a>
                                );
                              },
                            }}
                          >
                            {msg.content}
                          </ReactMarkdown>
                        </div>
                      )}

                      {msg.content&&msg.status==='completed'&&msg.providerType!=='gemini_live'&&activeProfile?.providerType!=='gemini_live'&&activeProfile?.edgeTtsVoice&&<EdgeReadAloud key={activeProfile.id+':'+msg.id} profileId={activeProfile.id} text={msg.content}/>}

                      {msg.status === 'streaming' &&
                        !msg.content &&
                        (!msg.tools || msg.tools.length === 0) && (
                          <div className="text-xs text-[var(--text-subtle)]">
                            Awaiting upstream response...
                          </div>
                        )}

                      {msg.citations && msg.citations.length > 0 && (
                        <div className="mt-3 border-t border-[var(--border-subtle)] pt-2.5">
                          <div className="mb-1.5 text-[11px] font-medium text-[var(--text-subtle)]">
                            Sources
                          </div>
                          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                            {msg.citations.map((src, idx) => (
                              <a
                                key={`${src.url}-${idx}`}
                                href={src.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-xs text-[var(--accent-text)] hover:opacity-80 underline underline-offset-2 max-w-[280px] truncate"
                              >
                                <ExternalLink className="h-3 w-3 shrink-0" />
                                <span className="truncate">{src.title || src.url}</span>
                              </a>
                            ))}
                          </div>
                        </div>
                      )}

                      {msg.error && (
                        <div className="mt-2.5 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-800 dark:text-red-200">
                          <div className="flex items-center gap-1.5 font-medium text-red-700 dark:text-red-300">
                            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                            <span>
                              Upstream request failed
                              {msg.error.status ? ` (HTTP ${msg.error.status})` : ''}
                              {msg.error.code ? ` · ${msg.error.code}` : ''}
                              {msg.error.provider ? ` · ${msg.error.provider}` : ''}
                            </span>
                          </div>
                          <p className="mt-1 font-mono text-[11.5px] leading-relaxed text-red-800/90 dark:text-red-200/90 whitespace-pre-wrap break-words">
                            {msg.error.message}
                          </p>
                          {msg.error.rawExcerpt && (
                            <ErrorExcerptDisclosure excerpt={msg.error.rawExcerpt} />
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
                </div>
              </div>
            </section>
          </div>

          <div className="lulu-chat-composer-dock relative z-10 shrink-0 px-4 sm:px-6 pb-5 pt-2 bg-gradient-to-t from-[var(--bg-canvas)] via-[var(--bg-canvas)]/90 to-transparent">
            {composer}
          </div>
        </>
      )}
    </div>
  );
}
