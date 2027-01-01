import {ModelProvidersPanel,ProviderConnectionPicker} from './ModelProvidersPanel';
import {CompanionSettings} from './CompanionSettings';
import {LivePresentationSettings} from './LivePresentationSettings';
import {CapabilityLabel} from './CapabilityLabel';
import {permittedSettingsTab,roleLabel} from '../lib/rolePresentation';
import { useEffect, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FolderLock,
  Globe,
  KeyRound,
  LogOut,
  Palette,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  Trash2,
  UserPlus,
  Users,
  XCircle,
} from 'lucide-react';
import type {
  AuditLogEntry,
  IdleTimeoutMinutes,
  McpServerConfig,
  ModelProfile,
  ProviderType,
  ShieldTier,
  ToolsSnapshot,
  UpstreamModelItem,
  UserAccountSummary,
  UserRole,
  VoiceItem,
} from '../shared/types';
import type { AccentSwatch, ResolvedSurface, SurfaceMode } from '../lib/theme';
import {
  createMcpServer,
  createProfile,
  createUserAccount,
  deleteMcpServer,
  deleteProfile,
  deleteUserAccount,
  fetchAuditLog,
  fetchMcpServers,
  fetchToolsSnapshot,
  fetchUpstreamModels,
  fetchUsers,
  fetchVoices,
  fetchEdgeVoices,
  fetchWhisperStatus,
  reconnectMcpServer,
  updateBuiltinToolsConfig,
  updateMcpServer,
  updateProfile,
} from '../lib/api';
import { AppearanceSettingsPanel } from './AppearanceSettingsPanel';
import { LuluEmblem } from './LuluEmblem';

export type SettingsTab = 'profiles' | 'mcp' | 'shield' | 'appearance';

interface SettingsViewProps {
  companionOwnerId?:string;
  initialTab?: SettingsTab;
  onTabChanged?: (tab:SettingsTab)=>void;
  profiles: ModelProfile[];
  activeProfileId: string;
  onProfilesChanged: (profiles: ModelProfile[], selectId?: string) => void;
  shieldTier: ShieldTier;
  onChangeShieldTier: (tier: ShieldTier) => void;
  onToolsUpdated?: (snapshot: ToolsSnapshot) => void;
  username?: string;
  userRole?: UserRole;
  setupNote?: string;
  idleTimeoutMinutes: IdleTimeoutMinutes;
  onChangeIdleTimeout: (minutes: IdleTimeoutMinutes) => Promise<void>;
  onSignOut: () => void;
  onWipeAndSignOut: () => Promise<void>;
  surfaceMode: SurfaceMode;
  resolvedSurface: ResolvedSurface;
  accentSwatch: AccentSwatch;
  onChangeSurfaceMode: (mode: SurfaceMode) => void;
  onChangeAccentSwatch: (accent: AccentSwatch) => void;
}

const IDLE_TIMEOUT_OPTIONS: Array<{ value: IdleTimeoutMinutes; label: string }> = [
  { value: 0, label: 'Never' },
  { value: 5, label: '5m' },
  { value: 15, label: '15m' },
  { value: 30, label: '30m' },
  { value: 60, label: '1h' },
  { value: 240, label: '4h' },
];

const PROVIDER_TYPES: Array<{ id: ProviderType; label: string; hint: string }> = [
  {
    id: 'gemini_api',
    label: 'Gemini API',
    hint: 'Server-side Interactions API streaming with multimodal attachments, Google Search, and MCP tools.',
  },
  {
    id: 'gemini_live',
    label: 'Gemini Live',
    hint: 'Real-time bidirectional voice & 1 FPS screen streaming over WS /ws/live.',
  },
  {
    id: 'ollama',
    label: 'Ollama',
    hint: 'Local or remote Ollama server via /api/tags and /api/chat streaming.',
  },
  {
    id: 'openai_compatible',
    label: 'OpenAI-Compatible',
    hint: 'vLLM, LM Studio, llama.cpp, or any /v1/models + /v1/chat/completions endpoint.',
  },
];

