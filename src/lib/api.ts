import type {
  AuditLogEntry,
  AuthStatus,
  BuiltinToolsConfig,
  BuiltinToolsRuntimeInfo,
  ChatAttachment,
  CitationSource,
  Conversation,
  IdleTimeoutMinutes,
  McpServerConfig,
  McpServerStatus,
  MessageError,
  ModelProfile,
  ShieldTier,
  ToolsSnapshot,
  ToolOutputChunkEvent,
  ToolTimelineItem,
  UpstreamModelItem,
  UserAccountSummary,
  UserRole,
  VoiceItem,
} from '../shared/types';

export type UnauthorizedReason = 'idle' | 'unauthenticated' | 'not_initialized';

let unauthorizedHandler: ((reason: UnauthorizedReason) => void) | null = null;

export function setUnauthorizedHandler(
  handler: ((reason: UnauthorizedReason) => void) | null
): void {
  unauthorizedHandler = handler;
}

function summarizeNonJsonBody(status: number, statusText: string, text: string): string {
  const trimmed = text.trim();
  const prefix = `HTTP ${status}${statusText ? ` ${statusText}` : ''}`;
  if (!trimmed) return prefix;
  if (/<!doctype\s+html|<html[\s>]|<body[\s>]/i.test(trimmed)) {
    const titleMatch = trimmed.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
    return title
      ? `${prefix} — ${title} (upstream proxy returned an HTML error page)`
      : `${prefix} — upstream proxy returned an HTML error page`;
  }
  return `${prefix}: ${trimmed.slice(0, 300)}`;
}

export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('X-Requested-With', 'LuluChat');
  return fetch(input, {
    ...init,
    credentials: 'include',
    headers,
  });
}

export async function fetchWhisperStatus(signal?:AbortSignal):Promise<boolean>{
  const response=await apiFetch('/api/speech/whisper/status',{signal});
  return (await parseJsonOrThrow<{available:boolean}>(response)).available===true;
}
export async function fetchWhisperTranscription(profileId:string,audioWav:string,account:string,signal?:AbortSignal):Promise<string>{
  const response=await apiFetch('/api/speech/whisper/'+encodeURIComponent(profileId),{method:'POST',headers:{'Content-Type':'application/json','X-Lulu-Voice-Account':account},body:JSON.stringify({audioWav}),signal});
  return (await parseJsonOrThrow<{text:string}>(response)).text;
}
export async function fetchEdgeVoices():Promise<Array<{name:string;language:string;gender:string}>>{
  const response=await apiFetch('/api/speech/edge/voices');
  const data=await parseJsonOrThrow<{voices:Array<{name:string;language:string;gender:string}>}>(response);
  return data.voices;
}
export async function fetchEdgeAudio(profileId:string,text:string,signal?:AbortSignal,voiceAccount?:string):Promise<Blob>{
  const response=await apiFetch('/api/speech/edge/'+encodeURIComponent(profileId),{method:'POST',headers:{'Content-Type':'application/json',...(voiceAccount?{'X-Lulu-Voice-Account':voiceAccount}:{})},body:JSON.stringify({text}),signal});
  if(!response.ok)await parseJsonOrThrow(response);
  if(!response.headers.get('content-type')?.toLowerCase().startsWith('audio/mpeg'))throw new Error('Speech service did not return audio.');
  return response.blob();
}

function notifyIfAuthBlocked(
  res: Response,
  code: string | undefined,
  suppressAuthRedirect: boolean
): void {
  // Only Lulu's own authentication middleware may invalidate the workspace.
  // Upstream model/provider errors may also use HTTP 401 and arbitrary error codes.
  if (suppressAuthRedirect || !unauthorizedHandler || !code || res.headers.get('X-Lulu-Auth-Block') !== code) return;
  if (res.status === 401 && code === 'SESSION_IDLE_EXPIRED') {
    unauthorizedHandler('idle');
  } else if (res.status === 401 && code === 'AUTH_REQUIRED') {
    unauthorizedHandler('unauthenticated');
  } else if (res.status === 403 && code === 'AUTH_NOT_INITIALIZED') {
    unauthorizedHandler('not_initialized');
  }
}

