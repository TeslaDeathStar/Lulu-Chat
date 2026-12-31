import crypto from 'crypto';
import type { ShieldTier, ToolRiskLevel, ToolSecurityTier, UserRole } from '../src/shared/types.ts';
import { auditLog } from './audit.ts';

const MUTATING_KEYWORDS = [
  'write',
  'edit',
  'create',
  'delete',
  'remove',
  'unlink',
  'rm',
  'mv',
  'move',
  'rename',
  'copy',
  'mkdir',
  'chmod',
  'chown',
  'exec',
  'execute',
  'run',
  'shell',
  'command',
  'cmd',
  'bash',
  'terminal',
  'process',
  'kill',
  'terminate',
  'spawn',
  'install',
  'uninstall',
  'commit',
  'push',
  'deploy',
  'patch',
  'update',
  'set_',
  'put_',
  'post_',
  'insert',
  'drop',
  'truncate',
  'append',
];

const EXTERNAL_KEYWORDS = [
  'fetch',
  'http',
  'curl',
  'request',
  'download',
  'upload',
  'webhook',
  'email',
  'send',
  'slack',
  'web_search',
  'browse',
  'scrape',
  'url',
  'network',
];

const READ_ONLY_KEYWORDS = [
  'read',
  'list',
  'get_',
  'search_files',
  'search_code',
  'find',
  'stat',
  'info',
  'inspect',
  'describe',
  'status',
  'pwd',
  'ls',
  'cat',
  'head',
  'tail',
  'tree',
  'glob',
  'grep',
  'count',
  'check',
  'view',
  'show',
];

/**
 * Tier 3 high-impact actions ALWAYS require explicit owner approval on the backend,
 * even when Shield is set to `full_access`.
 */
const TIER_3_BUILTIN_TOOLS = new Set(['proc_run', 'proc_kill', 'ssh_exec', 'fs_delete', 'terminal_session']);

const TIER_3_KEYWORDS = [
  'exec',
  'execute',
  'shell',
  'command',
  'cmd',
  'bash',
  'terminal',
  'spawn',
  'proc_run',
  'proc_kill',
  'kill',
  'terminate',
  'ssh',
  'sudo',
  'delete',
  'remove',
  'unlink',
  'rm_',
  'drop',
  'truncate',
  'deploy',
  'push',
  'install',
  'uninstall',
  'chmod',
  'chown',
  'credential',
  'secret',
  'token',
];

export function classifyToolRisk(
  toolName: string,
  description?: string,
  annotations?: Record<string, unknown>
): ToolRiskLevel {
  if (annotations) {
    if (annotations.destructiveHint === true) return 'mutating';
    if (annotations.openWorldHint === true && annotations.readOnlyHint !== true) return 'external';
    if (annotations.readOnlyHint === true && annotations.destructiveHint !== true) {
      return 'read_only';
    }
  }

  const normalizedName = toolName.toLowerCase();
  const normalizedDesc = (description ?? '').toLowerCase();

  for (const kw of MUTATING_KEYWORDS) {
    if (normalizedName.includes(kw)) return 'mutating';
  }
  for (const kw of EXTERNAL_KEYWORDS) {
    if (normalizedName.includes(kw)) return 'external';
  }
  for (const kw of READ_ONLY_KEYWORDS) {
    if (normalizedName.includes(kw)) return 'read_only';
  }

  if (
    /\b(write|delete|modify|execute|run command|shell|kill|mutate|overwrite)\b/.test(normalizedDesc)
  ) {
    return 'mutating';
  }
  if (/\b(http|network|external api|send email|fetch url|web search)\b/.test(normalizedDesc)) {
    return 'external';
  }

  // Fail-safe: unknown tools are treated as mutating so approve_for_me prompts
  return 'mutating';
}

