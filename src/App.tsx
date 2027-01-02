import {ConversationWriter,type HistoryScope,type HistoryWriteState} from './lib/conversationWriter';
import {PRODUCT_NAME,hasAdminRole,permittedSettingsTab} from './lib/rolePresentation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import type {
  AuthStatus,
  ChatAttachment,
  ChatMessage,
  Conversation,
  IdleTimeoutMinutes,
  ModelProfile,
  ShieldTier,
  ToolOutputChunkEvent,
  ToolTimelineItem,
} from './shared/types';
import {
  deleteConversation as apiDeleteConversation,
  fetchAuthStatus,
  fetchConversations,
  fetchProfiles,
  fetchEdgeVoices,fetchWhisperStatus,
  fetchToolsSnapshot,
  logoutAuth,
  pingAuth,
  saveConversation,
  setUnauthorizedHandler,
  streamChat,
  submitToolApproval,
  updateAuthSettings,
  wipeAndSignOut,
} from './lib/api';
import { LuluLiveClient, type LiveConnectionState } from './lib/liveClient';
import {liveProfileUnavailableReason} from './lib/composerPresentation';
import {LocalVoiceSession,type LocalVoicePhase} from './lib/localVoice';
import { useAppearance } from './lib/theme';
import { AuthGate } from './components/AuthGate';
import { ChatView } from './components/ChatView';
import { Composer } from './components/Composer';
import { LuluEmblem } from './components/LuluEmblem';
import {readWorkspaceLocation,saveWorkspaceLocation,resolveWorkspaceLocation,clearWorkspaceLocation} from './lib/workspaceLocation';
import { SettingsView, type SettingsTab } from './components/SettingsView';
import {SettingsNavigation,settingsNavigationDesktopQuery} from './components/SettingsNavigation';
import { Sidebar, type NavSection } from './components/Sidebar';

const MAX_CLIENT_STREAM_TAIL = 64 * 1024;

function appendTail(existing: string | undefined, chunk: string): string {
  const combined = (existing ?? '') + chunk;
  if (combined.length <= MAX_CLIENT_STREAM_TAIL) return combined;
  return combined.slice(combined.length - MAX_CLIENT_STREAM_TAIL);
}

function mergeToolItem(
  list: ToolTimelineItem[] | undefined,
  nextItem: ToolTimelineItem
): ToolTimelineItem[] {
  const prev = list ? [...list] : [];
  const idx = prev.findIndex((t) => t.callId === nextItem.callId);
  if (idx >= 0) {
    const existing = prev[idx];
    prev[idx] = {
      ...existing,
      ...nextItem,
      stdout: nextItem.stdout !== undefined ? nextItem.stdout : existing.stdout,
      stderr: nextItem.stderr !== undefined ? nextItem.stderr : existing.stderr,
      diff: nextItem.diff !== undefined ? nextItem.diff : existing.diff,
      truncated: nextItem.truncated ?? existing.truncated,
    };
    return prev;
  }
  prev.push(nextItem);
  return prev;
}

function appendToolOutputChunk(
  list: ToolTimelineItem[] | undefined,
  ev: ToolOutputChunkEvent
): ToolTimelineItem[] {
  if (!list || list.length === 0 || !ev.callId) return list ?? [];
  return list.map((item) => {
    if (item.callId !== ev.callId) return item;
    if (ev.stream === 'stderr') {
      return {
        ...item,
        stderr: appendTail(item.stderr, ev.chunk),
        truncated: item.truncated || Boolean(ev.truncated),
      };
    }
    if (ev.stream === 'diff') {
      return {
        ...item,
        diff: ev.chunk,
        truncated: item.truncated || Boolean(ev.truncated),
      };
    }
    return {
      ...item,
      stdout: appendTail(item.stdout, ev.chunk),
      truncated: item.truncated || Boolean(ev.truncated),
    };
  });
}