async function parseJsonOrThrow<T>(
  res: Response,
  suppressAuthRedirect = false
): Promise<T> {
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (!res.ok) {
        notifyIfAuthBlocked(res, undefined, suppressAuthRedirect);
        throw new Error(summarizeNonJsonBody(res.status, res.statusText, text));
      }
      throw new Error('Server returned non-JSON response.');
    }
  }
  if (!res.ok) {
    const code = typeof parsed.code === 'string' ? parsed.code : undefined;
    notifyIfAuthBlocked(res, code, suppressAuthRedirect);
    const msg =
      typeof parsed.error === 'string' && parsed.error
        ? parsed.error
        : `HTTP ${res.status} ${res.statusText}`;
    const err = new Error(msg) as Error & {
      status?: number;
      code?: string;
      rawExcerpt?: string;
    };
    err.status = res.status;
    if (code) err.code = code;
    if (typeof parsed.rawExcerpt === 'string') err.rawExcerpt = parsed.rawExcerpt;
    throw err;
  }
  return parsed as T;
}

// --- Authentication & Session Management ---

export async function fetchAuthStatus(): Promise<AuthStatus> {
  const res = await apiFetch('/api/auth/status', { cache: 'no-store' });
  return parseJsonOrThrow<AuthStatus>(res, true);
}

export async function setupAuth(payload: {
  bootstrapToken: string;
  username: string;
  password: string;
  confirmPassword: string;
  setupNote?: string;
}): Promise<AuthStatus> {
  const res = await apiFetch('/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await parseJsonOrThrow<{ status: AuthStatus }>(res, true);
  return data.status;
}

export async function loginAuth(payload: {
  username: string;
  password: string;
}): Promise<AuthStatus> {
  const res = await apiFetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await parseJsonOrThrow<{ status: AuthStatus }>(res, true);
  return data.status;
}

export async function logoutAuth(): Promise<void> {
  const res = await apiFetch('/api/auth/logout', { method: 'POST' });
  await parseJsonOrThrow<{ ok: boolean }>(res, true);
}

export async function pingAuth(): Promise<AuthStatus> {
  const res = await apiFetch('/api/auth/ping', { method: 'POST' });
  const data = await parseJsonOrThrow<{ status: AuthStatus }>(res);
  return data.status;
}

export async function updateAuthSettings(
  idleTimeoutMinutes: IdleTimeoutMinutes
): Promise<AuthStatus> {
  const res = await apiFetch('/api/auth/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idleTimeoutMinutes }),
  });
  const data = await parseJsonOrThrow<{ status: AuthStatus }>(res);
  return data.status;
}

export async function wipeAndSignOut(): Promise<void> {
  const res = await apiFetch('/api/auth/wipe', { method: 'POST' });
  await parseJsonOrThrow<{ ok: boolean }>(res, true);
}

export async function fetchUsers(): Promise<UserAccountSummary[]> {
  const res = await apiFetch('/api/auth/users', { cache: 'no-store' });
  const data = await parseJsonOrThrow<{ users: UserAccountSummary[] }>(res);
  return data.users;
}