/**
 * Classifies a tool invocation into security tiers:
 * - Tier 1: Read-only sandbox/MCP inspection
 * - Tier 2: Contained sandbox writes/edits, allowlisted read-only network/HTTP checks
 * - Tier 3 (Non-bypassable approval floor): Process execution/termination, SSH execution,
 *   file/directory deletion, mutating external HTTP requests, or high-impact/shell/destructive MCP tools.
 */
export function invocationToolRisk(toolName:string,risk:ToolRiskLevel,args:Record<string,unknown>):ToolRiskLevel {
  return toolName==='terminal_session'&&(args.action==='list'||args.action==='read')?'read_only':risk;
}

export function classifyToolSecurityTier(
  toolName: string,
  riskLevel: ToolRiskLevel,
  args?: Record<string, unknown>,
  description?: string
): ToolSecurityTier {
  const bareName = toolName.includes('__')
    ? toolName.slice(toolName.indexOf('__') + 2).toLowerCase()
    : toolName.toLowerCase();

  if (toolName==='terminal_session'&&(args?.action==='list'||args?.action==='read'))return 1;
  if (TIER_3_BUILTIN_TOOLS.has(bareName)) {
    return 3;
  }

  if (bareName === 'http_request') {
    const method =
      typeof args?.method === 'string' ? args.method.trim().toUpperCase() : 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      return 3;
    }
    return 2;
  }

  if (bareName === 'fs_read' || bareName === 'fs_list' || bareName === 'rg_search' || bareName === 'glob_files') {
    return 1;
  }

  if (bareName === 'net_check' && args?.mode === 'scan') return 3;

  if (bareName === 'fs_write' || bareName === 'fs_edit' || bareName === 'net_check') {
    return 2;
  }

  for (const kw of TIER_3_KEYWORDS) {
    if (bareName.includes(kw)) {
      return 3;
    }
  }

  const desc = (description ?? '').toLowerCase();
  if (/\b(shell|execute command|run command|delete|destroy|terminate|ssh|sudo|drop table)\b/.test(desc)) {
    return 3;
  }

  if (riskLevel === 'read_only') {
    return 1;
  }

  return 2;
}

export function normalizeShieldTier(raw: unknown): ShieldTier {
  if (raw === 'ask' || raw === 'approve_for_me' || raw === 'full_access') {
    return raw;
  }
  return 'approve_for_me';
}

/**
 * Enforces the Shield policy with a NON-BYPASSABLE Tier 3 approval floor:
 * - Tier 3 actions ALWAYS require explicit owner approval, even in `full_access`.
 * - `ask`: prompts for all tiers (1, 2, 3).
 * - `approve_for_me`: auto-allows Tier 1 read-only; prompts for Tier 2 & Tier 3.
 * - `full_access`: auto-allows Tier 1 & Tier 2 (within backend containment & allowlists);
 *   STILL holds Tier 3 actions for explicit owner approval.
 */
export function shieldRequiresApproval(
  tier: ShieldTier,
  risk: ToolRiskLevel,
  securityTier?: ToolSecurityTier
): boolean {
  const effectiveSecurityTier: ToolSecurityTier =
    securityTier ?? (risk === 'read_only' ? 1 : 2);

  // Non-bypassable backend floor: Tier 3 actions ALWAYS require explicit owner approval.
  if (effectiveSecurityTier === 3) {
    return true;
  }

  if (tier === 'ask') return true;
  if (tier === 'full_access') return false;
  // approve_for_me: allow read-only calls; prompt before mutating/destructive/external calls
  return risk !== 'read_only' || effectiveSecurityTier >= 2;
}

// --- Non-Bypassable Credential-Exfiltration Guard ---