export default function App() {
  const {
    surfaceMode,
    accentSwatch,
    resolvedSurface,
    setSurfaceMode,
    setAccentSwatch,
  } = useAppearance();

  // Authentication gate state — workspace DOM never renders until authenticated === true
  const [authLoading, setAuthLoading] = useState(true);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const canManageTools=hasAdminRole(authStatus);
  useEffect(()=>{document.title=PRODUCT_NAME},[]);
  const [authBootError, setAuthBootError] = useState<string | null>(null);

  const [sidebarCollapsed, setSidebarCollapsed] = useState(()=>typeof window!=='undefined'&&window.matchMedia('(max-width: 767px)').matches);
  const [activeNav, setActiveNav] = useState<NavSection>('chat');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('profiles');
  const [settingsNavOpen,setSettingsNavOpen]=useState(false);
  const [workspaceReadyAccount,setWorkspaceReadyAccount]=useState<string|null>(null);
  const activeAccountRef=useRef<string|undefined>(undefined);
  if(authStatus?.authenticated)activeAccountRef.current=authStatus.username;

  const [profiles, setProfiles] = useState<ModelProfile[]>([]);
  const [activeProfileId, setActiveProfileId] = useState<string>('');
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [historyWriteState,setHistoryWriteState]=useState<HistoryWriteState>({pending:0,unsaved:0,error:null});
  const [historyActionError,setHistoryActionError]=useState<string|null>(null);
  const writerRef=useRef<ConversationWriter|null>(null);
  if(!writerRef.current)writerRef.current=new ConversationWriter(saveConversation,apiDeleteConversation,setHistoryWriteState);
  const writer=writerRef.current;
  const activeOwnerRef=useRef<string|undefined>(undefined);
  activeOwnerRef.current=authStatus?.authenticated?authStatus.userId:undefined;

  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [connectedToolCount, setConnectedToolCount] = useState<number | null>(null);
  const [builtinToolCount, setBuiltinToolCount] = useState<number | null>(null);
  const [pendingApprovalCount,setPendingApprovalCount]=useState<number|null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  // Composer / runtime toggles
  const [webSearch, setWebSearch] = useState(false);
  const [shieldTier, setShieldTier] = useState<ShieldTier>('approve_for_me');
  const [isStreaming, setIsStreaming] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  // Screen share state
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null);
  const [screenError, setScreenError] = useState<string | null>(null);
  const screenVideoElRef = useRef<HTMLVideoElement | null>(null);
  const screenCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // Live session state
  const [liveState, setLiveState] = useState<LiveConnectionState>('idle');
  const [liveMeta, setLiveMeta] = useState<{
    model?: string;
    voiceName?: string;
    endpoint?: string;
  } | null>(null);
  const [liveError, setLiveError] = useState<{
    status?: number;
    code?: string;
    message: string;
  } | null>(null);
  const [micMuted, setMicMuted] = useState(false);
  const [localVoicePhase,setLocalVoicePhase]=useState<LocalVoicePhase>('idle');
  const [localVoiceError,setLocalVoiceError]=useState('');
  const [localVoiceReady,setLocalVoiceReady]=useState(false);
  const localVoiceTarget=useRef<{session:LocalVoiceSession;profileId:string;conversationId:string;account:string}|null>(null);
  const handleSendRef=useRef<(text:string,attachments:ChatAttachment[],voiceSession?:LocalVoiceSession)=>Promise<boolean>>(()=>Promise.resolve(false));
  const stopLocalVoice=useCallback(()=>{
    const previous=localVoiceTarget.current;localVoiceTarget.current=null;
    previous?.session.close();setLocalVoicePhase('idle');setLocalVoiceError('');
  },[]);

  const liveClientRef = useRef<LuluLiveClient | null>(null);
  const liveAssistantMsgIdRef = useRef<string | null>(null);
  const liveUserMsgIdRef = useRef<string | null>(null);
  const activeConversationIdRef = useRef<string | null>(null);
  const activeProfileIdRef = useRef<string>('');
  const conversationsRef = useRef<Conversation[]>([]);
  const lastActivityRef = useRef<number>(Date.now());
  const lastPingRef = useRef<number>(Date.now());

  activeConversationIdRef.current = activeConversationId;
  activeProfileIdRef.current = activeProfileId;
  const replaceConversations=useCallback((next:Conversation[])=>{
    conversationsRef.current=next;setConversations(next);
  },[]);
  const scopeCurrent=useCallback((scope:HistoryScope|null)=>writer.isCurrent(scope)&&activeOwnerRef.current===scope?.owner,[writer]);

  const activeProfile =
    profiles.find((p) => p.id === activeProfileId) ?? profiles[0] ?? null;
  useEffect(()=>{
    const target=localVoiceTarget.current;
    if(target&&(target.profileId!==activeProfile?.id||target.conversationId!==activeConversationId||target.account!==authStatus?.username||activeNav!=='chat'||!activeProfile.whisperSttEnabled||!activeProfile.edgeTtsVoice))stopLocalVoice();
  },[activeProfile?.id,activeProfile?.edgeTtsVoice,activeProfile?.whisperSttEnabled,activeConversationId,authStatus?.username,activeNav,stopLocalVoice]);
  useEffect(()=>{
    let disposed=false;setLocalVoiceReady(false);
    if(!authStatus?.authenticated||!activeProfile||activeProfile.providerType==='gemini_live'||!activeProfile.whisperSttEnabled||!activeProfile.edgeTtsVoice)return;
    const voice=activeProfile.edgeTtsVoice;
    const refresh=()=>void Promise.all([fetchWhisperStatus(),fetchEdgeVoices()]).then(([stt,voices])=>{if(!disposed)setLocalVoiceReady(stt&&voices.some(v=>v.name===voice));}).catch(()=>{if(!disposed)setLocalVoiceReady(false);});
    refresh();const interval=window.setInterval(refresh,30000);
    return()=>{disposed=true;window.clearInterval(interval);};
  },[authStatus?.authenticated,activeProfile?.id,activeProfile?.providerType,activeProfile?.whisperSttEnabled,activeProfile?.edgeTtsVoice,activeNav]);

  const activeConversation =
    conversations.find((c) => c.id === activeConversationId) ?? null;
  useEffect(()=>{
    const guard=(event:BeforeUnloadEvent)=>{if(localVoicePhase==='idle'&&!isStreaming&&liveState!=='connected'&&liveState!=='connecting'&&!writer.state().pending&&!writer.state().unsaved)return;event.preventDefault();event.returnValue='';};
    window.addEventListener('beforeunload',guard);return()=>window.removeEventListener('beforeunload',guard);
  },[localVoicePhase,isStreaming,liveState,writer]);

  const loadAuthBoot = useCallback(async () => {
    setAuthLoading(true);
    setAuthBootError(null);
    try {
      const status = await fetchAuthStatus();
      setAuthStatus(status);
    } catch (err) {
      setAuthBootError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthLoading(false);
    }
  }, []);

  // Boot check: ONLY inspect GET /api/auth/status before rendering or loading any workspace data
  useEffect(() => {
    void loadAuthBoot();
  }, [loadAuthBoot]);

  // Clear all in-memory workspace state immediately when locked or signed out
  const purgeWorkspaceMemory = useCallback(() => {
    stopLocalVoice();
    clearWorkspaceLocation(activeAccountRef.current);
    activeAccountRef.current=undefined;activeOwnerRef.current=undefined;writer.reset(null);setHistoryActionError(null);
    setWorkspaceReadyAccount(null);
    setSettingsTab('profiles');
    setSettingsNavOpen(false);
    abortRef.current?.abort();
    abortRef.current = null;
    setIsStreaming(false);

    liveClientRef.current?.disconnect(false);
    liveClientRef.current = null;
    liveAssistantMsgIdRef.current = null;
    liveUserMsgIdRef.current = null;
    setLiveState('idle');
    setLiveMeta(null);
    setLiveError(null);
    setMicMuted(false);

    setScreenStream((prev) => {
      if (prev) {
        for (const t of prev.getTracks()) t.stop();
      }
      return null;
    });
    if (screenVideoElRef.current) {
      screenVideoElRef.current.srcObject = null;
      screenVideoElRef.current = null;
    }

    setProfiles([]);
    setActiveProfileId('');
    replaceConversations([]);
    setActiveConversationId(null);
    setConnectedToolCount(null);
    setBuiltinToolCount(null);
    setPendingApprovalCount(null);
    setBootError(null);
    setActiveNav('chat');
  }, [stopLocalVoice,replaceConversations,writer]);

  // Global 401/403 interceptor: unmount workspace immediately on expired or revoked session
  useEffect(() => {
    setUnauthorizedHandler((reason) => {
      purgeWorkspaceMemory();
      setAuthStatus((prev) => ({
        initialized: reason === 'not_initialized' ? false : (prev?.initialized ?? true),
        authenticated: false,
        idleTimeoutMinutes: prev?.idleTimeoutMinutes ?? 30,
        idleLocked: reason === 'idle',
      }));
    });
    return () => setUnauthorizedHandler(null);
  }, [purgeWorkspaceMemory]);

  useEffect(() => {
    setConnectedToolCount(null);setBuiltinToolCount(null);setPendingApprovalCount(null);
    if(!canManageTools||!authStatus?.authenticated||!authStatus.username||activeNav!=='chat')return;
    let cancelled=false;let running=false;
    const refresh=async()=>{if(running)return;running=true;try{
      const snap=await fetchToolsSnapshot(false);
      if(!cancelled){setConnectedToolCount(snap.tools.length);setBuiltinToolCount(snap.builtinTools?.length??null);setPendingApprovalCount(snap.pendingApprovals?.length??null);}
    }catch{if(!cancelled){setConnectedToolCount(null);setBuiltinToolCount(null);setPendingApprovalCount(null);}}finally{running=false;}};
    void refresh();const timer=window.setInterval(()=>void refresh(),5000);
    return()=>{cancelled=true;window.clearInterval(timer);};
  },[authStatus?.authenticated,authStatus?.username,activeNav,canManageTools]);

  // Load workspace data strictly AFTER authentication succeeds
  useEffect(() => {
    if (!authStatus?.authenticated||!authStatus.username||!authStatus.userId) return;
    const account=authStatus.username,owner=authStatus.userId;
    let cancelled = false;
    lastActivityRef.current = Date.now();
    lastPingRef.current = Date.now();

    void (async () => {
      try {
        const [loadedProfiles, loadedConvs, toolsSnap] = await Promise.all([
          fetchProfiles(),
          fetchConversations(owner),
          canManageTools?fetchToolsSnapshot(false).catch(() => null):Promise.resolve(null),
        ]);
        if (cancelled||activeOwnerRef.current!==owner) return;
        setProfiles(loadedProfiles);
        const restored=resolveWorkspaceLocation(readWorkspaceLocation(account),loadedConvs,loadedProfiles);
        setActiveProfileId(restored.profileId??'');
        writer.reset(owner,loadedConvs);replaceConversations(loadedConvs);
        setActiveConversationId(restored.conversationId);
        setSettingsTab(permittedSettingsTab(restored.settingsTab,authStatus.role));
        setActiveNav(restored.nav);
        setWorkspaceReadyAccount(account);
        setConnectedToolCount(toolsSnap?.tools.length??null);
        setBuiltinToolCount(toolsSnap?.builtinTools?.length??null);
        setPendingApprovalCount(toolsSnap?.pendingApprovals?.length??null);
      } catch (err) {
        if (!cancelled) {
          setBootError(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [authStatus?.authenticated,authStatus?.userId,authStatus?.username,replaceConversations,writer]);

  useEffect(()=>{
    const account=authStatus?.authenticated?authStatus.username:undefined;
    if(!account||workspaceReadyAccount!==account)return;
    saveWorkspaceLocation(account,{nav:activeNav,settingsTab,conversationId:activeConversationId,profileId:activeProfileId||null});
  },[authStatus?.authenticated,authStatus?.username,workspaceReadyAccount,activeNav,settingsTab,activeConversationId,activeProfileId]);

  // Idle auto-logout monitor (client + server sliding window)
  useEffect(() => {
    if (!authStatus?.authenticated) return;
    const timeoutMinutes = authStatus.idleTimeoutMinutes;
    if (!timeoutMinutes || timeoutMinutes <= 0) return;

    const limitMs = timeoutMinutes * 60 * 1000;
    lastActivityRef.current = Date.now();

    const recordActivity = () => {
      const now = Date.now();
      lastActivityRef.current = now;
      if (now - lastPingRef.current >= 60_000) {
        lastPingRef.current = now;
        void pingAuth().catch(() => {
          // 401 handled by global unauthorized handler
        });
      }
    };

    const events: Array<keyof WindowEventMap> = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
    for (const evt of events) {
      window.addEventListener(evt, recordActivity, { passive: true });
    }

    const interval = window.setInterval(() => {
      if (Date.now() - lastActivityRef.current >= limitMs) {
        void logoutAuth().catch(() => {});
        purgeWorkspaceMemory();
        setAuthStatus((prev) => ({
          initialized: true,
          authenticated: false,
          idleTimeoutMinutes: prev?.idleTimeoutMinutes ?? timeoutMinutes,
          idleLocked: true,
        }));
      }
    }, 5000);

    return () => {
      for (const evt of events) {
        window.removeEventListener(evt, recordActivity);
      }
      window.clearInterval(interval);
    };
  }, [authStatus?.authenticated, authStatus?.idleTimeoutMinutes, purgeWorkspaceMemory]);

  const persistConv=useCallback(async (conv:Conversation,scope=writer.current()):Promise<boolean>=>{
    if(!scope||!scopeCurrent(scope))return false;
    try{await writer.save(scope,conv);return scopeCurrent(scope);}catch{return false;/* writer exposes the real error and retains the latest unsaved snapshot */}
  },[writer,scopeCurrent]);
  const retryHistory=useCallback(async()=>{
    const scope=writer.current();if(!scope||!scopeCurrent(scope))return;
    setHistoryActionError(null);
    try{await writer.retry(scope);}catch(e){if(scopeCurrent(scope))setHistoryActionError(e instanceof Error?e.message:String(e));}
  },[writer,scopeCurrent]);

  const ensureConversation = useCallback((initialTitle: string): Conversation => {
    const existingId = activeConversationIdRef.current;
    if (existingId) {
      const found = conversationsRef.current.find((c) => c.id === existingId);
      if (found) return found;
    }
    const now = new Date().toISOString();
    const created: Conversation = {
      id: `conv-${crypto.randomUUID().slice(0, 10)}`,
      title: initialTitle.slice(0, 60) || 'New Chat',
      profileId: activeProfileIdRef.current,
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    replaceConversations([created,...conversationsRef.current]);
    setActiveConversationId(created.id);
    activeConversationIdRef.current = created.id;
    return created;
  }, [replaceConversations]);

  const mutateConversation = useCallback(
    (convId:string,updater:(conv:Conversation)=>Conversation,persist=false,scope=writer.current()):Conversation|null=>{
      if(!scopeCurrent(scope))return null;
      const index=conversationsRef.current.findIndex(c=>c.id===convId);
      if(index<0)return null;
      const updated=updater(conversationsRef.current[index]);
      const next=conversationsRef.current.slice();next[index]=updated;
      replaceConversations(next);
      if(persist)void persistConv(updated,scope);
      return updated;
    },[persistConv,replaceConversations,scopeCurrent,writer]
  );

  // Capture a real JPEG frame from the active MediaStream
  const captureScreenFrameBase64 = useCallback((): string | null => {
    const video = screenVideoElRef.current;
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      return null;
    }
    const maxW = 1280;
    const scale = Math.min(1, maxW / video.videoWidth);
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));

    let canvas = screenCanvasRef.current;
    if (!canvas) {
      canvas = document.createElement('canvas');
      screenCanvasRef.current = canvas;
    }
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
    const idx = dataUrl.indexOf(',');
    return idx >= 0 ? dataUrl.slice(idx + 1) : null;
  }, []);

  const stopScreenShare = useCallback(() => {
    setScreenStream((prev) => {
      if (prev) {
        for (const track of prev.getTracks()) {
          track.stop();
        }
      }
      return null;
    });
    if (screenVideoElRef.current) {
      screenVideoElRef.current.srcObject = null;
      screenVideoElRef.current = null;
    }
  }, []);

  const startScreenShare = useCallback(async () => {
    setScreenError(null);
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      setScreenError(
        'navigator.mediaDevices.getDisplayMedia is not supported or unavailable in this browser context.'
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { max: 5 } },
        audio: false,
      });

      const hiddenVideo = document.createElement('video');
      hiddenVideo.muted = true;
      hiddenVideo.playsInline = true;
      hiddenVideo.srcObject = stream;
      await hiddenVideo.play().catch(() => {});
      screenVideoElRef.current = hiddenVideo;

      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.addEventListener('ended', () => {
          stopScreenShare();
        });
      }

      setScreenStream(stream);
    } catch (err) {
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      setScreenError(msg);
    }
  }, [stopScreenShare]);

  // Stream real 1 FPS JPEG screen frames when BOTH screenShare and Live WS are active
  useEffect(() => {
    if (!screenStream || liveState !== 'connected') return;
    const timer = window.setInterval(() => {
      const frame = captureScreenFrameBase64();
      if (frame && liveClientRef.current) {
        liveClientRef.current.sendVideoFrame(frame);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [screenStream, liveState, captureScreenFrameBase64]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      liveClientRef.current?.disconnect(false);
      localVoiceTarget.current?.session.close();
      if (screenStream) {
        for (const t of screenStream.getTracks()) t.stop();
      }
    };
  }, []);

  const disconnectLive = useCallback(() => {
    liveClientRef.current?.disconnect(true);
    liveClientRef.current = null;
    liveAssistantMsgIdRef.current = null;
    liveUserMsgIdRef.current = null;
    setMicMuted(false);
    setLiveMeta(null);
  }, []);

  const toggleLiveSession = useCallback(() => {
    if(localVoiceTarget.current){stopLocalVoice();return;}
    if (liveState === 'connected' || liveState === 'connecting') {
      disconnectLive();
      return;
    }

    const scope=writer.current();if(!scopeCurrent(scope)||!scope)return;
    const selected=conversationsRef.current.find(c=>c.id===activeConversationIdRef.current);
    if(selected&&!profiles.some(p=>p.id===selected.profileId)){setHistoryActionError('The model for this saved conversation is unavailable. Start a New Chat with an eligible model.');return;}
    const prof=activeProfile;
    const unavailable=liveProfileUnavailableReason(prof,localVoiceReady);
    if(!prof||unavailable){setLiveState('failed');setLiveError({code:'LIVE_PROFILE_UNAVAILABLE',message:unavailable??'Select a model profile first.'});return;}
    if(prof.providerType!=='gemini_live'){
      const account=activeAccountRef.current;
      if(!account)return;
      setLiveState('idle');setLiveError(null);setLocalVoiceError('');
      const conv=ensureConversation('Voice · '+prof.name);
      const session:LocalVoiceSession=new LocalVoiceSession(prof.id,account,{
        isCurrent:()=>{const target=localVoiceTarget.current;return target?.session===session&&target.account===activeAccountRef.current&&target.profileId===activeProfileIdRef.current&&target.conversationId===activeConversationIdRef.current;},
        onPhase:phase=>{if(localVoiceTarget.current?.session===session)setLocalVoicePhase(phase);},
        onError:message=>{if(localVoiceTarget.current?.session===session)setLocalVoiceError(message);},
        onTranscript:(text,source)=>handleSendRef.current(text,[],source),
      });
      localVoiceTarget.current={session,account,profileId:prof.id,conversationId:conv.id};
      void session.startTurn();return;
    }

    setLiveError(null);
    setLiveMeta(null);
    setMicMuted(false);
    const conv = ensureConversation(`Live · ${prof.name}`);
    const convId = conv.id;
    const liveCurrent=()=>scopeCurrent(scope)&&liveClientRef.current===client;
    const updateLive=(id:string,update:(c:Conversation)=>Conversation,persist=false)=>liveCurrent()?mutateConversation(id,update,persist,scope):null;
    const closeLiveTurn=()=>{
      if(!liveCurrent())return;
      const id=liveAssistantMsgIdRef.current;
      liveAssistantMsgIdRef.current=null;liveUserMsgIdRef.current=null;
      const latest=mutateConversation(convId,c=>({...c,updatedAt:new Date().toISOString(),messages:c.messages.map(m=>m.id===id&&m.status==='streaming'?{...m,status:'aborted'}:m)}),false,scope);
      if(latest?.messages.length)void persistConv(latest,scope);
    };
    const client = new LuluLiveClient({
      onStateChange: (state, info) => {
        if(!liveCurrent())return;
        if(state==='idle'||state==='failed')closeLiveTurn();
        setLiveState(state);
        if (info) setLiveMeta(info);
      },
      onInputTranscript: (chunk) => {
        if (!chunk||!liveCurrent()) return;
        let msgId = liveUserMsgIdRef.current;
        if (!msgId) {
          msgId = `msg-${crypto.randomUUID().slice(0, 10)}`;
          liveUserMsgIdRef.current = msgId;
          const userMsg: ChatMessage = {
            id: msgId,
            role: 'user',
            content: chunk,
            status: 'completed',
            createdAt: new Date().toISOString(),
          };
          updateLive(convId, (c) => ({
            ...c,
            updatedAt: new Date().toISOString(),
            messages: [...c.messages, userMsg],
          }),true);
        } else {
          const targetId = msgId;
          updateLive(convId, (c) => ({
            ...c,
            updatedAt: new Date().toISOString(),
            messages: c.messages.map((m) =>
              m.id === targetId ? { ...m, content: m.content + chunk } : m
            ),
          }));
        }
      },
      onOutputTranscript: (chunk) => {
        if (!chunk||!liveCurrent()) return;
        liveUserMsgIdRef.current = null;
        let msgId = liveAssistantMsgIdRef.current;
        if (!msgId) {
          msgId = `msg-${crypto.randomUUID().slice(0, 10)}`;
          liveAssistantMsgIdRef.current = msgId;
          const asstMsg: ChatMessage = {
            id: msgId,
            role: 'assistant',
            content: chunk,
            status: 'streaming',
            model: prof.model || 'gemini-4-live',
            providerType: prof.providerType,
            createdAt: new Date().toISOString(),
          };
          updateLive(convId, (c) => ({
            ...c,
            updatedAt: new Date().toISOString(),
            messages: [...c.messages, asstMsg],
          }));
        } else {
          const targetId = msgId;
          updateLive(convId, (c) => ({
            ...c,
            updatedAt: new Date().toISOString(),
            messages: c.messages.map((m) =>
              m.id === targetId ? { ...m, content: m.content + chunk } : m
            ),
          }));
        }
      },
      onTurnComplete: () => {
        if(!liveCurrent())return;
        const asstId = liveAssistantMsgIdRef.current;
        liveAssistantMsgIdRef.current = null;
        liveUserMsgIdRef.current = null;
        {
          updateLive(
            convId,
            (c) => ({
              ...c,
              updatedAt: new Date().toISOString(),
              messages: c.messages.map((m) =>
                m.id === asstId ? { ...m, status: 'completed' } : m
              ),
            }),
            true
          );
        }
      },
      onToolCall: (item) => {
        if(!liveCurrent())return;
        let msgId = liveAssistantMsgIdRef.current;
        if (!msgId) {
          msgId = `msg-${crypto.randomUUID().slice(0, 10)}`;
          liveAssistantMsgIdRef.current = msgId;
          const asstMsg: ChatMessage = {
            id: msgId,
            role: 'assistant',
            content: '',
            tools: [item],
            status: 'streaming',
            model: prof.model || 'gemini-4-live',
            providerType: prof.providerType,
            createdAt: new Date().toISOString(),
          };
          updateLive(convId, (c) => ({
            ...c,
            updatedAt: new Date().toISOString(),
            messages: [...c.messages, asstMsg],
          }));
        } else {
          const targetId = msgId;
          updateLive(convId, (c) => ({
            ...c,
            updatedAt: new Date().toISOString(),
            messages: c.messages.map((m) =>
              m.id === targetId ? { ...m, tools: mergeToolItem(m.tools, item) } : m
            ),
          }));
        }
      },
      onToolOutputChunk: (ev) => {
        if(!liveCurrent())return;
        const targetId = liveAssistantMsgIdRef.current;
        if (!targetId) return;
        updateLive(convId, (c) => ({
          ...c,
          messages: c.messages.map((m) =>
            m.id === targetId ? { ...m, tools: appendToolOutputChunk(m.tools, ev) } : m
          ),
        }));
      },
      onToolResult: (item) => {
        if(!liveCurrent())return;
        const targetId = liveAssistantMsgIdRef.current;
        if (!targetId) return;
        updateLive(convId, (c) => ({
          ...c,
          updatedAt: new Date().toISOString(),
          messages: c.messages.map((m) =>
            m.id === targetId ? { ...m, tools: mergeToolItem(m.tools, item) } : m
          ),
        }),true);
      },
      onError: (err) => {
        if(!liveCurrent())return;
        setLiveError(err);
      },
    });

    liveClientRef.current = client;
    void client.connect({
      profileId: prof.id,
      ownerId:scope.owner,
      shieldTier:canManageTools?shieldTier:'ask',
      webSearch,
      enableMic: true,
    });
  }, [
    activeProfile,
    disconnectLive,
    ensureConversation,
    liveState,localVoiceReady,stopLocalVoice,
    mutateConversation,persistConv,scopeCurrent,writer,
    profiles,
    shieldTier,canManageTools,
    webSearch,
  ]);

  const handleToggleMicMute = () => {
    const local=localVoiceTarget.current?.session;
    if(local){if(local.phase==='recording')void local.finishTurn();else if(local.phase==='ready'&&!isStreaming)void local.startTurn();return;}
    setMicMuted((prev) => {
      const next = !prev;
      liveClientRef.current?.setMicMuted(next);
      return next;
    });
  };

  const handleStopStream = () => {
    abortRef.current?.abort();
  };

  const handleSend = async (rawText: string, rawAttachments: ChatAttachment[],explicitVoice?:LocalVoiceSession):Promise<boolean> => {
    const prof = activeProfile;
    const scope=writer.current();
    if (!prof||!scope||!scopeCurrent(scope)||abortRef.current) return false;
    const selected=conversationsRef.current.find(c=>c.id===activeConversationIdRef.current);
    if(selected&&!profiles.some(p=>p.id===selected.profileId)){setHistoryActionError('The model for this saved conversation is unavailable. Start a New Chat with an eligible model.');return false;}
    if(writer.state().unsaved||writer.state().pending){setHistoryActionError('Save the unsaved conversation changes before sending another message.');return false;}
    setHistoryActionError(null);
    const target=localVoiceTarget.current,voiceSession=explicitVoice??target?.session,voiceAccount=target?.account;
    if(voiceSession){
      if(!target||target.session!==voiceSession||target.profileId!==prof.id||target.account!==activeAccountRef.current||target.conversationId!==activeConversationIdRef.current)return false;
      if(!explicitVoice&&!voiceSession.beginTextTurn()){setLocalVoiceError('Finish the current voice turn before sending another message.');return false;}
    }

    const finalAttachments = [...rawAttachments];
    if (screenStream && liveState !== 'connected') {
      const frameBase64 = captureScreenFrameBase64();
      if (frameBase64) {
        finalAttachments.push({
          id: `scr-${crypto.randomUUID().slice(0, 8)}`,
          name: `screen-${new Date().toISOString().slice(11, 19).replace(/:/g, '-')}.jpg`,
          mimeType: 'image/jpeg',
          size: Math.round((frameBase64.length * 3) / 4),
          dataBase64: frameBase64,
          isScreenFrame: true,
        });
      }
    }

    const titleCandidate = rawText.trim() || finalAttachments[0]?.name || 'New Chat';
    const conv = ensureConversation(titleCandidate);
    const convId = conv.id;
    let acknowledged=false;
    const updateTurn=(id:string,updater:(c:Conversation)=>Conversation,_persist=false)=>mutateConversation(id,updater,false,scope);

    if (prof.providerType === 'gemini_live' && liveState === 'connected' && liveClientRef.current) {
      const userMsg: ChatMessage = {
        id: `msg-${crypto.randomUUID().slice(0, 10)}`,
        role: 'user',
        content: rawText,
        attachments: finalAttachments.length > 0 ? finalAttachments : undefined,
        status: 'completed',
        createdAt: new Date().toISOString(),
      };
      const client=liveClientRef.current;
      liveUserMsgIdRef.current = null;
      const snapshot=updateTurn(
        convId,
        (c) => ({
          ...c,
          title: c.messages.length === 0 ? titleCandidate.slice(0, 60) : c.title,
          updatedAt: new Date().toISOString(),
          messages: [...c.messages, userMsg],
        }),
        true
      );
      if(!snapshot||!await persistConv(snapshot,scope)){
        if(scopeCurrent(scope)){
          const unsent=updateTurn(convId,c=>({...c,messages:c.messages.map(m=>m.id===userMsg.id?{...m,status:'failed',error:{message:'Live input was not sent because history could not be saved.'}}:m)}));
          if(unsent)writer.retain(scope,unsent);
        }return !!snapshot;
      }
      if(!scopeCurrent(scope))return true;
      let delivered=liveClientRef.current===client;
      if(delivered){
        for (const att of finalAttachments) if(att.mimeType.startsWith('image/')&&att.dataBase64)delivered=client.sendVideoFrame(att.dataBase64)&&delivered;
        if(rawText.trim())delivered=client.sendText(rawText.trim())&&delivered;
      }
      if(!delivered){
        const unsent=updateTurn(convId,c=>({...c,messages:c.messages.map(m=>m.id===userMsg.id?{...m,status:'failed',error:{message:'Live connection closed before all input was delivered.'}}:m)}));
        if(unsent)await persistConv(unsent,scope);
      }
      return true;
    }

    const userMsg: ChatMessage = {
      id: `msg-${crypto.randomUUID().slice(0, 10)}`,
      role: 'user',
      content: rawText,
      attachments: finalAttachments.length > 0 ? finalAttachments : undefined,
      status: 'completed',
      createdAt: new Date().toISOString(),
    };

    const assistantMsgId = `msg-${crypto.randomUUID().slice(0, 10)}`;
    const assistantMsg: ChatMessage = {
      id: assistantMsgId,
      role: 'assistant',
      content: '',
      tools: [],
      status: 'streaming',
      model: prof.model,
      providerType: prof.providerType,
      createdAt: new Date().toISOString(),
    };

    const historyForRequest = [...conv.messages, userMsg]
      .filter((m) => m.status !== 'failed' || m.content.trim().length > 0)
      .map((m) => ({
        role: m.role,
        content: m.content,
        attachments: m.attachments,
      }));

    const initial=updateTurn(convId, (c) => ({
      ...c,
      profileId: prof.id,
      title: c.messages.length === 0 ? titleCandidate.slice(0, 60) : c.title,
      updatedAt: new Date().toISOString(),
      messages: [...c.messages, userMsg, assistantMsg],
    }));

    const controller = new AbortController();
    abortRef.current = controller;
    setIsStreaming(true);
    try {
      if(!initial||!await persistConv(initial,scope)){
        if(scopeCurrent(scope)){
          const unsaved=updateTurn(convId,c=>({...c,messages:c.messages.map(m=>m.id===assistantMsgId?{...m,status:'failed',error:{message:'Message was not sent because history could not be saved.'}}:m)}));
          if(unsaved)writer.retain(scope,unsaved);
        }
        voiceSession?.finishWithoutReply('Voice message was not sent because history could not be saved.');
        return !!initial;
      }
      acknowledged=true;
      if(!scopeCurrent(scope))return true;
      if(controller.signal.aborted||voiceSession&&(localVoiceTarget.current?.session!==voiceSession||activeAccountRef.current!==voiceAccount||activeProfileIdRef.current!==prof.id||activeConversationIdRef.current!==convId)){
        const cancelled=updateTurn(convId,c=>({...c,messages:c.messages.map(m=>m.id===assistantMsgId?{...m,status:'aborted'}:m)}));
        if(cancelled)await persistConv(cancelled,scope);
        voiceSession?.finishWithoutReply('Turn cancelled before it was sent.');if(abortRef.current===controller){abortRef.current=null;setIsStreaming(false);}return true;
      }
    }finally{
      if(!acknowledged||controller.signal.aborted||!scopeCurrent(scope)||voiceSession&&localVoiceTarget.current?.session!==voiceSession){if(abortRef.current===controller){abortRef.current=null;setIsStreaming(false);}}
    }

    let failed = false,completed=false;

    try {
      await streamChat(
        {
          profileId: prof.id,
          messages: historyForRequest,
          webSearch,
          shieldTier:canManageTools?shieldTier:'ask',
        },
        {
          onMeta: (meta) => {
            updateTurn(convId, (c) => ({
              ...c,
              messages: c.messages.map((m) =>
                m.id === assistantMsgId ? { ...m, model: meta.model || m.model } : m
              ),
            }));
          },
          onToken: (delta) => {
            updateTurn(convId, (c) => ({
              ...c,
              updatedAt: new Date().toISOString(),
              messages: c.messages.map((m) =>
                m.id === assistantMsgId ? { ...m, content: m.content + delta } : m
              ),
            }));
          },
          onThought: (delta) => {
            updateTurn(convId, (c) => ({
              ...c,
              messages: c.messages.map((m) =>
                m.id === assistantMsgId
                  ? { ...m, thought: (m.thought ?? '') + delta }
                  : m
              ),
            }));
          },
          onCitations: (sources) => {
            updateTurn(convId, (c) => ({
              ...c,
              messages: c.messages.map((m) =>
                m.id === assistantMsgId ? { ...m, citations: sources } : m
              ),
            }));
          },
          onToolCall: (item) => {
            updateTurn(convId, (c) => ({
              ...c,
              messages: c.messages.map((m) =>
                m.id === assistantMsgId ? { ...m, tools: mergeToolItem(m.tools, item) } : m
              ),
            }));
          },
          onToolOutputChunk: (ev) => {
            updateTurn(convId, (c) => ({
              ...c,
              messages: c.messages.map((m) =>
                m.id === assistantMsgId ? { ...m, tools: appendToolOutputChunk(m.tools, ev) } : m
              ),
            }));
          },
          onToolResult: (item) => {
            const checkpoint=updateTurn(convId, (c) => ({
              ...c,
              messages: c.messages.map((m) =>
                m.id === assistantMsgId ? { ...m, tools: mergeToolItem(m.tools, item) } : m
              ),
            }));
            if(checkpoint)void persistConv(checkpoint,scope);
          },
          onError: (err) => {
            failed = true;
            updateTurn(
              convId,
              (c) => ({
                ...c,
                updatedAt: new Date().toISOString(),
                messages: c.messages.map((m) =>
                  m.id === assistantMsgId ? { ...m, status: 'failed', error: err } : m
                ),
              }),
              true
            );
          },
          onDone: () => {
            if (!failed) {
              completed=true;
              updateTurn(
                convId,
                (c) => ({
                  ...c,
                  updatedAt: new Date().toISOString(),
                  messages: c.messages.map((m) =>
                    m.id === assistantMsgId ? { ...m, status: 'completed' } : m
                  ),
                }),
                true
              );
            }
          },
        },
        controller.signal,voiceAccount,scope.owner
      );
    } catch (err) {
      failed=true;
      if (controller.signal.aborted) {
        updateTurn(
          convId,
          (c) => ({
            ...c,
            updatedAt: new Date().toISOString(),
            messages: c.messages.map((m) =>
              m.id === assistantMsgId && m.status === 'streaming'
                ? { ...m, status: 'aborted' }
                : m
            ),
          }),
          true
        );
      } else {
        const message = err instanceof Error ? err.message : String(err);
        updateTurn(
          convId,
          (c) => ({
            ...c,
            updatedAt: new Date().toISOString(),
            messages: c.messages.map((m) =>
              m.id === assistantMsgId
                ? {
                    ...m,
                    status: 'failed',
                    error: { message, provider: prof.providerType },
                  }
                : m
            ),
          }),
          true
        );
      }
    } finally {
      if(scopeCurrent(scope)){
        let latest=conversationsRef.current.find(c=>c.id===convId);
        if(latest?.messages.some(m=>m.id===assistantMsgId&&m.status==='streaming')){
          latest=updateTurn(convId,c=>({...c,messages:c.messages.map(m=>m.id===assistantMsgId?{...m,status:'failed',error:{message:'Connection ended before a completed reply.'}}:m)}))??latest;
        }
        const saved=latest?await persistConv(latest,scope):false;
        const current=localVoiceTarget.current;
        if(voiceSession&&scopeCurrent(scope)&&current?.session===voiceSession&&current.profileId===prof.id&&current.conversationId===convId){
          const reply=latest?.messages.find(m=>m.id===assistantMsgId);
          if(saved&&completed&&!failed&&!controller.signal.aborted&&reply?.status==='completed'&&reply.content.trim())void voiceSession.speakReply(reply.content);
          else voiceSession.finishWithoutReply(saved?'No completed reply was available to speak; saved chat history remains.':'Voice reply was not saved. Retry saving chat history.');
        }
      }
      if(abortRef.current===controller){abortRef.current=null;setIsStreaming(false);}
    }
    return voiceSession?acknowledged:true;
  };
  handleSendRef.current=handleSend;

  const handleApproveTool = async (approvalId: string, decision: 'approve' | 'deny') => {
    if(!canManageTools)return;
    await submitToolApproval(approvalId, decision);
  };

  const handleNewChat = () => {
    stopLocalVoice();
    if (isStreaming) abortRef.current?.abort();
    if (liveState !== 'idle') disconnectLive();
    setLiveError(null);
    activeConversationIdRef.current=null;setActiveConversationId(null);
    setActiveNav('chat');
  };

  const handleDeleteConversation = async (id:string)=>{
    const scope=writer.current();if(!scope||!scopeCurrent(scope))return;
    if(localVoiceTarget.current||abortRef.current||liveClientRef.current&&['connected','connecting'].includes(liveState)){setHistoryActionError('End the active conversation before deleting history.');return;}
    try{await writer.delete(scope,id);if(!scopeCurrent(scope))return;
      replaceConversations(conversationsRef.current.filter(c=>c.id!==id));
      if(activeConversationIdRef.current===id){activeConversationIdRef.current=null;setActiveConversationId(null);}
      setHistoryActionError(null);
    }catch(e){if(scopeCurrent(scope))setHistoryActionError(e instanceof Error?e.message:String(e));}
  };
  const handleClearConversations=async(mode:'empty_or_old'|'all')=>{
    if(abortRef.current||localVoiceTarget.current||liveClientRef.current&&['connected','connecting'].includes(liveState)){setHistoryActionError('End the active conversation before removing history.');return;}
    const now=new Date(),startOfToday=new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime();
    for(const c of [...conversationsRef.current])if(mode==='all'||c.messages.length===0||new Date(c.updatedAt).getTime()<startOfToday)await handleDeleteConversation(c.id);
  };

  const handleSelectProfile = (profileId: string) => {
    stopLocalVoice();
    if (liveState !== 'idle') {
      disconnectLive();
    }
    setLiveError(null);
    setActiveProfileId(profileId);
  };

  const handleSignOut = async () => {
    if(localVoiceTarget.current||isStreaming||writer.state().pending||writer.state().unsaved||liveState==='connected'||liveState==='connecting'){setHistoryActionError('End the active turn and save history before signing out.');return;}
    try {
      await logoutAuth();
    } catch {
      // ensure local lock even if request fails
    }
    purgeWorkspaceMemory();
    setAuthStatus((prev) => ({
      initialized: prev?.initialized ?? true,
      authenticated: false,
      idleTimeoutMinutes: prev?.idleTimeoutMinutes ?? 30,
      idleLocked: false,
    }));
  };

  const handleWipeAndSignOut = async () => {
    if(!canManageTools)return;
    if(localVoiceTarget.current||isStreaming||writer.state().pending||writer.state().unsaved||liveState==='connected'||liveState==='connecting'){setHistoryActionError('End the active turn and save history before clearing account data.');return;}
    try {await wipeAndSignOut();}catch(e){setBootError('Could not clear your account history. '+(e instanceof Error?e.message:String(e)));return;}
    if(authStatus?.username)clearWorkspaceLocation(authStatus.username);
    purgeWorkspaceMemory();
    setAuthStatus((prev) => ({
      initialized: prev?.initialized ?? true,
      authenticated: false,
      idleTimeoutMinutes: prev?.idleTimeoutMinutes ?? 30,
      idleLocked: false,
    }));
  };

  const handleChangeIdleTimeout = async (minutes: IdleTimeoutMinutes) => {
    const nextStatus = await updateAuthSettings(minutes);
    setAuthStatus(nextStatus);
    lastActivityRef.current = Date.now();
  };

  // --- STRICT AUTHENTICATION RENDER GATE ---
  // Never render or blur chat, history, or settings DOM underneath while loading or unauthenticated.
  if (authLoading) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-4 bg-[var(--bg-canvas)] text-[var(--text-muted)]">
        <LuluEmblem size="md" />
        <div className="text-xs tracking-wide text-[var(--text-subtle)]">Verifying session...</div>
      </div>
    );
  }

  if (authBootError) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-[var(--bg-canvas)] px-4 text-[var(--text-primary)]">
        <div className="w-full max-w-md rounded-2xl border border-red-500/35 bg-[var(--bg-surface)] p-6 text-center space-y-4">
          <div className="mx-auto flex justify-center">
            <LuluEmblem size="md" />
          </div>
          <div className="space-y-1">
            <h1 className="text-base font-semibold text-[var(--text-primary)]">
              Unable to reach authentication service
            </h1>
            <p className="font-mono text-xs text-red-700 dark:text-red-300 break-words">
              {authBootError}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadAuthBoot()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] transition-colors"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!authStatus || !authStatus.authenticated) {
    return (
      <AuthGate
        status={
          authStatus ?? {
            initialized: false,
            authenticated: false,
            idleTimeoutMinutes: 30,
            idleLocked: false,
          }
        }
        onAuthenticated={(next) => {
          lastActivityRef.current = Date.now();
          lastPingRef.current = Date.now();
          setAuthStatus(next);
        }}
      />
    );
  }

  const composerElement = (
    <Composer
      profiles={profiles}
      activeProfile={activeProfile}
      onSelectProfile={handleSelectProfile}
      onOpenSettings={() => {
        setSettingsTab('profiles');
        setSettingsNavOpen(false);setActiveNav('settings');
      }}
      webSearch={webSearch}
      onToggleWebSearch={() => setWebSearch((v) => !v)}
      shieldTier={canManageTools?shieldTier:'ask'}
      canManageTools={canManageTools}
      onChangeShieldTier={tier=>{if(canManageTools)setShieldTier(tier)}}
      isStreaming={isStreaming}
      onSend={(txt, atts) => handleSend(txt,atts)}
      onStop={handleStopStream}
      screenStream={screenStream}
      screenError={screenError}
      onStartScreenShare={startScreenShare}
      onStopScreenShare={stopScreenShare}
      onDismissScreenError={() => setScreenError(null)}
      liveState={localVoicePhase==='idle'?liveState:localVoicePhase==='starting'?'connecting':'connected'}
      localVoiceReady={localVoiceReady}
      localVoicePhase={localVoicePhase}
      localVoiceError={localVoiceError}
      micMuted={localVoicePhase==='idle'?micMuted:localVoicePhase!=='recording'}
      onToggleLive={toggleLiveSession}
      onToggleMicMute={handleToggleMicMute}
    />
  );

  return (
    <div className={`relative flex h-full w-full overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)] ${activeNav==='settings'?'lulu-settings-shell':''}`}>
      {activeNav!=='settings'&&!sidebarCollapsed&&<button type="button" aria-label="Dismiss sidebar" onClick={()=>setSidebarCollapsed(true)} className="absolute inset-0 z-30 bg-black/45 md:hidden"/>}
      {activeNav==='settings'?<SettingsNavigation role={authStatus.role} username={authStatus.username} selected={permittedSettingsTab(settingsTab,authStatus.role)} mobileOpen={settingsNavOpen} onSelect={tab=>{setSettingsTab(permittedSettingsTab(tab,authStatus.role));setSettingsNavOpen(false);if(!window.matchMedia(settingsNavigationDesktopQuery).matches)requestAnimationFrame(()=>document.getElementById('settings-page-heading')?.focus());}} onBack={()=>{setActiveNav('chat');setSettingsNavOpen(false);}} onClose={()=>{setSettingsNavOpen(false);requestAnimationFrame(()=>document.getElementById('open-settings-navigation')?.focus());}}/>:<Sidebar
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
        activeNav={activeNav}
        onSelectNav={(nav) => {
          setActiveNav(nav);setSettingsNavOpen(false);
          if(window.matchMedia('(max-width: 767px)').matches)setSidebarCollapsed(true);
        }}
        conversations={conversations}
        activeConversationId={activeConversationId}
        onSelectConversation={(id) => {
          if(id!==activeConversationIdRef.current){stopLocalVoice();if(liveState!=='idle')disconnectLive();}
          activeConversationIdRef.current=id;setActiveConversationId(id);
          if(window.matchMedia('(max-width: 767px)').matches)setSidebarCollapsed(true);
          const found = conversations.find((c) => c.id === id);
          if (found?.profileId && profiles.some((p) => p.id === found.profileId)) {
            setActiveProfileId(found.profileId);
          }
        }}
        onNewChat={()=>{handleNewChat();if(window.matchMedia('(max-width: 767px)').matches)setSidebarCollapsed(true);}}
        onDeleteConversation={(id) => void handleDeleteConversation(id)}
        onClearConversations={(mode) => void handleClearConversations(mode)}
        username={authStatus.username}
        userRole={authStatus.role}
        onSignOut={() => void handleSignOut()}
        onWipeAndSignOut={handleWipeAndSignOut}
      />}

      <main data-settings-nav-open={activeNav==='settings'?settingsNavOpen:undefined} className={`relative flex flex-1 flex-col min-w-0 bg-[var(--bg-canvas)] ${activeNav==='settings'?'lulu-settings-main':''}`}>
        {(historyWriteState.error||historyActionError)&&<div role="alert" className="shrink-0 flex items-center gap-2 border-b border-amber-500/35 bg-amber-500/10 px-4 py-2 text-xs">
          <AlertCircle className="h-4 w-4 shrink-0"/><span>{historyWriteState.error?'Chat history not saved: '+historyWriteState.error:historyActionError}</span>
          {historyWriteState.unsaved>0&&<button type="button" disabled={historyWriteState.pending>0} onClick={()=>void retryHistory()} className="ml-auto rounded-md border px-2 py-1">Retry saving</button>}
        </div>}
        {bootError && (
          <div className="shrink-0 border-b border-red-500/35 bg-red-500/10 px-4 py-2 text-xs text-red-800 dark:text-red-200 flex items-center gap-2">
            <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 shrink-0" />
            <span>Failed to initialize {PRODUCT_NAME} backend: {bootError}</span>
          </div>
        )}

        {activeNav === 'chat' && (
          <ChatView
            companionOwnerId={authStatus.userId}
            conversationTitle={activeConversation?.title}
            messages={activeConversation?.messages ?? []}
            activeProfile={activeProfile}
            shieldTier={canManageTools?shieldTier:'ask'}
            canManageTools={canManageTools}
            connectedToolCount={connectedToolCount}
            builtinToolCount={builtinToolCount}
            pendingApprovalCount={pendingApprovalCount}
            liveState={liveState}
            localVoiceActive={localVoicePhase!=='idle'}
            liveMeta={liveMeta}
            liveError={liveError}
            onApproveTool={handleApproveTool}
            onOpenSidebar={()=>setSidebarCollapsed(false)}
            onOpenMcpSettings={() => {
              if(!canManageTools)return;
              setSettingsTab('mcp');
              setSettingsNavOpen(false);setActiveNav('settings');
            }}
            composer={composerElement}
          />
        )}

        {activeNav === 'settings' && (<>
          <SettingsView
            onOpenSettingsNavigation={()=>setSettingsNavOpen(true)}
            companionOwnerId={authStatus.userId}
            initialTab={permittedSettingsTab(settingsTab,authStatus.role)}
            onTabChanged={tab=>setSettingsTab(permittedSettingsTab(tab,authStatus.role))}
            profiles={profiles}
            activeProfileId={activeProfile?.id ?? ''}
            onProfilesChanged={(next, selectId) => {
              setProfiles(next);
              if (selectId) setActiveProfileId(selectId);
            }}
            shieldTier={shieldTier}
            onChangeShieldTier={setShieldTier}
            onToolsUpdated={(snap) => {
              setConnectedToolCount(snap.tools.length);
              setBuiltinToolCount(snap.builtinTools?.length ?? null);
              setPendingApprovalCount(snap.pendingApprovals?.length??null);
            }}
            username={authStatus.username}
            userRole={authStatus.role}
            setupNote={authStatus.setupNote}
            idleTimeoutMinutes={authStatus.idleTimeoutMinutes}
            onChangeIdleTimeout={handleChangeIdleTimeout}
            onSignOut={() => void handleSignOut()}
            onWipeAndSignOut={handleWipeAndSignOut}
            surfaceMode={surfaceMode}
            resolvedSurface={resolvedSurface}
            accentSwatch={accentSwatch}
            onChangeSurfaceMode={setSurfaceMode}
            onChangeAccentSwatch={setAccentSwatch}
          />
        </>)}
      </main>
    </div>
  );
}
