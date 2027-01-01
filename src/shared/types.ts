export type ProviderType =
  | 'gemini_live'
  | 'gemini_api'
  | 'ollama'
  | 'openai_compatible';

export type ShieldTier = 'ask' | 'approve_for_me' | 'full_access';

export type ToolRiskLevel = 'read_only' | 'mutating' | 'external';

export type ToolSecurityTier = 1 | 2 | 3;

export interface ModelProfile {
  id: string;
  name: string;
  systemPrompt: string;
  providerType: ProviderType;
  model: string;
  voiceName: string;
  edgeTtsVoice?: string;
  whisperSttEnabled?: boolean;
  localServiceUrl: string;
  providerConnectionId?: string | null;
  availableToMembers?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpstreamModelItem {
  id: string;
  name: string;
  details?: string;
  sizeBytes?: number;
  modifiedAt?: string;
}

export interface McpServerConfig {
  id: string;
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  /** Explicit per-server non-secret env var names allowed from server environment (stdio only). */
  envAllowlist?: string[];
  /** Whether a stdio MCP server is allowed outbound network access (default: false — isolated network namespace). */
  allowNetwork?: boolean;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface McpToolDefinition {
  name: string;
  qualifiedName: string;
  serverId: string;
  serverName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  riskLevel: ToolRiskLevel;
  securityTier?: ToolSecurityTier;
}

export interface McpServerStatus {
  id: string;
  name: string;
  transport: 'stdio' | 'http';
  enabled: boolean;
  status: 'connected' | 'failed' | 'disconnected';
  error?: string;
  toolCount: number;
  lastCheckedAt: string;
}

export interface BuiltinToolsConfig {
  sandboxRoot: string;
  netAllowlist: string[];
  sshAllowlist: string[];
}

export interface BuiltinToolsRuntimeInfo {
  effectiveSandboxRoot: string;
  sandboxRootFromEnv: boolean;
  effectiveNetAllowlist: string[];
  effectiveSshAllowlist: string[];
  sshConfigPathSet: boolean;
  sshIdentityFileSet: boolean;
  rgBinaryAvailable: boolean;
  sshBinaryAvailable: boolean;
  workerIsolationStrategy?: string;
  workerNonRoot?: boolean;
  workerReadOnlyRootfs?: boolean;
  workerCapsDropped?: boolean;
  workerNetworkIsolated?: boolean;
}

export interface ToolsSnapshot {
  pendingApprovals?: unknown[];
  servers: McpServerStatus[];
  tools: McpToolDefinition[];
  builtinTools?: McpToolDefinition[];
  builtinConfig?: BuiltinToolsConfig;
  builtinRuntime?: BuiltinToolsRuntimeInfo;
}

export type ToolCallStatus =
  | 'awaiting_approval'
  | 'external_approval_pending'
  | 'running'
  | 'completed'
  | 'denied'
  | 'failed';

export interface ToolOutputChunkEvent {
  callId: string;
  stream: 'stdout' | 'stderr' | 'diff';
  chunk: string;
  truncated?: boolean;
}

export interface ToolTimelineItem {
  callId: string;
  tool_name: string;
  server: string;
  status: ToolCallStatus;
  args: Record<string, unknown>;
  output?: unknown;
  stdout?: string;
  stderr?: string;
  diff?: string;
  exitCode?: number | null;
  truncated?: boolean;
  pid?: number;
  procId?: string;
  error?: string;
  riskLevel: ToolRiskLevel;
  securityTier?: ToolSecurityTier;
  approvalId?: string;
  shieldTier: ShieldTier;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  dataBase64: string;
  textContent?: string;
  isScreenFrame?: boolean;
}

export interface CitationSource {
  url: string;
  title?: string;
}

export interface MessageError {
  status?: number;
  code?: string;
  message: string;
  provider?: string;
  rawExcerpt?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thought?: string;
  attachments?: ChatAttachment[];
  tools?: ToolTimelineItem[];
  citations?: CitationSource[];
  error?: MessageError;
  status: 'streaming' | 'completed' | 'failed' | 'aborted';
  model?: string;
  providerType?: ProviderType;
  createdAt: string;
}

export interface Conversation {
  id: string;
  title: string;
  profileId: string;
  ownerUsername?: string;
  messages: ChatMessage[];
  createdAt: string;
  updatedAt: string;
}

export interface VoiceItem {
  id: string;
  displayName: string;
  gender?: string;
  languageCode?: string;
  description?: string;
}

export type IdleTimeoutMinutes = 0 | 5 | 15 | 30 | 60 | 240;

export type UserRole = 'admin' | 'member';

export interface UserAccountSummary {
  id: string;
  username: string;
  role: UserRole;
  createdAt: string;
  active: boolean;
  activeSessions: number;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  actorUsername: string;
  actorRole?: UserRole;
  sessionHashPrefix?: string;
  action: string;
  target?: string;
  outcome: 'allowed' | 'denied' | 'error';
  detail?: string;
}

export interface AuthStatus {
  /** Immutable authenticated account ID, not a credential. */
  userId?: string;
  initialized: boolean;
  authenticated: boolean;
  username?: string;
  role?: UserRole;
  setupNote?: string;
  idleTimeoutMinutes: IdleTimeoutMinutes;
  idleLocked?: boolean;
}
