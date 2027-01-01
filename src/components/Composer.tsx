import {CapabilityLabel} from './CapabilityLabel';
import {LuluEmblem} from './LuluEmblem';
import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  AudioLines,
  Check,
  ChevronDown,
  FileText,
  Globe,
  Mic,
  MicOff,
  MonitorOff,
  MonitorUp,
  Plus,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react';
import type { ChatAttachment, ModelProfile, ShieldTier } from '../shared/types';
import type { LiveConnectionState } from '../lib/liveClient';
import type {LocalVoicePhase} from '../lib/localVoice';
import {composerAction,composerPlaceholder,hasComposerPayload,liveProfileAvailable,liveProfileUnavailableReason,shieldPresentation} from '../lib/composerPresentation';

function AccentSparkDot({ className = 'h-3 w-3' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={`${className} shrink-0`}
    >
      <path
        d="M8 1.5L9.45 6.55L14.5 8L9.45 9.45L8 14.5L6.55 9.45L1.5 8L6.55 6.55L8 1.5Z"
        fill="currentColor"
        fillOpacity="0.92"
      />
      <circle cx="8" cy="8" r="1.4" fill="currentColor" />
    </svg>
  );
}

interface ComposerProps {
  profiles: ModelProfile[];
  activeProfile: ModelProfile | null;
  onSelectProfile: (profileId: string) => void;
  onOpenSettings: () => void;
  webSearch: boolean;
  onToggleWebSearch: () => void;
  shieldTier: ShieldTier;
  canManageTools?:boolean;
  onChangeShieldTier: (tier: ShieldTier) => void;
  isStreaming: boolean;
  onSend: (text: string, attachments: ChatAttachment[]) => void|Promise<boolean>;
  onStop: () => void;
  // Screen share state
  screenStream: MediaStream | null;
  screenError: string | null;
  onStartScreenShare: () => Promise<void>;
  onStopScreenShare: () => void;
  onDismissScreenError: () => void;
  // Live session controls
  liveState: LiveConnectionState;
  localVoiceReady?:boolean;
  localVoicePhase?:LocalVoicePhase;
  localVoiceError?:string;
  micMuted: boolean;
  onToggleLive: () => void;
  onToggleMicMute: () => void;
}