export async function createUserAccount(payload: {
  username: string;
  password: string;
  confirmPassword: string;
  role: UserRole;
}): Promise<UserAccountSummary> {
  const res = await apiFetch('/api/auth/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await parseJsonOrThrow<{ user: UserAccountSummary }>(res);
  return data.user;
}

export async function deleteUserAccount(username: string): Promise<void> {
  const res = await apiFetch(`/api/auth/users/${encodeURIComponent(username)}`, {
    method: 'DELETE',
  });
  await parseJsonOrThrow<{ ok: boolean }>(res);
}

export async function fetchAuditLog(limit = 30): Promise<AuditLogEntry[]> {
  const res = await apiFetch(`/api/auth/audit?limit=${encodeURIComponent(String(limit))}`, {
    cache: 'no-store',
  });
  const data = await parseJsonOrThrow<{ entries: AuditLogEntry[] }>(res);
  return data.entries;
}

// --- Profiles ---

export async function fetchProfiles(): Promise<ModelProfile[]> {
  const res = await apiFetch('/api/profiles');
  const data = await parseJsonOrThrow<{ profiles: ModelProfile[] }>(res);
  return data.profiles;
}

export async function createProfile(
  payload: Omit<ModelProfile, 'id' | 'createdAt' | 'updatedAt'>
): Promise<ModelProfile> {
  const res = await apiFetch('/api/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await parseJsonOrThrow<{ profile: ModelProfile }>(res);
  return data.profile;
}

export async function updateProfile(
  id: string,
  payload: Partial<Omit<ModelProfile, 'id' | 'createdAt' | 'updatedAt'>>
): Promise<ModelProfile> {
  const res = await apiFetch(`/api/profiles/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await parseJsonOrThrow<{ profile: ModelProfile }>(res);
  return data.profile;
}

export async function deleteProfile(id: string): Promise<void> {
  const res = await apiFetch(`/api/profiles/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  await parseJsonOrThrow<{ ok: boolean }>(res);
}

export async function fetchUpstreamModels(profileId: string): Promise<{
  models: UpstreamModelItem[];
  source: string;
  endpoint?: string;
}> {
  const res = await apiFetch(`/api/models?profileId=${encodeURIComponent(profileId)}`);
  return parseJsonOrThrow<{
    models: UpstreamModelItem[];
    source: string;
    endpoint?: string;
  }>(res);
}

export async function fetchVoices(profileId?:string): Promise<VoiceItem[]> {
  const res = await apiFetch('/api/voices'+(profileId?'?profileId='+encodeURIComponent(profileId):''));
  const data = await parseJsonOrThrow<{ voices: VoiceItem[] }>(res);
  return data.voices;
}

export async function fetchConversations(owner?:string): Promise<Conversation[]> {
  const res = await apiFetch('/api/conversations',{cache:'no-store',headers:owner?{'X-Lulu-Conversation-Owner':owner}:{}});
  const data = await parseJsonOrThrow<{ conversations: Conversation[] }>(res);
  return data.conversations;
}

export async function saveConversation(conv: Conversation,owner:string,revision:string|null,signal:AbortSignal): Promise<Conversation> {
  const res = await apiFetch(`/api/conversations/${encodeURIComponent(conv.id)}`, {
    method: 'PUT',
    headers: {'Content-Type':'application/json','X-Lulu-Conversation-Owner':owner,'X-Lulu-History-Revision':revision??'new'},
    body: JSON.stringify(conv),signal,cache:'no-store',
  });
  // Old requests must never invoke the global auth redirect after an account switch.
  const data = await parseJsonOrThrow<{ conversation: Conversation }>(res,true);
  return data.conversation;
}

export async function deleteConversation(id:string,owner:string,revision:string|null,signal:AbortSignal):Promise<void> {
  const res = await apiFetch(`/api/conversations/${encodeURIComponent(id)}`,{
    method:'DELETE',headers:{'X-Lulu-Conversation-Owner':owner,'X-Lulu-History-Revision':revision??'new'},signal,
  });
  await parseJsonOrThrow<{ok:boolean}>(res,true);
}

export async function fetchMcpServers(): Promise<McpServerConfig[]> {
  const res = await apiFetch('/api/mcp/servers');
  const data = await parseJsonOrThrow<{ servers: McpServerConfig[] }>(res);
  return data.servers;
}

export async function createMcpServer(
  payload: Omit<McpServerConfig, 'id' | 'createdAt' | 'updatedAt'>
): Promise<{ server: McpServerConfig; status: McpServerStatus }> {
  const res = await apiFetch('/api/mcp/servers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<{ server: McpServerConfig; status: McpServerStatus }>(res);
}

export async function updateMcpServer(
  id: string,
  payload: Partial<Omit<McpServerConfig, 'id' | 'createdAt' | 'updatedAt'>>
): Promise<{ server: McpServerConfig; status: McpServerStatus }> {
  const res = await apiFetch(`/api/mcp/servers/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<{ server: McpServerConfig; status: McpServerStatus }>(res);
}

export async function deleteMcpServer(id: string): Promise<void> {
  const res = await apiFetch(`/api/mcp/servers/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  await parseJsonOrThrow<{ ok: boolean }>(res);
}

export async function reconnectMcpServer(id: string): Promise<McpServerStatus> {
  const res = await apiFetch(`/api/mcp/servers/${encodeURIComponent(id)}/reconnect`, {
    method: 'POST',
  });
  const data = await parseJsonOrThrow<{ status: McpServerStatus }>(res);
  return data.status;
}

export async function fetchToolsSnapshot(refresh = false): Promise<ToolsSnapshot> {
  const res = await apiFetch(`/api/tools${refresh ? '?refresh=1' : ''}`);
  return parseJsonOrThrow<ToolsSnapshot>(res);
}

export async function updateBuiltinToolsConfig(
  payload: Partial<BuiltinToolsConfig>
): Promise<{ config: BuiltinToolsConfig; runtime: BuiltinToolsRuntimeInfo }> {
  const res = await apiFetch('/api/tools/builtin-config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow<{ config: BuiltinToolsConfig; runtime: BuiltinToolsRuntimeInfo }>(res);
}

export async function submitToolApproval(
  approvalId: string,
  decision: 'approve' | 'deny'
): Promise<void> {
  const res = await apiFetch('/api/tools/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ approvalId, decision }),
  });
  await parseJsonOrThrow<{ ok: boolean }>(res);
}

export interface StreamChatCallbacks {
  onMeta?: (meta: { requestId: string; providerType: string; model: string }) => void;
  onToken?: (text: string) => void;
  onThought?: (text: string) => void;
  onCitations?: (sources: CitationSource[]) => void;
  onToolCallStart?: (item: ToolTimelineItem) => void;
  onApprovalRequired?: (item: ToolTimelineItem) => void;
  onToolOutputChunk?: (ev: ToolOutputChunkEvent) => void;
  onToolCallEnd?: (item: ToolTimelineItem) => void;
  onToolCall?: (item: ToolTimelineItem) => void;
  onToolResult?: (item: ToolTimelineItem) => void;
  onError?: (err: MessageError) => void;
  onDone?: (info: { finishReason?: string }) => void;
}

export async function streamChat(
  payload: {
    profileId: string;
    messages: Array<{
      role: 'user' | 'assistant';
      content: string;
      attachments?: ChatAttachment[];
    }>;
    webSearch: boolean;
    shieldTier: ShieldTier;
  },
  callbacks: StreamChatCallbacks,
  signal: AbortSignal,voiceAccount?:string,owner?:string
): Promise<void> {
  const res = await apiFetch('/api/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json',...(voiceAccount?{'X-Lulu-Voice-Account':voiceAccount}:{}),...(owner?{'X-Lulu-Conversation-Owner':owner}:{}) },
    body: JSON.stringify(payload),
    signal,
  });

  const contentType = res.headers.get('content-type') ?? '';
  if (!res.ok && !contentType.includes('text/event-stream')) {
    const text = await res.text().catch(() => '');
    let msg = summarizeNonJsonBody(res.status, res.statusText, text);
    let code: string | undefined;
    let rawExcerpt: string | undefined;
    try {
      const json = JSON.parse(text) as { error?: string; code?: string; rawExcerpt?: string };
      if (json.error) msg = json.error;
      if (typeof json.code === 'string') code = json.code;
      if (typeof json.rawExcerpt === 'string') rawExcerpt = json.rawExcerpt;
    } catch {
      // keep summarized plain message
    }
    notifyIfAuthBlocked(res, code, Boolean(owner));
    callbacks.onError?.({ status: res.status, code, message: msg, rawExcerpt });
    return;
  }

  if (!res.body) {
    callbacks.onError?.({ message: 'Server returned an empty SSE stream.' });
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = 'message';
  let dataLines: string[] = [];

  const dispatchEvent = () => {
    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n');
    const eventName = currentEvent;
    currentEvent = 'message';
    dataLines = [];

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      return;
    }

    if (eventName === 'meta') {
      callbacks.onMeta?.(parsed as { requestId: string; providerType: string; model: string });
    } else if (eventName === 'token' && typeof parsed.text === 'string') {
      callbacks.onToken?.(parsed.text);
    } else if (eventName === 'thought' && typeof parsed.text === 'string') {
      callbacks.onThought?.(parsed.text);
    } else if (eventName === 'citations' && Array.isArray(parsed.sources)) {
      callbacks.onCitations?.(parsed.sources as CitationSource[]);
    } else if (eventName === 'tool_call_start') {
      const item = parsed as unknown as ToolTimelineItem;
      callbacks.onToolCallStart?.(item);
      callbacks.onToolCall?.(item);
    } else if (eventName === 'approval_required') {
      const item = parsed as unknown as ToolTimelineItem;
      callbacks.onApprovalRequired?.(item);
      callbacks.onToolCall?.(item);
    } else if (eventName === 'tool_output_chunk') {
      callbacks.onToolOutputChunk?.({
        callId: String(parsed.callId ?? ''),
        stream:
          parsed.stream === 'stderr' || parsed.stream === 'diff' ? parsed.stream : 'stdout',
        chunk: typeof parsed.chunk === 'string' ? parsed.chunk : '',
        truncated: Boolean(parsed.truncated),
      });
    } else if (eventName === 'tool_call_end') {
      const item = parsed as unknown as ToolTimelineItem;
      callbacks.onToolCallEnd?.(item);
      callbacks.onToolResult?.(item);
    } else if (eventName === 'tool_call') {
      callbacks.onToolCall?.(parsed as unknown as ToolTimelineItem);
    } else if (eventName === 'tool_result') {
      callbacks.onToolResult?.(parsed as unknown as ToolTimelineItem);
    } else if (eventName === 'error') {
      callbacks.onError?.({
        status: typeof parsed.status === 'number' ? parsed.status : undefined,
        code: typeof parsed.code === 'string' ? parsed.code : undefined,
        message: typeof parsed.message === 'string' ? parsed.message : 'Unknown stream error',
        rawExcerpt: typeof parsed.rawExcerpt === 'string' ? parsed.rawExcerpt : undefined,
        provider: typeof parsed.provider === 'string' ? parsed.provider : undefined,
      });
    } else if (eventName === 'done') {
      callbacks.onDone?.(parsed as { finishReason?: string });
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      dispatchEvent();
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      if (line === '') {
        dispatchEvent();
      } else if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
  }
}

// Companion artwork is private, account-bound and never sent to a model provider.
import type {CompanionGallery} from '../shared/companion';
export async function fetchCompanionGallery(owner:string,signal?:AbortSignal):Promise<CompanionGallery>{const g=await parseJsonOrThrow<CompanionGallery>(await apiFetch('/api/companions',{signal,headers:{'X-Lulu-Companion-Owner':owner}}));if(g.ownerId!==owner)throw Error('Companion account changed; reload.');return g;}
export async function fetchCompanionArtwork(owner:string,id:string,signal?:AbortSignal):Promise<Blob>{const r=await apiFetch('/api/companions/'+encodeURIComponent(id)+'/artwork',{signal,headers:{'X-Lulu-Companion-Owner':owner}});if(!r.ok)await parseJsonOrThrow(r);if(r.headers.get('Content-Type')?.split(';')[0]!=='image/webp')throw Error('Unexpected companion artwork.');return r.blob();}
export async function importCompanion(owner:string,name:string,file:File):Promise<CompanionGallery>{return parseJsonOrThrow<CompanionGallery>(await apiFetch('/api/companions/import?name='+encodeURIComponent(name),{method:'POST',headers:{'Content-Type':file.type,'X-Lulu-Companion-Owner':owner,'X-Lulu-Companion-Rights':'owned-or-authorized'},body:file}));}
export async function updateCompanion(owner:string,action:'selection'|'portrait'|'archive'|'restore',id:string|null):Promise<CompanionGallery>{return parseJsonOrThrow<CompanionGallery>(await apiFetch('/api/companions/'+action,{method:action==='selection'||action==='portrait'?'PUT':'POST',headers:{'Content-Type':'application/json','X-Lulu-Companion-Owner':owner},body:JSON.stringify(action==='archive'?{id,confirmation:'archive'}:{id})}));}