const SENSITIVE_PATH_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /(?:^|[\\/])\.lulu-data(?:[\\/]|$)/i, label: 'Lulu Chat runtime state (.lulu-data)' },
  { pattern: /(?:^|[\\/])\.ssh(?:[\\/]|$)/i, label: 'SSH key directory (.ssh)' },
  {
    pattern: /(?:^|[\\/])(id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.pub)?$/i,
    label: 'SSH private key file',
  },
  { pattern: /(?:^|[\\/])authorized_keys$/i, label: 'SSH authorized_keys' },
  { pattern: /(?:^|[\\/])\.env(?:\.[a-z0-9._-]+)?$/i, label: 'environment secret file (.env)' },
  { pattern: /(?:^|[\\/])\.aws[\\/]credentials$/i, label: 'AWS credentials file' },
  { pattern: /(?:^|[\\/])(\.npmrc|\.netrc|\.pypirc|\.docker[\\/]config\.json)$/i, label: 'credential rc file' },
  { pattern: /^\/etc\/(shadow|gshadow|sudoers)(?:$|\/)/i, label: 'system shadow/sudoers file' },
  { pattern: /^\/proc\/(?:self|\d+)\/environ$/i, label: 'process environment (/proc/*/environ)' },
  { pattern: /\.(pem|p12|pfx|key)$/i, label: 'private key/certificate material' },
];

const EXFIL_COMMAND_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  {
    pattern: /\b(GEMINI_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|SSH_IDENTITY_FILE|LULU_SESSION_SECRET|AWS_SECRET_ACCESS_KEY)\b/i,
    label: 'reference to protected server secret variable',
  },
  {
    pattern: /\/proc\/(?:self|\d+|\$+\b)\/environ/i,
    label: 'process environment inspection (/proc/*/environ)',
  },
  {
    pattern: /(?:\.ssh\/id_|authorized_keys|\/etc\/shadow|\.lulu-data\/auth\.json)/i,
    label: 'access to host SSH keys or auth store',
  },
  {
    pattern: /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/,
    label: 'raw private key material',
  },
  {
    pattern: /169\.254\.169\.254|metadata\.google\.internal|fd00:ec2::254/i,
    label: 'cloud instance metadata endpoint',
  },
];

const ENV_DUMP_COMMANDS = new Set(['env', 'printenv', 'export']);

function collectStringValues(input: unknown, depth = 0, out: Array<{ key: string; value: string }> = [], keyPath = ''): Array<{ key: string; value: string }> {
  if (depth > 6 || input === null || input === undefined) return out;
  if (typeof input === 'string') {
    out.push({ key: keyPath, value: input });
    return out;
  }
  if (Array.isArray(input)) {
    input.forEach((item, idx) => collectStringValues(item, depth + 1, out, `${keyPath}[${idx}]`));
    return out;
  }
  if (typeof input === 'object') {
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      collectStringValues(v, depth + 1, out, keyPath ? `${keyPath}.${k}` : k);
    }
  }
  return out;
}

function getActiveServerSecrets(): Array<{ name: string; value: string }> {
  const candidates = ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'LULU_SESSION_SECRET'];
  const out: Array<{ name: string; value: string }> = [];
  for (const name of candidates) {
    const val = (process.env[name] ?? '').trim();
    if (val.length >= 12 && !val.startsWith('MY_')) {
      out.push({ name, value: val });
    }
  }
  return out;
}

export interface ExfiltrationCheckResult {
  blocked: boolean;
  reason?: string;
}

/**
 * Non-bypassable backend floor blocking credential-exfiltration attempts across all
 * built-in and MCP tools (enforced even in `full_access` mode).
 */