export function SettingsView(props:SettingsViewProps){
  return props.userRole==='admin'?<AdminSettingsView key={props.username??'admin'} {...props}/>:<MemberSettingsView key={props.username??'member'} {...props}/>;
}
function MemberSettingsView({companionOwnerId,initialTab='profiles',onTabChanged,profiles,activeProfileId,onProfilesChanged,username,userRole,onSignOut,surfaceMode,resolvedSurface,accentSwatch,onChangeSurfaceMode,onChangeAccentSwatch}:SettingsViewProps){
 const [tab,setTab]=useState<'profiles'|'appearance'>(()=>initialTab==='appearance'?'appearance':'profiles');
 useEffect(()=>{const safe=initialTab==='appearance'?'appearance':'profiles';setTab(safe);if(initialTab!==safe)onTabChanged?.(safe)},[initialTab,onTabChanged]);
 const select=(value:'profiles'|'appearance')=>{setTab(value);onTabChanged?.(value)};
 return <div className="h-full overflow-y-auto px-6 py-8"><div className="mx-auto max-w-5xl space-y-6">
  <header className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--border-subtle)] pb-5"><div className="flex items-center gap-3"><LuluEmblem size="md"/><div><h1 className="text-xl font-semibold">Settings</h1><p className="text-xs text-[var(--text-muted)]">{username||'Account'} · {roleLabel(userRole)}</p></div></div>
   <div className="flex gap-1 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-1">
    <button type="button" aria-pressed={tab==='profiles'} onClick={()=>select('profiles')} className={'rounded-lg px-3 py-1.5 text-xs '+(tab==='profiles'?'bg-[var(--bg-surface-active)]':'text-[var(--text-muted)]')}>Models <CapabilityLabel level="user"/></button>
    <button type="button" aria-pressed={tab==='appearance'} onClick={()=>select('appearance')} className={'rounded-lg px-3 py-1.5 text-xs '+(tab==='appearance'?'bg-[var(--bg-surface-active)]':'text-[var(--text-muted)]')}>Appearance <CapabilityLabel level="user"/></button>
   </div>
  </header>
  {tab==='profiles'&&<section aria-label="Available model profiles" className="space-y-3 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-4"><div className="flex items-center gap-2"><h2 className="text-sm font-semibold">Available model profiles</h2><CapabilityLabel level="user"/></div><p className="text-xs text-[var(--text-muted)]">Choose your model for chat. Service endpoints and model configuration are managed by your administrator.</p>
    {profiles.length===0?<p className="text-xs text-[var(--text-muted)]">No model profiles are configured for this account.</p>:profiles.map(p=><button key={p.id} type="button" aria-pressed={p.id===activeProfileId} onClick={()=>onProfilesChanged(profiles,p.id)} className={'flex w-full justify-between rounded-lg border p-2.5 text-left text-xs '+(p.id===activeProfileId?'border-[var(--accent-border)] bg-[var(--accent-soft)]':'border-[var(--border-subtle)] bg-[var(--bg-input)]')}><span>{p.name}</span><span className="text-[var(--text-muted)]">{p.id===activeProfileId?'Selected':'Select'}</span></button>)}
  </section>}
  {tab==='appearance'&&<section aria-label="Personal appearance"><div className="mb-2"><CapabilityLabel level="user"/></div><AppearanceSettingsPanel surfaceMode={surfaceMode} resolvedSurface={resolvedSurface} accentSwatch={accentSwatch} onChangeSurfaceMode={onChangeSurfaceMode} onChangeAccentSwatch={onChangeAccentSwatch}/>{companionOwnerId&&<><LivePresentationSettings key={companionOwnerId+':live'} owner={companionOwnerId}/><CompanionSettings key={companionOwnerId} owner={companionOwnerId}/></>}</section>}
  <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-4"><div><h2 className="flex items-center gap-2 text-sm font-semibold">Your session <CapabilityLabel level="user"/></h2><p className="text-xs text-[var(--text-muted)]">Sign out of this account.</p></div><button type="button" onClick={onSignOut} className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-input)] px-3 py-2 text-xs">Sign out</button></section>
 </div></div>
}
function AdminSettingsView({
  companionOwnerId,  initialTab = 'profiles',
  onTabChanged,
  profiles,
  activeProfileId,
  onProfilesChanged,
  shieldTier,
  onChangeShieldTier,
  onToolsUpdated,
  username,
  userRole,
  setupNote,
  idleTimeoutMinutes,
  onChangeIdleTimeout,
  onSignOut,
  onWipeAndSignOut,
  surfaceMode,
  resolvedSurface,
  accentSwatch,
  onChangeSurfaceMode,
  onChangeAccentSwatch,
}: SettingsViewProps) {
  const isAdmin = userRole === 'admin';
  const [activeTab, setActiveTab] = useState<SettingsTab>(()=>permittedSettingsTab(initialTab,userRole));
  const [savingIdle, setSavingIdle] = useState(false);
  const [idleError, setIdleError] = useState<string | null>(null);
  const [confirmWipe, setConfirmWipe] = useState(false);
  const [wiping, setWiping] = useState(false);

  // --- Multi-User Accounts & Audit Attribution state ---
  const [users, setUsers] = useState<UserAccountSummary[]>([]);
  const [auditEntries, setAuditEntries] = useState<AuditLogEntry[]>([]);
  const [securityLoading, setSecurityLoading] = useState(false);
  const [showAddUser, setShowAddUser] = useState(false);
  const [newUserName, setNewUserName] = useState('');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [newUserConfirm, setNewUserConfirm] = useState('');
  const [newUserRole, setNewUserRole] = useState<UserRole>('member');
  const [userFormError, setUserFormError] = useState<string | null>(null);
  const [userSaving, setUserSaving] = useState(false);

  useEffect(() => {
    setActiveTab(permittedSettingsTab(initialTab,userRole));
  }, [initialTab,userRole]);

  const loadSecurityAdminData = async () => {
    setSecurityLoading(true);
    try {
      const [auditData, userData] = await Promise.all([
        fetchAuditLog(25),
        isAdmin ? fetchUsers() : Promise.resolve([]),
      ]);
      setAuditEntries(auditData);
      if (isAdmin) setUsers(userData);
    } catch {
      // ignore non-fatal refresh errors
    } finally {
      setSecurityLoading(false);
    }
  };

  useEffect(() => {
    if (isAdmin&&activeTab === 'shield') {
      void loadSecurityAdminData();
    }
  }, [activeTab, isAdmin]);

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setUserFormError(null);
    setUserSaving(true);
    try {
      await createUserAccount({
        username: newUserName.trim(),
        password: newUserPassword,
        confirmPassword: newUserConfirm,
        role: newUserRole,
      });
      setNewUserName('');
      setNewUserPassword('');
      setNewUserConfirm('');
      setNewUserRole('member');
      setShowAddUser(false);
      await loadSecurityAdminData();
    } catch (err) {
      setUserFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setUserSaving(false);
    }
  };

  const handleDeleteUser = async (targetUsername: string) => {
    setUserFormError(null);
    try {
      await deleteUserAccount(targetUsername);
      await loadSecurityAdminData();
    } catch (err) {
      setUserFormError(err instanceof Error ? err.message : String(err));
    }
  };

  // --- Model Profiles state ---
  const [selectedId, setSelectedId] = useState<string>(activeProfileId || profiles[0]?.id || '');
  const [creating, setCreating] = useState(false);

  const [name, setName] = useState('');
  const [providerType, setProviderType] = useState<ProviderType>('gemini_api');
  const [providerConnectionId,setProviderConnectionId]=useState<string|null>(null);
  const [providerRevision,setProviderRevision]=useState(0);
  const [availableToMembers,setAvailableToMembers]=useState(false);
  const [model, setModel] = useState('');
  const [voiceName, setVoiceName] = useState('');
  const [edgeTtsVoice,setEdgeTtsVoice]=useState('');
  const [whisperSttEnabled,setWhisperSttEnabled]=useState(false);
  const [whisperReady,setWhisperReady]=useState(false);
  const [edgeVoices,setEdgeVoices]=useState<Array<{name:string;language:string;gender:string}>>([]);
  const [edgeStatus,setEdgeStatus]=useState('Checking Edge TTS…');
  useEffect(()=>{
    if(activeTab!=='profiles'||providerType==='gemini_live')return;
    let disposed=false;
    setEdgeVoices([]);setEdgeStatus('Checking Edge TTS…');
    setWhisperReady(false);
    void fetchWhisperStatus().then(ok=>{if(!disposed)setWhisperReady(ok);}).catch(()=>{if(!disposed)setWhisperReady(false);});
    void fetchEdgeVoices().then(rows=>{if(!disposed){setEdgeVoices(rows);setEdgeStatus(rows.length?'':'No voices were returned.');}}).catch(()=>{if(!disposed)setEdgeStatus('Edge TTS is not connected to Lulu.');});
    return()=>{disposed=true;};
  },[activeTab,providerType]);
  const [localServiceUrl, setLocalServiceUrl] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('');

  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [fetchingModels, setFetchingModels] = useState(false);
  const [upstreamModels, setUpstreamModels] = useState<UpstreamModelItem[]>([]);
  const [modelsSource, setModelsSource] = useState<string | null>(null);
  const [modelsError, setModelsError] = useState<string | null>(null);

  const [fetchingVoices, setFetchingVoices] = useState(false);
  const [voices, setVoices] = useState<VoiceItem[]>([]);
  const [voicesError, setVoicesError] = useState<string | null>(null);

  // --- MCP Tool Connector state ---
  const [mcpSnapshot, setMcpSnapshot] = useState<ToolsSnapshot>({ servers: [], tools: [] });
  const [mcpConfigs, setMcpConfigs] = useState<McpServerConfig[]>([]);
  const [mcpLoading, setMcpLoading] = useState(false);
  const [mcpRefreshing, setMcpRefreshing] = useState(false);
  const [mcpLoadError, setMcpLoadError] = useState<string | null>(null);
  const [mcpSearch, setMcpSearch] = useState('');
  const [expandedTool, setExpandedTool] = useState<Record<string, boolean>>({});
  const [showAddMcp, setShowAddMcp] = useState(false);

  const [mcpName, setMcpName] = useState('');
  const [mcpTransport, setMcpTransport] = useState<'stdio' | 'http'>('stdio');
  const [mcpCommand, setMcpCommand] = useState('npx');
  const [mcpArgsText, setMcpArgsText] = useState('');
  const [mcpEnvAllowlistText, setMcpEnvAllowlistText] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpFormError, setMcpFormError] = useState<string | null>(null);
  const [mcpSaving, setMcpSaving] = useState(false);
  const [busyServerId, setBusyServerId] = useState<string | null>(null);

  // --- Built-in Server Tools Policy state ---
  const [sandboxRootInput, setSandboxRootInput] = useState('');
  const [netAllowlistInput, setNetAllowlistInput] = useState('');
  const [sshAllowlistInput, setSshAllowlistInput] = useState('');
  const [builtinSaving, setBuiltinSaving] = useState(false);
  const [builtinMessage, setBuiltinMessage] = useState<string | null>(null);
  const [builtinError, setBuiltinError] = useState<string | null>(null);
  const [showBuiltinSchemas, setShowBuiltinSchemas] = useState(false);

  const selectedProfile = profiles.find((p) => p.id === selectedId) ?? profiles[0] ?? null;

  useEffect(() => {
    if (creating) return;
    if (selectedProfile) {
      setSelectedId(selectedProfile.id);
      setName(selectedProfile.name);
      setProviderType(selectedProfile.providerType);
      setProviderConnectionId(selectedProfile.providerConnectionId??null);
      setAvailableToMembers(selectedProfile.availableToMembers===true);
      setModel(selectedProfile.model);
      setVoiceName(selectedProfile.voiceName);
      setEdgeTtsVoice(selectedProfile.edgeTtsVoice??'');
      setWhisperSttEnabled(selectedProfile.whisperSttEnabled===true);
      setLocalServiceUrl(selectedProfile.localServiceUrl);
      setSystemPrompt(selectedProfile.systemPrompt);
      setUpstreamModels([]);
      setModelsSource(null);
      setModelsError(null);
      setSaveError(null);
      setSaveMessage(null);
    }
  }, [selectedProfile?.id, creating]);

  const loadMcpData = async (refresh = false) => {
    setMcpLoadError(null);
    if (refresh) setMcpRefreshing(true);
    else setMcpLoading(true);
    try {
      const [snap, srvs] = await Promise.all([
        fetchToolsSnapshot(refresh),
        fetchMcpServers(),
      ]);
      setMcpSnapshot(snap);
      setMcpConfigs(srvs);
      if (snap.builtinConfig) {
        setSandboxRootInput(snap.builtinConfig.sandboxRoot ?? '');
        setNetAllowlistInput((snap.builtinConfig.netAllowlist ?? []).join(', '));
        setSshAllowlistInput((snap.builtinConfig.sshAllowlist ?? []).join(', '));
      }
      onToolsUpdated?.(snap);
    } catch (err) {
      setMcpLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpLoading(false);
      setMcpRefreshing(false);
    }
  };

  const handleSaveBuiltinPolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setBuiltinSaving(true);
    setBuiltinError(null);
    setBuiltinMessage(null);
    try {
      const parseList = (raw: string) =>
        raw
          .split(/[\n,]/)
          .map((s) => s.trim())
          .filter(Boolean);
      const res = await updateBuiltinToolsConfig({
        sandboxRoot: sandboxRootInput.trim(),
        netAllowlist: parseList(netAllowlistInput),
        sshAllowlist: parseList(sshAllowlistInput),
      });
      setMcpSnapshot((prev) => ({
        ...prev,
        builtinConfig: res.config,
        builtinRuntime: res.runtime,
      }));
      setSandboxRootInput(res.config.sandboxRoot);
      setNetAllowlistInput(res.config.netAllowlist.join(', '));
      setSshAllowlistInput(res.config.sshAllowlist.join(', '));
      setBuiltinMessage('Built-in tool policy saved to server.');
    } catch (err) {
      setBuiltinError(err instanceof Error ? err.message : String(err));
    } finally {
      setBuiltinSaving(false);
    }
  };

  useEffect(() => {
    if (isAdmin&&activeTab === 'mcp') {
      void loadMcpData(false);
    }
  }, [activeTab]);

  const startNewProfile = () => {
    setCreating(true);
    setName('');
    setProviderType('ollama');
    setProviderConnectionId(null);
    setAvailableToMembers(false);
    setModel('');
    setVoiceName('');
    setEdgeTtsVoice('');
    setWhisperSttEnabled(false);
    setLocalServiceUrl('http://127.0.0.1:11434');
    setSystemPrompt('You are Lulu, a concise and capable AI assistant.');
    setUpstreamModels([]);
    setModelsSource(null);
    setModelsError(null);
    setSaveError(null);
    setSaveMessage(null);
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    setSaveMessage(null);
    try {
      const payload = {
        name: name.trim(),
        providerType,
        providerConnectionId,
        availableToMembers,
        model: model.trim(),
        voiceName: voiceName.trim(),
        edgeTtsVoice,
        whisperSttEnabled:providerType!=='gemini_live'&&whisperSttEnabled,
        localServiceUrl: localServiceUrl.trim(),
        systemPrompt,
      };
      if (creating) {
        const created = await createProfile(payload);
        const next = [...profiles, created];
        setCreating(false);
        setSelectedId(created.id);
        onProfilesChanged(next, created.id);
        setSaveMessage('Profile created and saved to server.');
      } else if (selectedProfile) {
        const updated = await updateProfile(selectedProfile.id, payload);
        const next = profiles.map((p) => (p.id === updated.id ? updated : p));
        onProfilesChanged(next);
        setSaveMessage('Profile updated.');
      }
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteProfile = async () => {
    if (!selectedProfile || creating) return;
    setSaving(true);
    setSaveError(null);
    try {
      await deleteProfile(selectedProfile.id);
      const next = profiles.filter((p) => p.id !== selectedProfile.id);
      setSelectedId(next[0]?.id ?? '');
      onProfilesChanged(next, next[0]?.id);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleFetchModels = async () => {
    if (!selectedProfile || creating || selectedProfile.providerType!==providerType || selectedProfile.localServiceUrl!==localServiceUrl.trim() || (selectedProfile.providerConnectionId??null)!==providerConnectionId) {
      setModelsError('Save the selected provider connection on this profile before fetching live models.');
      return;
    }
    setFetchingModels(true);
    setModelsError(null);
    setUpstreamModels([]);
    setModelsSource(null);
    try {
      const res = await fetchUpstreamModels(selectedProfile.id);
      setUpstreamModels(res.models);
      setModelsSource(res.endpoint || res.source);
    } catch (err) {
      setModelsError(err instanceof Error ? err.message : String(err));
    } finally {
      setFetchingModels(false);
    }
  };

  const handleFetchVoices = async () => {
    if(providerConnectionId&&(!selectedProfile||creating||selectedProfile.providerConnectionId!==providerConnectionId||selectedProfile.providerType!==providerType)){setVoicesError('Save this profile before fetching its connection voices.');return;}
    setFetchingVoices(true);
    setVoicesError(null);
    try {
      const list = await fetchVoices(providerConnectionId?selectedProfile?.id:undefined);
      setVoices(list);
    } catch (err) {
      setVoicesError(err instanceof Error ? err.message : String(err));
    } finally {
      setFetchingVoices(false);
    }
  };

  const handleAddMcpServer = async (e: React.FormEvent) => {
    e.preventDefault();
    setMcpFormError(null);
    setMcpSaving(true);
    try {
      const parsedArgs =
        mcpTransport === 'stdio'
          ? mcpArgsText
              .trim()
              .split(/\s+/)
              .filter(Boolean)
          : undefined;
      const parsedEnvAllowlist =
        mcpTransport === 'stdio'
          ? mcpEnvAllowlistText
              .split(/[\s,]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      await createMcpServer({
        name: mcpName.trim(),
        transport: mcpTransport,
        command: mcpTransport === 'stdio' ? mcpCommand.trim() : undefined,
        args: parsedArgs,
        envAllowlist: parsedEnvAllowlist,
        url: mcpTransport === 'http' ? mcpUrl.trim() : undefined,
        enabled: true,
      });
      setMcpName('');
      setMcpArgsText('');
      setMcpEnvAllowlistText('');
      setMcpUrl('');
      setShowAddMcp(false);
      await loadMcpData(false);
    } catch (err) {
      setMcpFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpSaving(false);
    }
  };

  const handleReconnectMcp = async (id: string) => {
    setBusyServerId(id);
    try {
      await reconnectMcpServer(id);
      await loadMcpData(false);
    } catch (err) {
      setMcpLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyServerId(null);
    }
  };

  const handleToggleMcpEnabled = async (id: string, currentlyEnabled: boolean) => {
    setBusyServerId(id);
    try {
      await updateMcpServer(id, { enabled: !currentlyEnabled });
      await loadMcpData(false);
    } catch (err) {
      setMcpLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyServerId(null);
    }
  };

  const handleDeleteMcp = async (id: string) => {
    setBusyServerId(id);
    try {
      await deleteMcpServer(id);
      await loadMcpData(false);
    } catch (err) {
      setMcpLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyServerId(null);
    }
  };

  const filteredTools = mcpSnapshot.tools.filter((t) => {
    const q = mcpSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      t.name.toLowerCase().includes(q) ||
      t.serverName.toLowerCase().includes(q) ||
      t.description.toLowerCase().includes(q)
    );
  });

  const tabs: Array<{ id: SettingsTab; label: string; icon: typeof SlidersHorizontal }> = [
    { id: 'profiles', label: 'Model Profiles', icon: SlidersHorizontal },
    { id: 'mcp', label: 'MCP Tool Connector', icon: Plug },
    { id: 'shield', label: 'Shield & Security', icon: ShieldCheck },
    { id: 'appearance', label: 'Appearance', icon: Palette },
  ];

  const inputClass =
    'w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-input)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-subtle)] focus:border-[var(--accent-border)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-ring)]';
  const monoInputClass =
    'w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-input)] px-3 py-2 text-sm font-mono text-[var(--text-primary)] placeholder:text-[var(--text-subtle)] focus:border-[var(--accent-border)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-ring)]';
  const monoSmInputClass =
    'w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-input)] px-3 py-2 text-xs font-mono text-[var(--text-primary)] placeholder:text-[var(--text-subtle)] disabled:opacity-50 focus:border-[var(--accent-border)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-ring)]';

  return (
    <div className="h-full overflow-y-auto px-6 py-8">
      <div className="mx-auto max-w-5xl space-y-7">
        {/* Header + Segmented Section Navigation */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--border-subtle)] pb-5">
          <div className="flex items-center gap-3.5 min-w-0">
            <LuluEmblem size="md" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-2">
                <h1 className="text-xl font-semibold tracking-tight text-[var(--text-primary)]">
                  Administrator Settings
                </h1>
                {username && (
                  <span className="font-mono text-xs text-[var(--text-subtle)] truncate">
                    {username}
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                Configure model profiles, live MCP tool servers, Shield policies, and surface appearance.
              </p>
            </div>
          </div>

          <div className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-1">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {setActiveTab(tab.id);onTabChanged?.(tab.id);}}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] ${
                    active
                      ? 'bg-[var(--bg-surface-active)] text-[var(--text-primary)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon
                    className={`h-3.5 w-3.5 ${
                      active ? 'text-[var(--accent-text)]' : 'text-[var(--text-subtle)]'
                    }`}
                  />
                  <span>{tab.label}</span><CapabilityLabel level={tab.id==='appearance'?'user':'admin'}/>
                </button>
              );
            })}
          </div>
        </div>

        {isAdmin&&activeTab==='profiles'&&<div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5"><ModelProvidersPanel onConnectionsChanged={()=>setProviderRevision(v=>v+1)}/></div>}
        {/* TAB 1: MODEL PROFILES */}
        {isAdmin&&activeTab === 'profiles' && (
          <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Left profile list */}
            <div className="lg:col-span-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-[var(--text-secondary)]">Profiles</h2>
                <button
                  type="button"
                  onClick={startNewProfile}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] transition-colors whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  New profile
                </button>
              </div>

              <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] overflow-hidden">
                {profiles.map((p) => {
                  const isSelected = !creating && p.id === selectedProfile?.id;
                  const isActiveInChat = p.id === activeProfileId;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        setCreating(false);
                        setSelectedId(p.id);
                      }}
                      className={`w-full px-3.5 py-3 text-left transition-colors ${
                        isSelected
                          ? 'bg-[var(--bg-surface-active)]'
                          : 'hover:bg-[var(--bg-surface-hover)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-medium text-[var(--text-primary)]">
                          {p.name}
                        </span>
                        <span className="text-[10px] text-[var(--text-muted)] shrink-0">{p.availableToMembers?'Shared':'Private'}</span>
                        {isActiveInChat && (
                          <span className="text-[11px] font-medium text-[var(--accent-text)] shrink-0">
                            Active
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-subtle)]">
                        {p.providerType} · {p.model || 'unset'}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Right profile editor */}
            <form
              onSubmit={(e) => void handleSaveProfile(e)}
              className="lg:col-span-8 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 space-y-5"
            >
              <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3.5">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    {creating ? 'Create Model Profile' : selectedProfile?.name || 'Edit Profile'}
                  </h3>
                  <p className="text-xs text-[var(--text-subtle)] mt-0.5">
                    Use a named connection above, or keep an existing server route. Credentials stay on the server.
                  </p>
                </div>
                {!creating && selectedProfile && (
                  <button
                    type="button"
                    disabled={saving || profiles.length <= 1}
                    onClick={() => void handleDeleteProfile()}
                    title="Delete profile"
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-default)] px-2.5 py-1.5 text-xs text-[var(--text-muted)] hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-700 dark:hover:text-red-300 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete
                  </button>
                )}
              </div>

              {saveError && (
                <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-800 dark:text-red-200 flex items-center gap-2">
                  <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 shrink-0" />
                  <span>{saveError}</span>
                </div>
              )}

              {saveMessage && (
                <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>{saveMessage}</span>
                </div>
              )}

              <ProviderConnectionPicker revision={providerRevision} providerType={providerType} endpoint={localServiceUrl} connectionId={providerConnectionId} disabled={saving} onSelect={(type,url,id,modelIds)=>{const changed=type!==providerType||url!==localServiceUrl||id!==providerConnectionId;setProviderType(type);setLocalServiceUrl(url);setProviderConnectionId(id);if(changed)setAvailableToMembers(false);if(changed){setModel('');setVoiceName('');setVoices([]);setVoicesError(null);}setUpstreamModels((modelIds??[]).map(id=>({id,name:id})));setModelsSource(modelIds?.length?'last connection test':null);setModelsError(null);}}/>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-[var(--text-muted)] mb-1.5">
                    Profile Name
                  </label>
                  <input
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Local Ollama"
                    className={inputClass}
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-[var(--text-muted)] mb-1.5">
                    Provider Type
                  </label>
                  <select
                    value={providerType}
                    onChange={(e) => {setProviderType(e.target.value as ProviderType);setProviderConnectionId(null);setAvailableToMembers(false);setUpstreamModels([]);setModelsSource(null);setModel('');setVoices([]);setVoiceName('');}}
                    className={inputClass}
                  >
                    {PROVIDER_TYPES.map((pt) => (
                      <option key={pt.id} value={pt.id}>
                        {pt.label} ({pt.id})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <p className="text-xs text-[var(--text-subtle)] -mt-2">
                {PROVIDER_TYPES.find((p) => p.id === providerType)?.hint}
              </p>

              {/* Local Service URL */}
              <div>
                <label className="block text-xs font-medium text-[var(--text-muted)] mb-1.5">
                  Local Service URL{' '}
                  <span className="text-[var(--text-subtle)] font-normal">
                    {providerType === 'ollama' || providerType === 'openai_compatible'
                      ? '(required)'
                      : '(leave empty for direct Gemini API / Live)'}
                  </span>
                </label>
                <input
                  value={localServiceUrl}
                  onChange={(e) => {setLocalServiceUrl(e.target.value);setProviderConnectionId(null);setAvailableToMembers(false);setUpstreamModels([]);setModelsSource(null);setModel('');setVoices([]);setVoiceName('');}}
                  placeholder={
                    providerType === 'ollama'
                      ? 'http://127.0.0.1:11434'
                      : providerType === 'openai_compatible'
                        ? 'http://127.0.0.1:8000/v1'
                        : 'Optional custom live bridge URL'
                  }
                  className={monoInputClass}
                />
              </div>

              {/* Model + Live upstream Fetch */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-[var(--text-muted)]">Model</label>
                  <button
                    type="button"
                    disabled={fetchingModels || creating}
                    onClick={() => void handleFetchModels()}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--accent-text)] hover:opacity-80 disabled:opacity-40 transition-opacity"
                  >
                    <RefreshCw className={`h-3 w-3 ${fetchingModels ? 'animate-spin' : ''}`} />
                    {fetchingModels ? 'Fetching live models...' : 'Fetch live models'}
                  </button>
                </div>

                <input
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={
                    providerType === 'gemini_api'
                      ? 'gemini-helium'
                      : providerType === 'gemini_live'
                        ? 'gemini-4-live'
                        : 'Fetch live models or type exact model tag'
                  }
                  className={monoInputClass}
                />

                {modelsError && (
                  <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 font-mono text-xs text-red-700 dark:text-red-300 whitespace-pre-wrap break-words">
                    Failed to fetch models: {modelsError}
                  </div>
                )}

                {upstreamModels.length > 0 && (
                  <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-input)] p-2">
                    <div className="px-2 pb-1.5 text-[11px] text-[var(--text-subtle)] font-mono">
                      {upstreamModels.length} live models from {modelsSource}
                    </div>
                    <div className="max-h-40 overflow-y-auto divide-y divide-[var(--border-subtle)]">
                      {upstreamModels.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => setModel(m.id)}
                          className={`flex w-full items-center justify-between gap-2 px-2 py-1.5 text-left text-xs transition-colors ${
                            model === m.id
                              ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)]'
                          }`}
                        >
                          <span className="font-mono truncate">{m.id}</span>
                          {m.details && (
                            <span className="text-[11px] text-[var(--text-subtle)] truncate max-w-[180px]">
                              {m.details}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Voice Name */}
              {providerType==='gemini_live'?<div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-[var(--text-muted)]">
                    Voice Name{' '}
                    <span className="text-[var(--text-subtle)] font-normal">(for Gemini Live)</span>
                  </label>
                  {providerType === 'gemini_live' && (
                    <button
                      type="button"
                      disabled={fetchingVoices}
                      onClick={() => void handleFetchVoices()}
                      className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--accent-text)] hover:opacity-80 disabled:opacity-40 transition-opacity"
                    >
                      <RefreshCw className={`h-3 w-3 ${fetchingVoices ? 'animate-spin' : ''}`} />
                      {fetchingVoices ? 'Fetching voices...' : 'Fetch live voices'}
                    </button>
                  )}
                </div>
                <input
                  value={voiceName}
                  onChange={(e) => setVoiceName(e.target.value)}
                  placeholder="Zephyr"
                  className={inputClass}
                />
                {voicesError && (
                  <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 font-mono text-xs text-red-700 dark:text-red-300">
                    Failed to fetch voices: {voicesError}
                  </div>
                )}
                {voices.length > 0 && (
                  <div className="max-h-36 overflow-y-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-input)] p-1.5 divide-y divide-[var(--border-subtle)]">
                    {voices.map((v) => (
                      <button
                        key={v.id}
                        type="button"
                        onClick={() => setVoiceName(v.id)}
                        className={`flex w-full items-center justify-between gap-2 px-2 py-1.5 text-left text-xs ${
                          voiceName === v.id
                            ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)]'
                        }`}
                      >
                        <span className="font-medium">{v.displayName}</span>
                        <span className="text-[11px] text-[var(--text-subtle)]">
                          {[v.gender, v.languageCode].filter(Boolean).join(' · ')}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>:<div className="space-y-2">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-[var(--text-muted)]">Speech-to-text</label>
                  <select className={inputClass} value={whisperSttEnabled?'whisper':'off'} onChange={e=>setWhisperSttEnabled(e.target.value==='whisper')}>
                    <option value="off">Off</option>
                    {(whisperReady||whisperSttEnabled)&&<option value="whisper">Whisper multilingual · local{!whisperReady?' (unavailable)':''}</option>}
                  </select>
                  {!whisperReady&&<p className="text-xs text-[var(--text-muted)]">Local Whisper is not connected.</p>}
                </div>
                <label className="text-xs font-medium text-[var(--text-muted)]">Text-to-speech · Edge TTS (online)</label>
                {edgeVoices.length>0?<select className={inputClass} value={edgeTtsVoice} onChange={e=>setEdgeTtsVoice(e.target.value)}>
                  <option value="">Off</option>
                  {edgeTtsVoice&&!edgeVoices.some(v=>v.name===edgeTtsVoice)&&<option value={edgeTtsVoice}>Previously selected (unavailable)</option>}
                  {edgeVoices.map(v=><option key={v.name} value={v.name}>{v.name} · {v.language} · {v.gender}</option>)}
                </select>:<div className="flex items-center justify-between gap-2"><p className="text-xs text-[var(--text-muted)]">{edgeStatus}</p>{edgeTtsVoice&&<button type="button" className="text-xs text-[var(--accent-text)]" onClick={()=>setEdgeTtsVoice('')}>Turn off Edge TTS</button>}</div>}
                <p className="text-xs text-[var(--text-muted)]">Read aloud sends only the selected reply text to the configured online Edge provider. Starting a voice session sends your microphone turn to local Whisper and reads completed replies through the selected Edge voice. Your language model stays unchanged.</p>
              </div>}

              <label className="flex items-start gap-2 rounded-lg border border-[var(--border-subtle)] p-3 text-xs text-[var(--text-muted)]">
                <input type="checkbox" checked={availableToMembers} disabled={!providerConnectionId} onChange={e=>setAvailableToMembers(e.target.checked)} className="mt-0.5 shrink-0"/>
                <span><strong className="text-[var(--text-primary)]">Available to members</strong><br/>Members can use this model profile for chat. They cannot manage its connection, credentials, or tools. Uncheck to stop sharing. {!providerConnectionId?'Select a named managed provider connection before sharing.':''}</span>
              </label>
              {/* System Prompt */}
              <div>
                <label className="block text-xs font-medium text-[var(--text-muted)] mb-1.5">
                  System Prompt
                </label>
                <textarea
                  rows={4}
                  value={systemPrompt}
                  onChange={(e) => setSystemPrompt(e.target.value)}
                  placeholder="Instructions sent as system_instruction / system message..."
                  className={`${inputClass} leading-relaxed`}
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--border-subtle)]">
                {creating && (
                  <button
                    type="button"
                    onClick={() => setCreating(false)}
                    className="rounded-lg px-3 py-2 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    Cancel
                  </button>
                )}
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                >
                  {saving ? 'Saving...' : creating ? 'Create profile' : 'Save changes'}
                </button>
              </div>
            </form>
          </section>
        )}

        {/* TAB 2: MCP TOOL CONNECTOR */}
        {isAdmin&&activeTab === 'mcp' && (
          <section className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-[var(--text-primary)]">
                  MCP Tool Connector
                </h2>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  Connect stdio or Streamable HTTP MCP servers to expose live tools to chat and Live sessions.
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={mcpRefreshing}
                  onClick={() => void loadMcpData(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${mcpRefreshing ? 'animate-spin' : ''}`} />
                  Refresh live tools
                </button>
                <button
                  type="button"
                  onClick={() => setShowAddMcp((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] transition-colors whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Connect server
                </button>
              </div>
            </div>

            {mcpLoadError && (
              <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-3 text-xs text-red-800 dark:text-red-200 flex items-start gap-2">
                <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                <div>
                  <div className="font-medium">Failed to query /api/tools</div>
                  <div className="mt-0.5 font-mono text-red-700 dark:text-red-300/90">
                    {mcpLoadError}
                  </div>
                </div>
              </div>
            )}

            {showAddMcp && (
              <form
                onSubmit={(e) => void handleAddMcpServer(e)}
                className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 space-y-4"
              >
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">Add MCP Server</h3>

                {mcpFormError && (
                  <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                    {mcpFormError}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-[var(--text-muted)] mb-1.5">
                      Server Name
                    </label>
                    <input
                      required
                      value={mcpName}
                      onChange={(e) => setMcpName(e.target.value)}
                      placeholder="Local Filesystem MCP"
                      className={inputClass}
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-[var(--text-muted)] mb-1.5">
                      Transport
                    </label>
                    <div className="flex rounded-lg border border-[var(--border-default)] bg-[var(--bg-input)] p-1">
                      <button
                        type="button"
                        onClick={() => setMcpTransport('stdio')}
                        className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
                          mcpTransport === 'stdio'
                            ? 'bg-[var(--bg-surface-active)] text-[var(--text-primary)]'
                            : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        Stdio process
                      </button>
                      <button
                        type="button"
                        onClick={() => setMcpTransport('http')}
                        className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
                          mcpTransport === 'http'
                            ? 'bg-[var(--bg-surface-active)] text-[var(--text-primary)]'
                            : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        Streamable HTTP
                      </button>
                    </div>
                  </div>
                </div>

                {mcpTransport === 'stdio' ? (
                  <div className="space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div>
                        <label className="block text-xs font-medium text-[var(--text-muted)] mb-1.5">
                          Executable
                        </label>
                        <input
                          required
                          value={mcpCommand}
                          onChange={(e) => setMcpCommand(e.target.value)}
                          placeholder="npx"
                          className={monoInputClass}
                        />
                      </div>
                      <div className="sm:col-span-2">
                        <label className="block text-xs font-medium text-[var(--text-muted)] mb-1.5">
                          Arguments (space-separated)
                        </label>
                        <input
                          value={mcpArgsText}
                          onChange={(e) => setMcpArgsText(e.target.value)}
                          placeholder="-y @modelcontextprotocol/server-filesystem /workspace"
                          className={monoInputClass}
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-[var(--text-muted)] mb-1.5">
                        Allowed Environment Variables (optional, comma-separated)
                      </label>
                      <input
                        value={mcpEnvAllowlistText}
                        onChange={(e) => setMcpEnvAllowlistText(e.target.value)}
                        placeholder="e.g. LOG_LEVEL, MCP_WORKSPACE (API keys and secrets are always stripped)"
                        className={monoInputClass}
                      />
                    </div>
                  </div>
                ) : (
                  <div>
                    <label className="block text-xs font-medium text-[var(--text-muted)] mb-1.5">
                      MCP HTTP Endpoint URL
                    </label>
                    <input
                      required
                      type="url"
                      value={mcpUrl}
                      onChange={(e) => setMcpUrl(e.target.value)}
                      placeholder="http://127.0.0.1:8080/mcp"
                      className={monoInputClass}
                    />
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setShowAddMcp(false)}
                    className="rounded-lg px-3 py-1.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={mcpSaving}
                    className="rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                  >
                    {mcpSaving ? 'Connecting...' : 'Save & Connect'}
                  </button>
                </div>
              </form>
            )}

            {/* Configured Servers */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-[var(--text-secondary)]">
                  Configured Servers
                </h3>
                <span className="text-xs text-[var(--text-subtle)] font-mono tabular-nums">
                  {mcpSnapshot.servers.length} configured · {mcpSnapshot.tools.length} tools
                </span>
              </div>

              {mcpLoading ? (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 text-xs text-[var(--text-subtle)]">
                  Querying MCP Tool Connector...
                </div>
              ) : mcpSnapshot.servers.length === 0 ? (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center">
                  <Server className="mx-auto h-6 w-6 text-[var(--text-subtle)] mb-2" />
                  <p className="text-sm text-[var(--text-secondary)]">No MCP servers configured</p>
                  <p className="mt-1 text-xs text-[var(--text-subtle)] max-w-md mx-auto">
                    Connect a stdio process or Streamable HTTP MCP endpoint above. Zero mock servers or placeholder tools are loaded.
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]">
                  {mcpSnapshot.servers.map((srv) => {
                    const cfg = mcpConfigs.find((c) => c.id === srv.id);
                    const busy = busyServerId === srv.id;
                    return (
                      <div key={srv.id} className="p-4 space-y-2">
                        <div className="flex items-center justify-between gap-3">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2 text-sm">
                              <span className="font-medium text-[var(--text-primary)]">
                                {srv.name}
                              </span>
                              <span className="text-[var(--text-subtle)]" aria-hidden="true">
                                ·
                              </span>
                              <span className="font-mono text-xs text-[var(--text-muted)]">
                                {srv.transport}
                              </span>
                              <span className="text-[var(--text-subtle)]" aria-hidden="true">
                                ·
                              </span>
                              {srv.status === 'connected' ? (
                                <span className="inline-flex items-center gap-1 text-xs text-emerald-700 dark:text-emerald-400">
                                  <CheckCircle2 className="h-3.5 w-3.5" />
                                  Connected ({srv.toolCount} tools)
                                </span>
                              ) : srv.status === 'failed' ? (
                                <span className="inline-flex items-center gap-1 text-xs text-red-700 dark:text-red-400">
                                  <XCircle className="h-3.5 w-3.5" />
                                  Failed
                                </span>
                              ) : (
                                <span className="text-xs text-[var(--text-subtle)]">
                                  Disconnected
                                </span>
                              )}
                            </div>
                            {cfg && (
                              <div className="mt-1 font-mono text-xs text-[var(--text-subtle)] truncate">
                                {cfg.transport === 'stdio'
                                  ? `${cfg.command ?? ''} ${(cfg.args ?? []).join(' ')}`.trim()
                                  : cfg.url}
                              </div>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleToggleMcpEnabled(srv.id, srv.enabled)}
                              className="rounded-lg border border-[var(--border-default)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50 transition-colors"
                            >
                              {srv.enabled ? 'Disable' : 'Enable'}
                            </button>
                            <button
                              type="button"
                              disabled={busy || !srv.enabled}
                              onClick={() => void handleReconnectMcp(srv.id)}
                              className="rounded-lg border border-[var(--border-default)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-40 transition-colors"
                            >
                              {busy ? 'Working...' : 'Reconnect'}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleDeleteMcp(srv.id)}
                              aria-label={`Remove ${srv.name}`}
                              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-subtle)] hover:bg-[var(--bg-surface-hover)] hover:text-red-600 dark:hover:text-red-400 transition-colors"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        {srv.error && (
                          <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 font-mono text-xs text-red-800 dark:text-red-300 whitespace-pre-wrap break-words">
                            {srv.error}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Built-in Server Tools & Allowlist Policies */}
            <div className="space-y-3 border-t border-[var(--border-subtle)] pt-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    Built-in Server Tools
                  </h3>
                  <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                    Real server-side sandbox filesystem, scoped process runner, allowlisted HTTP/network checks, and OpenSSH tools gated by Shield policy. Zero browser-side secrets or raw SSH keys.
                  </p>
                </div>
                <span className="text-xs font-mono tabular-nums text-[var(--text-muted)]">
                  {(mcpSnapshot.builtinTools ?? []).length} built-in tools active
                </span>
              </div>

              {mcpSnapshot.builtinRuntime && (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-1">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                      <FolderLock className="h-3.5 w-3.5 text-[var(--accent-text)] shrink-0" />
                      <span>Sandbox Root</span>
                    </div>
                    <div className="font-mono text-[11px] text-[var(--text-muted)] break-all">
                      {mcpSnapshot.builtinRuntime.effectiveSandboxRoot}
                    </div>
                    <div className="text-[11px] text-[var(--text-subtle)]">
                      {mcpSnapshot.builtinRuntime.sandboxRootFromEnv
                        ? 'Locked by SANDBOX_ROOT env'
                        : 'Symlink & realpath contained'}
                      {' · '}
                      {mcpSnapshot.builtinRuntime.rgBinaryAvailable
                        ? 'rg binary ready'
                        : 'Node search fallback'}
                      {mcpSnapshot.builtinRuntime.workerReadOnlyRootfs
                        ? ' · Read-only rootfs & caps dropped'
                        : mcpSnapshot.builtinRuntime.workerIsolationStrategy
                          ? ` · ${mcpSnapshot.builtinRuntime.workerIsolationStrategy}`
                          : ''}
                    </div>
                  </div>

                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-1">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                      <Globe className="h-3.5 w-3.5 text-[var(--accent-text)] shrink-0" />
                      <span>Network &amp; HTTP Allowlist</span>
                    </div>
                    <div className="font-mono text-[11px] text-[var(--text-muted)] truncate">
                      {mcpSnapshot.builtinRuntime.effectiveNetAllowlist.length > 0
                        ? mcpSnapshot.builtinRuntime.effectiveNetAllowlist.join(', ')
                        : 'Empty (net_check & http_request blocked)'}
                    </div>
                    <div className="text-[11px] text-[var(--text-subtle)]">
                      Fail-closed TCP/HTTP allowlist · metadata IPs blocked
                    </div>
                  </div>

                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-1">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                      <KeyRound className="h-3.5 w-3.5 text-[var(--accent-text)] shrink-0" />
                      <span>Server-Side OpenSSH</span>
                    </div>
                    <div className="font-mono text-[11px] text-[var(--text-muted)] truncate">
                      {mcpSnapshot.builtinRuntime.effectiveSshAllowlist.length > 0
                        ? mcpSnapshot.builtinRuntime.effectiveSshAllowlist.join(', ')
                        : 'Empty (all ssh_exec calls blocked)'}
                    </div>
                    <div className="text-[11px] text-[var(--text-subtle)]">
                      {mcpSnapshot.builtinRuntime.sshBinaryAvailable
                        ? 'ssh binary ready'
                        : 'ssh binary not installed on host'}
                      {mcpSnapshot.builtinRuntime.sshConfigPathSet ? ' · SSH_CONFIG_PATH set' : ''}
                      {mcpSnapshot.builtinRuntime.sshIdentityFileSet ? ' · SSH_IDENTITY_FILE set' : ''}
                    </div>
                  </div>
                </div>
              )}

              <form
                onSubmit={(e) => void handleSaveBuiltinPolicy(e)}
                className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-4 space-y-4"
              >
                {builtinError && (
                  <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-800 dark:text-red-200 flex items-center gap-2">
                    <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 shrink-0" />
                    <span>{builtinError}</span>
                  </div>
                )}
                {builtinMessage && (
                  <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <span>{builtinMessage}</span>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-medium text-[var(--text-muted)] mb-1.5">
                    SANDBOX_ROOT Directory Override{' '}
                    <span className="font-normal text-[var(--text-subtle)]">
                      {mcpSnapshot.builtinRuntime?.sandboxRootFromEnv
                        ? '(overridden by server SANDBOX_ROOT env var)'
                        : '(leave empty to use default ./sandbox)'}
                    </span>
                  </label>
                  <input
                    value={sandboxRootInput}
                    disabled={Boolean(mcpSnapshot.builtinRuntime?.sandboxRootFromEnv)}
                    onChange={(e) => setSandboxRootInput(e.target.value)}
                    placeholder={mcpSnapshot.builtinRuntime?.effectiveSandboxRoot || './sandbox'}
                    className={monoSmInputClass}
                  />
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-[var(--text-muted)] mb-1.5">
                      net_check &amp; http_request Host / CIDR Allowlist
                    </label>
                    <input
                      value={netAllowlistInput}
                      onChange={(e) => setNetAllowlistInput(e.target.value)}
                      placeholder="127.0.0.1, example.com, 10.0.0.0/24"
                      className={monoSmInputClass}
                    />
                    <p className="mt-1 text-[11px] text-[var(--text-subtle)]">
                      Comma-separated hosts, wildcards (*.example.com), IPs, or IPv4 CIDRs merged with NET_CHECK_ALLOWLIST.
                    </p>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-[var(--text-muted)] mb-1.5">
                      ssh_exec Target Allowlist (Host Aliases Only)
                    </label>
                    <input
                      value={sshAllowlistInput}
                      onChange={(e) => setSshAllowlistInput(e.target.value)}
                      placeholder="prod-bastion, ops@10.0.1.5"
                      className={monoSmInputClass}
                    />
                    <p className="mt-1 text-[11px] text-[var(--text-subtle)]">
                      Uses host-stored ~/.ssh keys or SSH_IDENTITY_FILE on the server. Raw SSH keys are never accepted in the UI.
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[var(--border-subtle)]">
                  <button
                    type="button"
                    onClick={() => setShowBuiltinSchemas((v) => !v)}
                    className="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
                  >
                    {showBuiltinSchemas ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {showBuiltinSchemas
                        ? 'Hide built-in tool schemas'
                        : 'Inspect built-in tool schemas'}
                    </span>
                  </button>

                  <button
                    type="submit"
                    disabled={builtinSaving}
                    className="rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
                  >
                    {builtinSaving ? 'Saving policy...' : 'Save built-in policy'}
                  </button>
                </div>
              </form>

              {showBuiltinSchemas && (mcpSnapshot.builtinTools ?? []).length > 0 && (
                <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]">
                  {(mcpSnapshot.builtinTools ?? []).map((tool) => {
                    const key = `builtin:${tool.qualifiedName}`;
                    const open = Boolean(expandedTool[key]);
                    return (
                      <div key={key}>
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedTool((prev) => ({ ...prev, [key]: !prev[key] }))
                          }
                          className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left hover:bg-[var(--bg-surface-hover)] transition-colors"
                        >
                          <div className="min-w-0 flex items-center gap-2.5">
                            {open ? (
                              <ChevronDown className="h-3.5 w-3.5 text-[var(--text-subtle)] shrink-0" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 text-[var(--text-subtle)] shrink-0" />
                            )}
                            <Terminal className="h-3.5 w-3.5 text-[var(--accent-text)] shrink-0" />
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2 text-xs">
                                <span className="font-mono font-medium text-[var(--text-primary)]">
                                  {tool.name}
                                </span>
                                <span className="text-[var(--text-subtle)]" aria-hidden="true">
                                  ·
                                </span>
                                <span
                                  className={
                                    tool.riskLevel === 'read_only'
                                      ? 'text-emerald-700 dark:text-emerald-400'
                                      : 'text-amber-700 dark:text-amber-300'
                                  }
                                >
                                  {tool.riskLevel}
                                </span>
                              </div>
                              <p className="mt-0.5 text-xs text-[var(--text-subtle)] truncate max-w-2xl">
                                {tool.description}
                              </p>
                            </div>
                          </div>
                        </button>
                        {open && (
                          <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-card-body)] px-4 py-3">
                            <div className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                              Input Schema
                            </div>
                            <pre className="max-h-56 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 text-xs font-mono text-[var(--text-secondary)]">
                              {JSON.stringify(tool.inputSchema, null, 2)}
                            </pre>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Discovered Live Tools */}
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="text-xs font-semibold text-[var(--text-secondary)]">
                  Discovered Tools
                </h3>
                <div className="relative w-full sm:w-64">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-subtle)]" />
                  <input
                    value={mcpSearch}
                    onChange={(e) => setMcpSearch(e.target.value)}
                    placeholder="Filter discovered tools..."
                    className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] pl-8 pr-3 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-subtle)] focus:border-[var(--accent-border)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-ring)]"
                  />
                </div>
              </div>

              {filteredTools.length === 0 ? (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-6 text-xs text-[var(--text-subtle)]">
                  {mcpSnapshot.tools.length === 0
                    ? 'No live tools discovered yet. Connect an MCP server above to expose real tools to chat and Live sessions.'
                    : 'No tools match your search filter.'}
                </div>
              ) : (
                <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]">
                  {filteredTools.map((tool) => {
                    const open = Boolean(expandedTool[tool.qualifiedName]);
                    return (
                      <div key={tool.qualifiedName}>
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedTool((prev) => ({
                              ...prev,
                              [tool.qualifiedName]: !prev[tool.qualifiedName],
                            }))
                          }
                          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-[var(--bg-surface-hover)] transition-colors"
                        >
                          <div className="min-w-0 flex items-center gap-2.5">
                            {open ? (
                              <ChevronDown className="h-3.5 w-3.5 text-[var(--text-subtle)] shrink-0" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 text-[var(--text-subtle)] shrink-0" />
                            )}
                            <Terminal className="h-3.5 w-3.5 text-[var(--accent-text)] shrink-0" />
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2 text-xs">
                                <span className="font-mono font-medium text-[var(--text-primary)]">
                                  {tool.name}
                                </span>
                                <span className="text-[var(--text-subtle)]" aria-hidden="true">
                                  ·
                                </span>
                                <span className="text-[var(--text-muted)]">{tool.serverName}</span>
                                <span className="text-[var(--text-subtle)]" aria-hidden="true">
                                  ·
                                </span>
                                <span
                                  className={
                                    tool.riskLevel === 'read_only'
                                      ? 'text-emerald-700 dark:text-emerald-400'
                                      : 'text-amber-700 dark:text-amber-300'
                                  }
                                >
                                  {tool.riskLevel}
                                </span>
                              </div>
                              {tool.description && (
                                <p className="mt-0.5 text-xs text-[var(--text-subtle)] truncate max-w-2xl">
                                  {tool.description}
                                </p>
                              )}
                            </div>
                          </div>
                        </button>
                        {open && (
                          <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-card-body)] px-4 py-3">
                            <div className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                              Input Schema
                            </div>
                            <pre className="max-h-56 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 text-xs font-mono text-[var(--text-secondary)]">
                              {JSON.stringify(tool.inputSchema, null, 2)}
                            </pre>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        )}

        {/* TAB 3: SHIELD & SECURITY */}
        {isAdmin&&activeTab === 'shield' && (
          <section className="space-y-8">
            <div className="space-y-4">
              <div>
                <h2 className="text-base font-semibold text-[var(--text-primary)]">
                  Shield Execution Policy
                </h2>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  Enforced on the backend before every built-in tool, MCP tool call, SSH execution, or gated network action.
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                {(
                  [
                    {
                      id: 'ask' as ShieldTier,
                      label: 'Ask for approval',
                      icon: Shield,
                      desc: 'Require explicit approval via /api/tools/approve before any file write, shell/MCP call, or network action.',
                    },
                    {
                      id: 'approve_for_me' as ShieldTier,
                      label: 'Approve for me (default)',
                      icon: ShieldCheck,
                      desc: 'Allow read-only calls automatically; prompt before mutating, destructive, or external calls.',
                    },
                    {
                      id: 'full_access' as ShieldTier,
                      label: 'Full access',
                      icon: ShieldAlert,
                      desc: 'Auto-approve Tier 1 & Tier 2 tools within sandbox and allowlist bounds; Tier 3 actions (process, SSH, delete, mutating HTTP) still require explicit owner approval.',
                    },
                  ] as const
                ).map((item) => {
                  const Icon = item.icon;
                  const selected = shieldTier === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onChangeShieldTier(item.id)}
                      className={`flex flex-col items-start rounded-xl border p-4 text-left transition-colors ${
                        selected
                          ? item.id === 'full_access'
                            ? 'border-amber-500/45 bg-amber-500/[0.08]'
                            : 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                          : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:bg-[var(--bg-surface-hover)]'
                      }`}
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-sm font-medium text-[var(--text-primary)]">
                          <Icon
                            className={`h-4 w-4 ${
                              item.id === 'full_access'
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-[var(--accent-text)]'
                            }`}
                          />
                          <span>{item.label}</span>
                        </div>
                        {selected && (
                          <Check
                            className={`h-4 w-4 shrink-0 ${
                              item.id === 'full_access'
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-[var(--accent-text)]'
                            }`}
                          />
                        )}
                      </div>
                      <p className="mt-2 text-xs leading-relaxed text-[var(--text-muted)]">
                        {item.desc}
                      </p>
                      {item.id === 'full_access' && selected && (
                        <div className="mt-2.5 flex items-center gap-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                          Warning state active
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Idle Auto-Logout */}
            <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 space-y-3.5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                    <Clock className="h-4 w-4 text-[var(--accent-text)]" />
                    <span>Idle Auto-Logout</span>
                  </div>
                  <p className="mt-1 text-xs text-[var(--text-muted)]">
                    Automatically lock the session and unmount the workspace after a period of inactivity. Enforced on both client and server.
                  </p>
                </div>
                {savingIdle && (
                  <span className="text-xs text-[var(--text-subtle)]">Saving...</span>
                )}
              </div>

              {idleError && (
                <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-800 dark:text-red-200">
                  {idleError}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {IDLE_TIMEOUT_OPTIONS.map((opt) => {
                  const active = idleTimeoutMinutes === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={savingIdle}
                      onClick={() => {
                        setIdleError(null);
                        setSavingIdle(true);
                        void onChangeIdleTimeout(opt.value)
                          .catch((err) => {
                            setIdleError(err instanceof Error ? err.message : String(err));
                          })
                          .finally(() => setSavingIdle(false));
                      }}
                      className={`rounded-lg border px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                        active
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                          : 'border-[var(--border-default)] bg-[var(--bg-input)] text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Enrolled Account, Session & Wipe Local Cache */}
            <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    Account session <CapabilityLabel level="user"/>
                  </h3>
                  <p className="text-xs text-[var(--text-muted)]">
                    Signed in as{' '}
                    <span className="font-mono text-[var(--text-primary)]">
                      {username || 'Administrator'}
                    </span>
                    . Session persists across browser refreshes via HttpOnly cookies only.
                  </p>
                  {setupNote && (
                    <p className="text-xs text-[var(--text-subtle)]">
                      Enrollment note:{' '}
                      <span className="text-[var(--text-secondary)]">{setupNote}</span>
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={onSignOut}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-input)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors whitespace-nowrap"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    Sign out
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmWipe((v) => !v)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-700 dark:text-red-200 hover:bg-red-500/20 transition-colors whitespace-nowrap"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Clear own history &amp; sign out <CapabilityLabel level="admin"/>
                  </button>
                </div>
              </div>

              {confirmWipe && (
                <div className="rounded-xl border border-red-500/35 bg-red-500/10 p-4 space-y-3">
                  <div className="flex items-start gap-2 text-xs text-red-800 dark:text-red-200">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400 mt-0.5" />
                    <span>
                      This permanently clears only this account's stored conversation history and signs out this session. Other users' conversations and sessions are not affected.
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={wiping}
                      onClick={() => {
                        setWiping(true);
                        void onWipeAndSignOut().finally(() => {
                          setWiping(false);
                          setConfirmWipe(false);
                        });
                      }}
                      className="rounded-lg bg-red-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50 transition-colors"
                    >
                      {wiping ? 'Wiping cache & signing out...' : 'Confirm Wipe & Sign Out'}
                    </button>
                    <button
                      type="button"
                      disabled={wiping}
                      onClick={() => setConfirmWipe(false)}
                      className="rounded-lg px-3 py-1.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Multi-User Accounts (Admin Only) */}
            {isAdmin && (
              <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                      <Users className="h-4 w-4 text-[var(--accent-text)]" />
                      <span>User Accounts &amp; Independent Sessions</span><CapabilityLabel level="admin"/>
                    </div>
                    <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                      Each user signs in with an independent Argon2id password, isolated conversations, owner-bound Shield approvals, and HttpOnly cookie session.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setUserFormError(null);
                      setShowAddUser((v) => !v);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] transition-colors whitespace-nowrap"
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    Add user
                  </button>
                </div>

                {userFormError && (
                  <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                    {userFormError}
                  </div>
                )}

                {showAddUser && (
                  <form
                    onSubmit={(e) => void handleCreateUser(e)}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] p-4 space-y-3"
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-[var(--text-muted)] mb-1">
                          Username or Email
                        </label>
                        <input
                          required
                          value={newUserName}
                          onChange={(e) => setNewUserName(e.target.value)}
                          placeholder="jing"
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-[var(--text-muted)] mb-1">
                          Role
                        </label>
                        <select
                          value={newUserRole}
                          onChange={(e) => setNewUserRole(e.target.value as UserRole)}
                          className={inputClass}
                        >
                          <option value="member">Member (isolated workspace)</option>
                          <option value="admin">Admin (manages users &amp; policies)</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-[var(--text-muted)] mb-1">
                          Password (12+ chars, upper/lower/digit/symbol)
                        </label>
                        <input
                          required
                          type="password"
                          value={newUserPassword}
                          onChange={(e) => setNewUserPassword(e.target.value)}
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-[var(--text-muted)] mb-1">
                          Confirm Password
                        </label>
                        <input
                          required
                          type="password"
                          value={newUserConfirm}
                          onChange={(e) => setNewUserConfirm(e.target.value)}
                          className={inputClass}
                        />
                      </div>
                    </div>
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setShowAddUser(false)}
                        className="rounded-lg px-3 py-1.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={userSaving}
                        className="rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                      >
                        {userSaving ? 'Creating...' : 'Create account'}
                      </button>
                    </div>
                  </form>
                )}

                <div className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)]">
                  {users.map((u) => (
                    <div key={u.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
                      <div className="min-w-0 flex items-center gap-2">
                        <span className="font-mono font-medium text-[var(--text-primary)] truncate">
                          {u.username}
                        </span>
                        <span className="text-[var(--text-subtle)]">·</span>
                        <span className="text-[var(--text-muted)]">{u.role}</span>
                        <span className="text-[var(--text-subtle)]">·</span>
                        <span className="text-[var(--text-subtle)] tabular-nums">
                          {u.activeSessions} active {u.activeSessions === 1 ? 'session' : 'sessions'}
                        </span>
                      </div>
                      {u.username.toLowerCase() !== (username ?? '').toLowerCase() && (
                        <button
                          type="button"
                          onClick={() => void handleDeleteUser(u.username)}
                          aria-label={`Remove user ${u.username}`}
                          className="rounded-md p-1 text-[var(--text-subtle)] hover:bg-[var(--bg-surface-hover)] hover:text-red-600 dark:hover:text-red-400 transition-colors"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  ))}
                  {users.length === 0 && (
                    <div className="px-3.5 py-3 text-xs text-[var(--text-subtle)]">
                      {securityLoading ? 'Loading accounts...' : 'No accounts loaded.'}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Server-Side Audit Attribution */}
            <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    Security Audit Attribution
                  </h3>
                  <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                    Recent server-recorded sign-ins, user changes, Shield approvals, and tool executions.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void loadSecurityAdminData()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] transition-colors"
                >
                  <RefreshCw className={`h-3 w-3 ${securityLoading ? 'animate-spin' : ''}`} />
                  Refresh
                </button>
              </div>

              <div className="max-h-52 overflow-y-auto divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)]">
                {auditEntries.length === 0 ? (
                  <div className="px-3.5 py-3 text-xs text-[var(--text-subtle)]">
                    No audit entries recorded yet.
                  </div>
                ) : (
                  auditEntries.map((ev) => (
                    <div key={ev.id} className="px-3.5 py-2 text-xs space-y-0.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 font-mono">
                          <span className="font-medium text-[var(--text-primary)]">
                            {ev.actorUsername}
                          </span>
                          <span className="text-[var(--text-subtle)]">·</span>
                          <span className="text-[var(--accent-text)]">{ev.action}</span>
                          {ev.target && (
                            <>
                              <span className="text-[var(--text-subtle)]">·</span>
                              <span className="text-[var(--text-muted)]">{ev.target}</span>
                            </>
                          )}
                        </div>
                        <span
                          className={
                            ev.outcome === 'allowed'
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-red-700 dark:text-red-400'
                          }
                        >
                          {ev.outcome}
                        </span>
                      </div>
                      {ev.detail && (
                        <div className="text-[11px] text-[var(--text-subtle)] truncate">
                          {ev.detail}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          </section>
        )}

        {/* TAB 4: APPEARANCE */}
        {activeTab === 'appearance' && (
          <><AppearanceSettingsPanel
            surfaceMode={surfaceMode}
            resolvedSurface={resolvedSurface}
            accentSwatch={accentSwatch}
            onChangeSurfaceMode={onChangeSurfaceMode}
            onChangeAccentSwatch={onChangeAccentSwatch}
          />{companionOwnerId&&<><LivePresentationSettings key={companionOwnerId+':live'} owner={companionOwnerId}/><CompanionSettings key={companionOwnerId} owner={companionOwnerId}/></>}</>
        )}
      </div>
    </div>
  );
}