const SHIELD_OPTIONS: Array<{
  id: ShieldTier;
  label: string;
  summary: string;
}> = [
  {
    id: 'ask',
    label: 'Ask for approval',
    summary: 'Request explicit approval for every tool execution (all tiers).',
  },
  {
    id: 'approve_for_me',
    label: 'Approve for me',
    summary: 'Automatically allow Tier 1 read-only tools; request approval for Tier 2 and Tier 3.',
  },
  {
    id: 'full_access',
    label: 'Full access',
    summary: 'Automatically allow Tier 1 and Tier 2 within policy. Tier 3 always requires explicit owner approval.',
  },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isTextLikeFile(file: File): boolean {
  if (file.type.startsWith('text/')) return true;
  if (
    file.type === 'application/json' ||
    file.type === 'application/xml' ||
    file.type === 'application/javascript' ||
    file.type === 'application/typescript'
  ) {
    return true;
  }
  return /\.(ts|tsx|js|jsx|json|md|txt|py|rs|go|sh|yaml|yml|toml|csv|sql|html|css|env|log)$/i.test(
    file.name
  );
}

function sanitizeClientFilename(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
  return cleaned || 'attachment';
}

function readFileAsAttachment(file: File): Promise<ChatAttachment> {
  const safeName = sanitizeClientFilename(file.name);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Failed to read file "${safeName}"`));
    reader.onload = async () => {
      const result = String(reader.result ?? '');
      const commaIdx = result.indexOf(',');
      const base64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : '';
      let textContent: string | undefined;
      if (isTextLikeFile(file) && file.size <= 512 * 1024) {
        try {
          textContent = await file.text();
        } catch {
          textContent = undefined;
        }
      }
      resolve({
        id: `att-${crypto.randomUUID().slice(0, 8)}`,
        name: safeName,
        mimeType: file.type || 'application/octet-stream',
        size: file.size,
        dataBase64: base64,
        textContent,
      });
    };
    reader.readAsDataURL(file);
  });
}

export function Composer({
  profiles,
  activeProfile,
  onSelectProfile,
  onOpenSettings,
  webSearch,
  onToggleWebSearch,
  shieldTier,
  canManageTools=false,
  onChangeShieldTier,
  isStreaming,
  onSend,
  onStop,
  screenStream,
  screenError,
  onStartScreenShare,
  onStopScreenShare,
  onDismissScreenError,
  liveState,
  localVoiceReady=false,localVoicePhase='idle',localVoiceError='',
  micMuted,
  onToggleLive,
  onToggleMicMute,
}: ComposerProps) {
  const [text, setText] = useState('');
  const [submitting,setSubmitting]=useState(false);
  const submittingRef=useRef(false);
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [shieldOpen, setShieldOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const controlsRef=useRef<HTMLDivElement>(null);
  const videoPreviewRef = useRef<HTMLVideoElement>(null);
  const shieldMenuRef = useRef<HTMLDivElement>(null);
  const profileMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (videoPreviewRef.current) {
      videoPreviewRef.current.srcObject = screenStream;
    }
  }, [screenStream]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (shieldMenuRef.current && !shieldMenuRef.current.contains(target)) {
        setShieldOpen(false);
      }
      if (profileMenuRef.current && !profileMenuRef.current.contains(target)) {
        setProfileOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const resize=()=>{el.style.height='auto';el.style.height=`${Math.max(32,Math.min(el.scrollHeight,180))}px`;};
    resize();
    const container=el.parentElement;let width=container?.clientWidth;
    const observer=typeof ResizeObserver!=='undefined'?new ResizeObserver(()=>{const next=container?.clientWidth;if(width!==next){width=next;resize();}}):undefined;
    if(container)observer?.observe(container);
    return()=>observer?.disconnect();
  },[text,activeProfile?.name,liveState]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    setFileError(null);
    try {
      const loaded = await Promise.all(files.map(readFileAsAttachment));
      setAttachments((prev) => [...prev, ...loaded]);
    } catch (err) {
      setFileError(err instanceof Error ? err.message : String(err));
    }
  };

  const removeAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  };

  const handleSubmit = () => {
    if (isStreaming||submittingRef.current) return;
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0 && !screenStream) return;
    const draft=text, sent=new Set(attachments.map(a=>a.id));
    const clear=()=>{setText(current=>current===draft?'':current);setAttachments(current=>current.filter(a=>!sent.has(a.id)));};
    const result=onSend(trimmed,attachments);
    if(result===undefined){clear();return;}
    submittingRef.current=true;setSubmitting(true);
    void result.then(ok=>{if(ok)clear();}).catch(e=>setFileError(e instanceof Error?e.message:String(e))).finally(()=>{submittingRef.current=false;setSubmitting(false);});
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const payload=hasComposerPayload(text,attachments.length,Boolean(screenStream));
  const canSend=!isStreaming&&!submitting&&payload;
  const canLive=liveProfileAvailable(activeProfile,localVoiceReady);
  const liveUnavailableReason=liveProfileUnavailableReason(activeProfile,localVoiceReady);
  const action=composerAction({streaming:isStreaming,submitting,hasPayload:payload,liveState,canLive});
  const liveActive=liveState==='connected'||liveState==='connecting';
  const liveLabel=liveState==='connecting'?'Cancel Live connection':'End Live';
  const localMicLabel=localVoicePhase==='recording'?'Finish recording and send':localVoicePhase==='ready'?'Start speaking':'Voice turn in progress';
  const voicePhaseLabel:Record<LocalVoicePhase,string>={idle:'',starting:'Opening microphone',recording:'Listening · tap microphone to send',transcribing:'Transcribing locally',responding:'Waiting for selected model',speaking:'Speaking reply',ready:'Ready · tap microphone to speak'};
  const localVoiceActive=localVoicePhase!=='idle';
  const shield=shieldPresentation[shieldTier];

  const ShieldIcon =
    shieldTier === 'ask'
      ? Shield
      : shieldTier === 'approve_for_me'
        ? ShieldCheck
        : ShieldAlert;

  return (
    <div className="lulu-composer w-full max-w-[620px] mx-auto min-w-0">
      {localVoiceActive&&<div role="status" className="mb-2 px-2 text-center text-xs text-[var(--text-muted)]">{activeProfile?.name} · {voicePhaseLabel[localVoicePhase]} · Whisper local / Edge online</div>}
      {localVoiceError&&<div role="alert" className="mb-2 rounded-lg border border-red-500/35 px-2 py-1 text-xs text-red-600 dark:text-red-300">{localVoiceError}</div>}
      {/* Full access explicit warning state */}
      {canManageTools&&shieldTier === 'full_access' && (
        <div className="mb-2 flex items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-900 dark:text-amber-200">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
            <span className="truncate">
              Shield set to{' '}
              <strong className="font-semibold text-amber-950 dark:text-amber-100">
                Full access
              </strong>{' '}
              — Tier 1 and 2 may run automatically; Tier 3 still requires explicit approval.
            </span>
          </div>
          <button
            type="button"
            onClick={() => onChangeShieldTier('approve_for_me')}
            className="text-amber-800 dark:text-amber-300 hover:underline underline-offset-2 whitespace-nowrap shrink-0 font-medium"
          >
            Reset to default
          </button>
        </div>
      )}

      {/* Screen share error */}
      {screenError && (
        <div className="mb-2 flex items-center justify-between gap-3 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2 text-xs text-red-800 dark:text-red-200">
          <div className="flex items-center gap-2 min-w-0">
            <MonitorOff className="h-3.5 w-3.5 text-red-600 dark:text-red-400 shrink-0" />
            <span className="truncate">Screen share failed: {screenError}</span>
          </div>
          <button
            type="button"
            onClick={onDismissScreenError}
            aria-label="Dismiss screen share error"
            className="text-red-700 dark:text-red-300 hover:opacity-80 shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* File read error */}
      {fileError && (
        <div className="mb-2 flex items-center justify-between gap-3 rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2 text-xs text-red-800 dark:text-red-200">
          <span className="truncate">{fileError}</span>
          <button
            type="button"
            onClick={() => setFileError(null)}
            aria-label="Dismiss file error"
            className="text-red-700 dark:text-red-300 hover:opacity-80 shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Active Screen Share live preview bar */}
      {screenStream && (
        <div className="mb-2 flex items-center justify-between gap-3 rounded-xl border border-[var(--accent-border)] bg-[var(--bg-surface)] px-3 py-2">
          <div className="flex items-center gap-3 min-w-0">
            <div className="h-11 w-20 shrink-0 overflow-hidden rounded-lg border border-[var(--border-default)] bg-black">
              <video
                ref={videoPreviewRef}
                autoPlay
                muted
                playsInline
                className="h-full w-full object-cover"
              />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)] shrink-0" />
                <span>Screen capture active</span>
              </div>
              <p className="text-[11px] text-[var(--text-muted)] truncate">
                {liveState === 'connected'
                  ? 'Streaming screen frames to Live at 1 FPS'
                  : 'Current frame will be attached on send'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onStopScreenShare}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-chip)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-red-500/15 hover:border-red-500/35 hover:text-red-700 dark:hover:text-red-200 transition-colors whitespace-nowrap shrink-0"
          >
            <MonitorOff className="h-3.5 w-3.5" />
            Stop sharing
          </button>
        </div>
      )}

      {/* Main frosted composer dock */}
      <div className="rounded-[24px] border border-[var(--border-default)] bg-[var(--bg-composer)] backdrop-blur-2xl shadow-[var(--shadow-composer)] focus-within:border-[var(--accent-border)] focus-within:ring-1 focus-within:ring-[var(--accent-ring)] transition-all">
        {/* Attached files strip */}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 px-4 pt-3">
            {attachments.map((att) => (
              <div
                key={att.id}
                className="flex items-center gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-input)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] max-w-[240px]"
              >
                {att.mimeType.startsWith('image/') && att.dataBase64 ? (
                  <img
                    src={`data:${att.mimeType};base64,${att.dataBase64}`}
                    alt={att.name}
                    className="h-6 w-6 rounded object-cover shrink-0"
                  />
                ) : (
                  <FileText className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-[var(--text-primary)]">{att.name}</div>
                  <div className="text-[10px] text-[var(--text-subtle)] font-mono tabular-nums">
                    {formatBytes(att.size)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => removeAttachment(att.id)}
                  aria-label={`Remove ${att.name}`}
                  className="text-[var(--text-subtle)] hover:text-[var(--text-primary)] shrink-0"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Compact row: tools, growing text field, model, contextual action. */}
        <div ref={controlsRef} data-live-active={liveActive} className="lulu-composer-controls relative flex items-end gap-1.5 px-2.5 py-2">
          {/* Left cluster: +, Web, Screen Share, Shield, Go Live audio chip */}
          <div className="lulu-composer-tools flex items-center gap-0.5 shrink-0">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              onChange={(e) => void handleFileChange(e)}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              title="Attach files"
              aria-label="Attach files"
              className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] transition-colors shrink-0"
            >
              <Plus className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={onToggleWebSearch}
              title={webSearch ? 'Web search enabled' : 'Enable web search'}
              aria-label="Toggle web search"
              aria-pressed={webSearch}
              className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors shrink-0 ${
                webSearch
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] ring-1 ring-[var(--accent-border)] hover:bg-[var(--accent-soft-hover)]'
                  : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Globe className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={() => {
                if (screenStream) {
                  onStopScreenShare();
                } else {
                  void onStartScreenShare();
                }
              }}
              title={screenStream ? 'Stop screen share' : 'Share screen'}
              aria-label={screenStream ? 'Stop screen share' : 'Share screen'}
              aria-pressed={Boolean(screenStream)}
              className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors shrink-0 ${
                screenStream
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] ring-1 ring-[var(--accent-border)] hover:bg-[var(--accent-soft-hover)]'
                  : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              {screenStream ? <MonitorOff className="h-4 w-4" /> : <MonitorUp className="h-4 w-4" />}
            </button>

            {/* 3-tier Shield selector */}
            {canManageTools&&<div className="lulu-composer-shield relative" ref={shieldMenuRef}>
              <button
                type="button"
                onClick={() => setShieldOpen((o) => !o)}
                title={`Shield: ${shield.label}`}
                aria-label={`Shield security policy: ${shield.label}`}
                aria-haspopup="menu"
                aria-expanded={shieldOpen}
                className={`flex h-8 w-8 items-center justify-center rounded-full border shrink-0 transition-colors hover:opacity-80 ${shield.className}`}
              >
                <ShieldIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
              </button>

              {shieldOpen && (
                <div role="menu" aria-label="Shield execution policy" onKeyDown={e=>{if(e.key==='Escape')setShieldOpen(false);}} className="lulu-composer-menu absolute bottom-10 left-0 z-30 w-80 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-elevated)] backdrop-blur-2xl p-1.5 shadow-[var(--shadow-popover)]">
                  <div className="px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-subtle)]">
                    Shield execution policy <CapabilityLabel level="admin"/>
                  </div>
                  {SHIELD_OPTIONS.map((opt) => {
                    const selected = shieldTier === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button" role="menuitemradio" aria-checked={selected}
                        onClick={() => {
                          onChangeShieldTier(opt.id);
                          setShieldOpen(false);
                        }}
                        className={`flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
                          selected
                            ? 'bg-[var(--bg-surface-active)]'
                            : 'hover:bg-[var(--bg-surface-hover)]'
                        }`}
                      >
                        <div className="mt-0.5 shrink-0">
                          {selected ? (
                            <Check className="h-3.5 w-3.5 text-[var(--accent-text)]" />
                          ) : (
                            <span className="block h-3.5 w-3.5" />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
                            <span>{opt.label}</span>
                            {opt.id === 'full_access' && (
                              <span className="text-[11px] text-amber-700 dark:text-amber-400">
                                · Tier 3 still requires approval
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">
                            {opt.summary}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>}

            {liveActive&&action!=='end-live'&&<button type="button" onClick={onToggleLive}
              title={liveLabel} aria-label={liveLabel}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300">
              <AudioLines className="h-4 w-4" aria-hidden="true"/>
            </button>}

            {liveState === 'connected' && (
              <button
                type="button"
                onClick={onToggleMicMute}
                disabled={localVoiceActive&&(localVoicePhase!=='recording'&&(localVoicePhase!=='ready'||isStreaming))}
                title={localVoiceActive?localMicLabel:micMuted ? 'Unmute microphone' : 'Mute microphone'}
                aria-label={localVoiceActive?localMicLabel:micMuted ? 'Unmute microphone' : 'Mute microphone'}
                className={`flex h-8 w-8 items-center justify-center rounded-full border transition-colors shrink-0 ${
                  micMuted
                    ? 'border-red-500/35 bg-red-500/15 text-red-700 dark:text-red-300 hover:bg-red-500/25'
                    : 'border-[var(--border-default)] bg-[var(--bg-chip)] text-[var(--text-primary)] hover:bg-[var(--bg-chip-hover)]'
                }`}
              >
                {micMuted ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
              </button>
            )}

          </div>
          <div className="lulu-composer-text flex min-w-0 flex-1 items-center self-end">
            <textarea
              ref={textareaRef}
              rows={1}
              value={text}
              onChange={e=>setText(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={composerPlaceholder(activeProfile?.name)}
              aria-label={composerPlaceholder(activeProfile?.name)}
              className="lulu-composer-input min-h-8 min-w-0 w-full resize-none bg-transparent py-1.5 text-[15px] leading-5 text-[var(--text-primary)] placeholder:text-[var(--text-subtle)] focus:outline-none"
            />
          </div>

          {/* Right cluster: Model/Profile selector pill (minimal accent spark/dot, no portrait) + Send/Stop */}
          <div className="lulu-composer-send flex items-center gap-1 min-w-0 shrink-0">
            <div className="lulu-composer-profile relative min-w-0" ref={profileMenuRef}>
              <button
                type="button"
                onClick={() => setProfileOpen((o) => !o)}
                aria-label="Select model profile"
                aria-describedby="lulu-current-profile-name"
                title={activeProfile?.name||'Select profile'}
                aria-expanded={profileOpen}
                className="lulu-composer-profile-button flex h-8 min-w-0 max-w-[142px] items-center gap-1.5 rounded-full border border-[var(--border-default)] bg-[var(--bg-chip)] px-2.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-chip-hover)] transition-colors"
              >
                {activeProfile?.providerType==='gemini_live'?<LuluEmblem size="xs"/>:<AccentSparkDot className="h-3 w-3 text-[var(--accent-text)]" />}
                <span id="lulu-current-profile-name" className="min-w-0 truncate">{activeProfile?.name || 'Select profile'}</span>
                <ChevronDown className="h-3.5 w-3.5 text-[var(--text-subtle)] shrink-0" />
              </button>

              {profileOpen && (
                <div className="lulu-composer-menu absolute bottom-10 right-0 z-30 w-72 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-elevated)] backdrop-blur-2xl p-1.5 shadow-[var(--shadow-popover)]">
                  <div className="px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-subtle)]">
                    Model profiles
                  </div>
                  <div className="max-h-64 overflow-y-auto space-y-0.5">
                    {profiles.map((p) => {
                      const selected = activeProfile?.id === p.id;
                      return (
                        <button
                          key={p.id}
                          title={p.name}
                          type="button"
                          onClick={() => {
                            onSelectProfile(p.id);
                            setProfileOpen(false);
                          }}
                          className={`flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left transition-colors ${
                            selected
                              ? 'bg-[var(--bg-surface-active)]'
                              : 'hover:bg-[var(--bg-surface-hover)]'
                          }`}
                        >
                          <div className="mt-0.5 shrink-0">
                            {selected ? (
                              <AccentSparkDot className="h-3.5 w-3.5 text-[var(--accent-text)]" />
                            ) : (
                              <span className="block h-3.5 w-3.5" />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-medium text-[var(--text-primary)]">
                              {p.name}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                  <div className="mt-1 border-t border-[var(--border-subtle)] pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setProfileOpen(false);
                        onOpenSettings();
                      }}
                      className="w-full rounded-xl px-2.5 py-1.5 text-left text-xs font-medium text-[var(--accent-text)] hover:bg-[var(--bg-surface-hover)] transition-colors"
                    >
                      {canManageTools?'Configure profiles in Settings':'Choose a profile in Settings'}
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Exactly one contextual right-edge action; active Live has a separate end control only when sending. */}
            {action==='stop'?(
              <button type="button" onClick={onStop} title="Stop streaming" aria-label="Stop streaming"
                className="lulu-composer-action flex h-8 w-8 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] transition-colors shrink-0 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]">
                <Square className="h-3.5 w-3.5 fill-current"/>
              </button>
            ):action==='send'?(
              <button type="button" disabled={!canSend} onClick={handleSubmit} title="Send message" aria-label="Send message"
                className="lulu-composer-action flex h-8 w-8 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:bg-[var(--bg-chip)] disabled:text-[var(--text-subtle)] transition-colors shrink-0 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]">
                <ArrowUp className="h-4 w-4"/>
              </button>
            ):action==='end-live'?(
              <button type="button" onClick={onToggleLive} title={liveLabel} aria-label={liveLabel}
                className="lulu-composer-action lulu-composer-live flex h-8 w-8 items-center justify-center rounded-full border border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300 shrink-0 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]">
                <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true"/>
              </button>
            ):(
              <button type="button" onClick={onToggleLive} disabled={action==='unavailable'}
                title={action==='unavailable'?(liveUnavailableReason??'Live unavailable for this profile'):activeProfile?.providerType==='gemini_live'?'Go Live with selected model':'Start selected-model voice: Whisper local microphone, Edge online replies'}
                aria-label={action==='unavailable'?'Live unavailable for this profile':'Go Live'}
                className="lulu-composer-action lulu-composer-live flex h-8 w-8 items-center justify-center rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] disabled:border-[var(--border-subtle)] disabled:bg-[var(--bg-chip)] disabled:text-[var(--text-subtle)] shrink-0 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]">
                <AudioLines className="h-4 w-4" aria-hidden="true"/>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