export function checkCredentialExfiltration(
  toolName: string,
  args: Record<string, unknown>
): ExfiltrationCheckResult {
  const bareName = toolName.includes('__')
    ? toolName.slice(toolName.indexOf('__') + 2).toLowerCase()
    : toolName.toLowerCase();

  // Direct block on environment-dumping binaries via proc_run
  if (bareName === 'proc_run') {
    const cmd = typeof args.command === 'string' ? args.command.trim().split(/[\\/]/).pop()?.toLowerCase() ?? '' : '';
    if (ENV_DUMP_COMMANDS.has(cmd)) {
      return {
        blocked: true,
        reason: `Blocked by Shield floor: running "${cmd}" to inspect process environment is not permitted.`,
      };
    }
  }

  const strings = collectStringValues(args);
  const activeSecrets = getActiveServerSecrets();

  for (const { key, value } of strings) {
    const trimmed = value.trim();
    if (!trimmed) continue;

    // 1. Block literal server API keys/secrets appearing anywhere in tool arguments
    for (const secret of activeSecrets) {
      if (trimmed.includes(secret.value)) {
        return {
          blocked: true,
          reason: `Blocked by Shield floor: tool argument "${key || 'value'}" contains a protected server secret (${secret.name}).`,
        };
      }
    }

    // 2. Block sensitive credential/key file paths in path-like arguments or filesystem/process tools
    const isPathArg =
      /(?:^|\.)(path|file|filepath|cwd|target|source|dest|destination|dir|directory|glob|pattern|args\[\d+\])$/i.test(
        key
      ) ||
      bareName.startsWith('fs_') ||
      bareName === 'rg_search' ||
      bareName === 'glob_files';

    if (isPathArg) {
      for (const rule of SENSITIVE_PATH_PATTERNS) {
        if (rule.pattern.test(trimmed)) {
          return {
            blocked: true,
            reason: `Blocked by Shield floor: access to ${rule.label} is prohibited by credential-exfiltration policy.`,
          };
        }
      }
    }

    // 3. Block explicit exfiltration patterns across commands, URLs, headers, bodies, and MCP args
    for (const rule of EXFIL_COMMAND_PATTERNS) {
      if (rule.pattern.test(trimmed)) {
        return {
          blocked: true,
          reason: `Blocked by Shield floor: credential-exfiltration policy rejected ${rule.label}.`,
        };
      }
    }
  }

  return { blocked: false };
}

// --- Owner-Bound Approval Broker ---

export interface ApprovalOwnerContext {
  username?: string;
  role?: UserRole;
  sessionHash?: string;
}

interface PendingApproval {
  approvalId: string;
  tool_name: string;
  server: string;
  riskLevel: ToolRiskLevel;
  securityTier: ToolSecurityTier;
  ownerUsername?: string;
  ownerRole?: UserRole;
  ownerSessionHash?: string;
  terminalArgs?:Record<string,unknown>;
  createdAt: number;
  resolve: (decision: 'approve' | 'deny') => void;
  timer: ReturnType<typeof setTimeout>;
}

class ApprovalBroker {
  private pending = new Map<string, PendingApproval>();

  createApprovalId(): string {
    return `apr-${crypto.randomUUID()}`;
  }

  waitForDecision(opts: {
    approvalId: string;
    tool_name: string;
    server: string;
    riskLevel: ToolRiskLevel;
    securityTier?: ToolSecurityTier;
    owner?: ApprovalOwnerContext;
    args?:Record<string,unknown>;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<'approve' | 'deny'> {
    const {
      approvalId,
      tool_name,
      server,
      riskLevel,
      securityTier = classifyToolSecurityTier(tool_name, riskLevel),
      owner,
      args,
      signal,
      timeoutMs = 5 * 60 * 1000,
    } = opts;

    return new Promise((resolve) => {
      if (signal?.aborted || tool_name==='terminal_session'&&(!owner?.sessionHash||owner.role!=='admin'||!args||Buffer.byteLength(JSON.stringify(args))>64*1024)) {
        resolve('deny');
        return;
      }

      const cleanup = () => {
        const entry = this.pending.get(approvalId);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(approvalId);
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const onAbort = () => {
        cleanup();
        resolve('deny');
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve('deny');
      }, timeoutMs);

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(approvalId, {
        approvalId,
        tool_name,
        server,
        riskLevel,
        securityTier,
        ownerUsername: owner?.username,
        ownerRole: owner?.role,
        ownerSessionHash: owner?.sessionHash,
        ...(tool_name==='terminal_session'?{terminalArgs:JSON.parse(JSON.stringify(args))}:{}),
        createdAt: Date.now(),
        resolve: (decision) => {
          cleanup();
          resolve(decision);
        },
        timer,
      });

      if (owner?.username) {
        auditLog.record({
          actorUsername: owner.username,
          actorRole: owner.role,
          sessionHash: owner.sessionHash,
          action: 'tool.approval_requested',
          target: `${server}:${tool_name}`,
          outcome: 'allowed',
          detail: `Approval ${approvalId} requested (Tier ${securityTier}, ${riskLevel}).`,
        });
      }
    });
  }

  decide(
    approvalId: string,
    decision: 'approve' | 'deny',
    caller?: ApprovalOwnerContext
  ): { ok: boolean; status?: number; error?: string } {
    const entry = this.pending.get(approvalId);
    if (!entry) {
      return {
        ok: false,
        status: 404,
        error: `Approval request "${approvalId}" was not found or has already completed.`,
      };
    }

    if (entry.terminalArgs&&caller?.role!=='admin')return {ok:false,status:403,error:'Terminal approval requires the authenticated administrator.'};
    if (entry.ownerSessionHash) {
      if (!caller?.sessionHash || caller.sessionHash !== entry.ownerSessionHash) {
        auditLog.record({
          actorUsername: caller?.username || 'unknown',
          actorRole: caller?.role,
          sessionHash: caller?.sessionHash,
          action: 'tool.approval_decided',
          target: `${entry.server}:${entry.tool_name}`,
          outcome: 'denied',
          detail: `Cross-session approval attempt rejected for ${approvalId} (owned by ${entry.ownerUsername ?? 'unknown'}).`,
        });
        return {
          ok: false,
          status: 403,
          error: 'Forbidden: approval decision must be submitted by the owning authenticated session.',
        };
      }
    } else if (entry.ownerUsername) {
      if (
        !caller?.username ||
        caller.username.toLowerCase() !== entry.ownerUsername.toLowerCase()
      ) {
        auditLog.record({
          actorUsername: caller?.username || 'unknown',
          actorRole: caller?.role,
          sessionHash: caller?.sessionHash,
          action: 'tool.approval_decided',
          target: `${entry.server}:${entry.tool_name}`,
          outcome: 'denied',
          detail: `Cross-user approval attempt rejected for ${approvalId} (owned by ${entry.ownerUsername}).`,
        });
        return {
          ok: false,
          status: 403,
          error: 'Forbidden: approval decision must be submitted by the owning user.',
        };
      }
    }

    auditLog.record({
      actorUsername: caller?.username || entry.ownerUsername || 'unknown',
      actorRole: caller?.role || entry.ownerRole,
      sessionHash: caller?.sessionHash || entry.ownerSessionHash,
      action: 'tool.approval_decided',
      target: `${entry.server}:${entry.tool_name}`,
      outcome: decision === 'approve' ? 'allowed' : 'denied',
      detail: `Owner submitted "${decision}" for ${approvalId} (Tier ${entry.securityTier}).`,
    });

    entry.resolve(decision);
    return { ok: true };
  }

  listPending(caller?: ApprovalOwnerContext) {
    return Array.from(this.pending.values())
      .filter((p) => {
        if (!caller) return true;
        if (p.ownerSessionHash && caller.sessionHash) {
          return p.ownerSessionHash === caller.sessionHash;
        }
        if (p.ownerUsername && caller.username) {
          return p.ownerUsername.toLowerCase() === caller.username.toLowerCase();
        }
        return !p.ownerSessionHash && !p.ownerUsername;
      })
      .map((p) => ({
        approvalId: p.approvalId,
        tool_name: p.tool_name,
        server: p.server,
        riskLevel: p.riskLevel,
        securityTier: p.securityTier,
        createdAt: p.createdAt,
        ...(p.terminalArgs&&caller?.role==='admin'&&caller.sessionHash===p.ownerSessionHash?{args:JSON.parse(JSON.stringify(p.terminalArgs)) as Record<string,unknown>}:{}),
      }));
  }
}

export const approvalBroker = new ApprovalBroker();
