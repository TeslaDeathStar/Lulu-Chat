import {prepareBuiltinArguments,builtinArgumentError} from './toolArguments.ts';
import { execFileSync, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import type {
  BuiltinToolsConfig,
  BuiltinToolsRuntimeInfo,
  McpToolDefinition,
} from '../src/shared/types.ts';
import { safeFetch, validateEgressHost, validateEgressUrl } from './egress.ts';
import { getWorkerIsolationCapabilities, isStrictLegacyWorkerReady, spawnIsolatedProcess } from './osWorker.ts';
import {getWorkerIsolationCapabilities as getPtyBoundary} from './candidateDisposableWorker.ts';
import { sanitizeTextOutput, sanitizeUpstreamErrorText } from './sanitize.ts';
import { checkCredentialExfiltration, classifyToolSecurityTier } from './shield.ts';
import { store } from './store.ts';
import type {AuthenticatedSessionContext} from './auth.ts';
import {runTerminalSession} from './terminalSession.ts';

const BUILTIN_SERVER_ID = 'builtin';
const BUILTIN_SERVER_NAME = 'Built-in Tools';

const MAX_READ_BYTES = 256 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_RESULTS = 200;
const MAX_DIFF_CHARS = 24 * 1024;
const MAX_PROC_OUTPUT_BYTES = 64 * 1024;
const MAX_PROC_OUTPUT_HARD_CAP = 128 * 1024;
const MAX_HTTP_REQ_BYTES = 256 * 1024;
const MAX_HTTP_RESP_BYTES = 64 * 1024;
const MAX_SSH_STDOUT = 32 * 1024;
const MAX_SSH_STDERR = 16 * 1024;
const BACKGROUND_PROC_TTL_MS = 5 * 60 * 1000;

export interface ToolStreamChunk {
  stream: 'stdout' | 'stderr' | 'diff';
  chunk: string;
  truncated?: boolean;
}

export interface BuiltinExecOptions {
  actor?:AuthenticatedSessionContext;
  signal?: AbortSignal;
  onChunk?: (ev: ToolStreamChunk) => void;
}

export interface BuiltinExecResult {
  ok: boolean;
  toolName: string;
  serverName: string;
  output?: unknown;
  stdout?: string;
  stderr?: string;
  diff?: string;
  exitCode?: number | null;
  truncated?: boolean;
  pid?: number;
  procId?: string;
  error?: string;
  durationMs: number;
}

function checkBinaryAvailable(bin: string): boolean {
  try {
    execFileSync(bin, [bin === 'ssh' ? '-V' : '--version'], {
      stdio: 'ignore',
      timeout: 2000,
    });
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code !== 'ENOENT';
  }
}

const RG_AVAILABLE = checkBinaryAvailable('rg');
const SSH_AVAILABLE = checkBinaryAvailable('ssh');

const BUILTIN_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: 'fs_read',
    qualifiedName: 'fs_read',
    serverId: BUILTIN_SERVER_ID,
    serverName: BUILTIN_SERVER_NAME,
    description:
      'Read a UTF-8 file inside SANDBOX_ROOT with realpath and symlink containment verification.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path inside SANDBOX_ROOT (e.g. "notes/todo.md").',
        },
        startLine: {
          type: 'integer',
          description: 'Optional 1-based starting line number.',
        },
        maxLines: {
          type: 'integer',
          description: 'Optional maximum number of lines to return (default 400, max 2000).',
        },
      },
      required: ['path'],
    },
    riskLevel: 'read_only',
  },
  {
    name: 'fs_write',
    qualifiedName: 'fs_write',
    serverId: BUILTIN_SERVER_ID,
    serverName: BUILTIN_SERVER_NAME,
    description:
      'Write or append UTF-8 text to a file strictly inside SANDBOX_ROOT and return a unified diff snippet.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path inside SANDBOX_ROOT.',
        },
        content: {
          type: 'string',
          description: 'UTF-8 text content to write.',
        },
        mode: {
          type: 'string',
          enum: ['overwrite', 'append'],
          description: 'Write mode: "overwrite" (default) or "append".',
        },
        createDirs: {
          type: 'boolean',
          description: 'Create missing parent directories inside SANDBOX_ROOT (default true).',
        },
      },
      required: ['path', 'content'],
    },
    riskLevel: 'mutating',
  },
  {
    name: 'fs_edit',
    qualifiedName: 'fs_edit',
    serverId: BUILTIN_SERVER_ID,
    serverName: BUILTIN_SERVER_NAME,
    description:
      'Apply an exact search-and-replace edit to an existing UTF-8 file inside SANDBOX_ROOT and emit a unified diff snippet.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative file path inside SANDBOX_ROOT.',
        },
        oldText: {
          type: 'string',
          description: 'Exact existing text substring to replace.',
        },
        newText: {
          type: 'string',
          description: 'Replacement text.',
        },
        replaceAll: {
          type: 'boolean',
          description: 'Replace all occurrences instead of requiring a single unique match (default false).',
        },
      },
      required: ['path', 'oldText', 'newText'],
    },
    riskLevel: 'mutating',
  },
  {
    name: 'fs_list',
    qualifiedName: 'fs_list',
    serverId: BUILTIN_SERVER_ID,
    serverName: BUILTIN_SERVER_NAME,
    description:
      'List files and subdirectories inside SANDBOX_ROOT with symlink boundary protection.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative directory path inside SANDBOX_ROOT (default ".").',
        },
        recursive: {
          type: 'boolean',
          description: 'List entries recursively up to maxEntries (default false).',
        },
        maxEntries: {
          type: 'integer',
          description: 'Maximum entries to return (default 200, max 500).',
        },
      },
    },
    riskLevel: 'read_only',
  },
  {
    name: 'fs_delete',
    qualifiedName: 'fs_delete',
    serverId: BUILTIN_SERVER_ID,
    serverName: BUILTIN_SERVER_NAME,
    description:
      'Delete a file, symlink, or directory strictly inside SANDBOX_ROOT (cannot delete SANDBOX_ROOT itself).',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path inside SANDBOX_ROOT to remove.',
        },
        recursive: {
          type: 'boolean',
          description: 'Required to delete non-empty directories (default false).',
        },
      },
      required: ['path'],
    },
    riskLevel: 'mutating',
  },
  {
    name: 'rg_search',
    qualifiedName: 'rg_search',
    serverId: BUILTIN_SERVER_ID,
    serverName: BUILTIN_SERVER_NAME,
    description:
      'Search text or regex across files inside SANDBOX_ROOT without following symlinks outside the sandbox.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Search string or regular expression.',
        },
        path: {
          type: 'string',
          description: 'Optional relative path inside SANDBOX_ROOT (default ".").',
        },
        glob: {
          type: 'string',
          description: 'Optional filename glob filter (e.g. "*.ts" or "*.md").',
        },
        caseSensitive: {
          type: 'boolean',
          description: 'Case-sensitive matching (default false).',
        },
        maxResults: {
          type: 'integer',
          description: 'Maximum matching lines to return (default 50, max 200).',
        },
      },
      required: ['pattern'],
    },
    riskLevel: 'read_only',
  },
  {
    name: 'glob_files',
    qualifiedName: 'glob_files',
    serverId: BUILTIN_SERVER_ID,
    serverName: BUILTIN_SERVER_NAME,
    description:
      'Find files inside SANDBOX_ROOT matching a glob pattern (supports *, **, ?, {a,b}) without escaping symlinks.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Glob pattern relative to SANDBOX_ROOT (e.g. "**/*.ts", "notes/*.md").',
        },
        path: {
          type: 'string',
          description: 'Optional base directory inside SANDBOX_ROOT (default ".").',
        },
        maxResults: {
          type: 'integer',
          description: 'Maximum matching paths to return (default 200, max 500).',
        },
      },
      required: ['pattern'],
    },
    riskLevel: 'read_only',
  },
  {
    name: 'proc_run',
    qualifiedName: 'proc_run',
    serverId: BUILTIN_SERVER_ID,
    serverName: BUILTIN_SERVER_NAME,
    description:
      'Spawn a direct subprocess (no shell) inside a SANDBOX_ROOT working directory with scrubbed environment, live-tailed stdout/stderr streaming, output capping, and timeout.',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Executable name or path (executed directly without a shell, e.g. "node", "python3", "ls").',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Array of string arguments passed directly to the executable.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory relative to SANDBOX_ROOT (default ".").',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Execution timeout in milliseconds (default 15000, max 60000).',
        },
        maxOutputBytes: {
          type: 'integer',
          description: 'Per-stream stdout/stderr byte cap (default 65536, max 131072).',
        },
        background: {
          type: 'boolean',
          description: 'If true, spawn tracked background process and return procId/pid for later proc_kill (auto-terminates after 5 minutes).',
        },
      },
      required: ['command'],
    },
    riskLevel: 'mutating',
  },
  {
    name: 'terminal_session',
    qualifiedName: 'terminal_session',
    serverId: BUILTIN_SERVER_ID,
    serverName: BUILTIN_SERVER_NAME,
    description: 'Administrator-only real interactive PTY in the strict isolated workspace. Open and retain shell cwd, variables and files between calls; write approved exact shell input, resize, interrupt, or close with Tier 3 approval. Read actual combined PTY output or list without Tier 3 prompts. Runtime returns actual availableCommands; no host shell, credentials, or network sockets. Use native approved network and SSH tools for authorized host diagnostics. Output is a text receipt, not full-screen terminal emulation.',
    inputSchema: {type:'object',properties:{action:{type:'string',enum:['open','list','write','read','resize','interrupt','close']},sessionId:{type:'string',description:'Existing session ID for write, read, resize, interrupt and close.'},input:{type:'string',description:'Exact shell input for write; requires approval.'},submit:{type:'boolean',description:'Append Enter unless false; default true.'},rows:{type:'integer',description:'Resize to 5–100 rows.'},cols:{type:'integer',description:'Resize to 20–240 columns.'}},required:['action']},
    riskLevel:'mutating',
  },
  {
    name: 'proc_kill',
    qualifiedName: 'proc_kill',
    serverId: BUILTIN_SERVER_ID,
    serverName: BUILTIN_SERVER_NAME,
    description:
      'Terminate a tracked process previously started by proc_run using its procId or tracked pid.',
    inputSchema: {
      type: 'object',
      properties: {
        procId: {
          type: 'string',
          description: 'Tracked process ID returned by proc_run (e.g. "proc-...").',
        },
        pid: {
          type: 'integer',
          description: 'Tracked OS process ID returned by proc_run.',
        },
        signal: {
          type: 'string',
          enum: ['SIGTERM', 'SIGKILL', 'SIGINT'],
          description: 'POSIX signal to send (default "SIGTERM").',
        },
      },
    },
    riskLevel: 'mutating',
  },
  {
    name: 'net_check',
    qualifiedName: 'net_check',
    serverId: BUILTIN_SERVER_ID,
    serverName: BUILTIN_SERVER_NAME,
    description:
      'Measure real TCP/HTTP reachability, or bounded common TCP port scan on one allowlisted host. A host-only request uses scan mode; port numbers do not identify services.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['tcp', 'http', 'scan'],
          description: 'Check mode: tcp, http, or scan.',
        },
        host: {
          type: 'string',
          description: 'Target hostname or IP for TCP checks or one-host scan.',
        },
        port: {
          type: 'integer',
          description: 'Target TCP port (1-65535) for TCP checks.',
        },
        ports: { type: 'array', items: {type:'integer'}, description: 'Optional 1–128 distinct TCP ports in scan mode; omit to use common ports.' },
        url: {
          type: 'string',
          description: 'Full http:// or https:// URL for HTTP checks.',
        },
        method: {
          type: 'string',
          enum: ['HEAD', 'GET'],
          description: 'HTTP method for HTTP checks (default HEAD).',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Timeout in milliseconds (default 5000, max 15000).',
        },
      },
      required: ['mode'],
    },
    riskLevel: 'external',
  },
  {
    name: 'http_request',
    qualifiedName: 'http_request',
    serverId: BUILTIN_SERVER_ID,
    serverName: BUILTIN_SERVER_NAME,
    description:
      'Perform a real HTTP(S) request strictly against hosts matching NET_CHECK_ALLOWLIST with metadata blocking, manual redirects, and capped response output.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Target http:// or https:// URL matching the configured allowlist.',
        },
        method: {
          type: 'string',
          enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
          description: 'HTTP method (default "GET").',
        },
        headers: {
          type: 'object',
          description: 'Optional request headers map (string key/value pairs).',
        },
        body: {
          type: 'string',
          description: 'Optional request body string for POST/PUT/PATCH/DELETE (max 256 KB).',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Timeout in milliseconds (default 10000, max 30000).',
        },
        maxResponseBytes: {
          type: 'integer',
          description: 'Maximum response body bytes to capture (default 65536, max 131072).',
        },
      },
      required: ['url'],
    },
    riskLevel: 'external',
  },
  {
    name: 'ssh_exec',
    qualifiedName: 'ssh_exec',
    serverId: BUILTIN_SERVER_ID,
    serverName: BUILTIN_SERVER_NAME,
    description:
      'Execute a remote command via OpenSSH using host-stored keys/aliases against an explicitly allowlisted SSH target.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Allowlisted SSH host alias or user@host target (no raw keys accepted).',
        },
        command: {
          type: 'string',
          description: 'Command string to execute on the remote SSH target.',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Execution timeout in milliseconds (default 15000, max 60000).',
        },
      },
      required: ['target', 'command'],
    },
    riskLevel: 'mutating',
  },
];

// --- Tracked Subprocess Registry (for proc_run / proc_kill) ---

interface TrackedProcess {
  procId: string;
  pid: number;
  command: string;
  args: string[];
  cwd: string;
  child: ChildProcess;
  startedAt: number;
  exited: boolean;
  exitCode: number | null;
  signal: string | null;
  ttlTimer?: ReturnType<typeof setTimeout>;
}

const procRegistry = new Map<string, TrackedProcess>();

function cleanupTrackedProcess(procId: string): void {
  const entry = procRegistry.get(procId);
  if (!entry) return;
  if (entry.ttlTimer) {
    clearTimeout(entry.ttlTimer);
    entry.ttlTimer = undefined;
  }
}

export function shutdownTrackedProcesses(): void {
  for (const [procId, entry] of procRegistry.entries()) {
    cleanupTrackedProcess(procId);
    if (!entry.exited) {
      try {
        entry.child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }
  procRegistry.clear();
}

// --- Unified Diff Helper ---

function createUnifiedDiff(
  filePath: string,
  beforeText: string | null,
  afterText: string | null
): { diff: string; truncated: boolean } {
  const oldLines = beforeText === null ? [] : beforeText.split(/\r?\n/);
  const newLines = afterText === null ? [] : afterText.split(/\r?\n/);

  const headerOld = beforeText === null ? '--- /dev/null' : `--- a/${filePath}`;
  const headerNew = afterText === null ? '+++ /dev/null' : `+++ b/${filePath}`;

  if (beforeText === afterText) {
    return { diff: `${headerOld}\n${headerNew}\n(no changes)`, truncated: false };
  }

  // Find shared prefix and suffix to isolate changed hunk cleanly
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const contextBefore = Math.max(0, prefix - 3);
  const oldEnd = oldLines.length - suffix;
  const newEnd = newLines.length - suffix;
  const contextAfterOld = Math.min(oldLines.length, oldEnd + 3);
  const contextAfterNew = Math.min(newLines.length, newEnd + 3);

  const oldStartNum = oldLines.length === 0 ? 0 : contextBefore + 1;
  const oldCount = contextAfterOld - contextBefore;
  const newStartNum = newLines.length === 0 ? 0 : contextBefore + 1;
  const newCount = contextAfterNew - contextBefore;

  const lines: string[] = [
    headerOld,
    headerNew,
    `@@ -${oldStartNum},${oldCount} +${newStartNum},${newCount} @@`,
  ];

  for (let i = contextBefore; i < prefix; i++) {
    lines.push(` ${oldLines[i]}`);
  }
  for (let i = prefix; i < oldEnd; i++) {
    lines.push(`-${oldLines[i]}`);
  }
  for (let i = prefix; i < newEnd; i++) {
    lines.push(`+${newLines[i]}`);
  }
  for (let i = oldEnd; i < contextAfterOld; i++) {
    lines.push(` ${oldLines[i]}`);
  }

  const raw = lines.join('\n');
  if (raw.length > MAX_DIFF_CHARS) {
    return {
      diff: `${raw.slice(0, MAX_DIFF_CHARS)}\n... [diff truncated at ${MAX_DIFF_CHARS} chars]`,
      truncated: true,
    };
  }
  return { diff: raw, truncated: false };
}

// --- Sandbox Path & Symlink Containment Helpers ---

function parseCsvEnv(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function getEffectiveSandboxRootPath(): { rawPath: string; fromEnv: boolean } {
  const envRoot = (process.env.SANDBOX_ROOT ?? '').trim();
  if (envRoot) {
    return { rawPath: path.resolve(envRoot), fromEnv: true };
  }
  const stored = store.getBuiltinConfig().sandboxRoot.trim();
  if (stored) {
    return { rawPath: path.resolve(stored), fromEnv: false };
  }
  return { rawPath: path.resolve(process.cwd(), 'sandbox'), fromEnv: false };
}

function ensureSandboxRootReal(): string {
  const { rawPath, fromEnv } = getEffectiveSandboxRootPath();
  if (!fs.existsSync(rawPath)) {
    const isDefaultDir = !fromEnv && rawPath === path.resolve(process.cwd(), 'sandbox');
    if (isDefaultDir) {
      fs.mkdirSync(rawPath, { recursive: true, mode: 0o750 });
    } else {
      throw new Error(`Configured SANDBOX_ROOT does not exist on server: "${rawPath}"`);
    }
  }
  const stat = fs.statSync(rawPath);
  if (!stat.isDirectory()) {
    throw new Error(`Configured SANDBOX_ROOT is not a directory: "${rawPath}"`);
  }
  return fs.realpathSync(rawPath);
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

function assertNotServerInternalSecretPath(absPath: string): void {
  const appRoot = fs.realpathSync(process.cwd());
  const luluData = path.join(appRoot, '.lulu-data');
  if (isInsideRoot(luluData, absPath)) {
    throw new Error('Access to internal server auth/store directory (.lulu-data) is forbidden.');
  }
  const normalized = absPath.replace(/\\/g, '/').toLowerCase();
  const base = path.basename(absPath).toLowerCase();
  if (base === '.env' || base.startsWith('.env.')) {
    throw new Error('Access to environment secret files (.env*) is forbidden.');
  }
  if (
    /(?:^|\/)\.ssh(?:\/|$)/.test(normalized) ||
    /^(id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.pub)?$/.test(base) ||
    base === 'authorized_keys' ||
    /(?:^|\/)\.aws\/credentials$/.test(normalized) ||
    /\.(pem|key|p12|pfx)$/.test(base)
  ) {
    throw new Error('Access to SSH/private key or credential files is forbidden.');
  }
}

function resolveContainedPath(
  rawRelPath: unknown,
  opts: { mustExist: boolean; allowFinalSymlink?: boolean }
): { rootReal: string; targetAbs: string; relativePath: string } {
  const rootReal = ensureSandboxRootReal();
  const input = rawRelPath === undefined || rawRelPath === null ? '.' : String(rawRelPath);
  if (input.includes('\0')) {
    throw new Error('Path contains invalid null byte.');
  }

  const trimmed = input.trim() || '.';
  const candidate = path.resolve(rootReal, trimmed);

  if (!isInsideRoot(rootReal, candidate)) {
    throw new Error(
      `Path traversal blocked: "${trimmed}" resolves outside SANDBOX_ROOT.`
    );
  }

  // Walk every segment from rootReal down to candidate to catch any symlink escape
  const relFromRoot = path.relative(rootReal, candidate);
  if (relFromRoot) {
    const segments = relFromRoot.split(path.sep).filter(Boolean);
    let current = rootReal;
    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx];
      const isLast = idx === segments.length - 1;
      current = path.join(current, seg);
      if (fs.existsSync(current) || isSymlinkEntry(current)) {
        const lst = fs.lstatSync(current);
        if (lst.isSymbolicLink()) {
          if (isLast && opts.allowFinalSymlink) {
            // For fs_delete unlinking a symlink itself inside SANDBOX_ROOT
            assertNotServerInternalSecretPath(current);
            return {
              rootReal,
              targetAbs: current,
              relativePath: path.relative(rootReal, current) || '.',
            };
          }
          const resolvedLink = fs.realpathSync(current);
          if (!isInsideRoot(rootReal, resolvedLink)) {
            throw new Error(
              `Symlink escape blocked: "${trimmed}" points outside SANDBOX_ROOT.`
            );
          }
        }
      } else {
        break;
      }
    }
  }

  if (fs.existsSync(candidate)) {
    const finalReal = fs.realpathSync(candidate);
    if (!isInsideRoot(rootReal, finalReal)) {
      throw new Error(
        `Symlink escape blocked: "${trimmed}" resolves outside SANDBOX_ROOT.`
      );
    }
    assertNotServerInternalSecretPath(finalReal);
    return {
      rootReal,
      targetAbs: finalReal,
      relativePath: path.relative(rootReal, finalReal) || '.',
    };
  }

  if (opts.mustExist) {
    throw new Error(`ENOENT: Path "${trimmed}" does not exist inside SANDBOX_ROOT.`);
  }

  // For non-existent write targets, verify nearest existing ancestor is inside rootReal
  let ancestor = path.dirname(candidate);
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const ancestorReal = fs.realpathSync(ancestor);
  if (!isInsideRoot(rootReal, ancestorReal)) {
    throw new Error(
      `Parent path escape blocked: "${trimmed}" parent resolves outside SANDBOX_ROOT.`
    );
  }
  const remainder = path.relative(ancestor, candidate);
  const safeTarget = path.resolve(ancestorReal, remainder);
  if (!isInsideRoot(rootReal, safeTarget)) {
    throw new Error(`Path "${trimmed}" resolves outside SANDBOX_ROOT.`);
  }
  assertNotServerInternalSecretPath(safeTarget);

  return {
    rootReal,
    targetAbs: safeTarget,
    relativePath: path.relative(rootReal, safeTarget) || '.',
  };
}

function isSymlinkEntry(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

// --- Local Sandbox Tool Implementations ---

interface InternalToolResult {
  output: unknown;
  stdout?: string;
  stderr?: string;
  diff?: string;
  exitCode?: number | null;
  truncated?: boolean;
  pid?: number;
  procId?: string;
}

async function runFsRead(args: Record<string, unknown>): Promise<InternalToolResult> {
  if (typeof args.path !== 'string' || !args.path.trim()) {
    throw new Error('fs_read requires a non-empty "path" string.');
  }
  const { targetAbs, relativePath } = resolveContainedPath(args.path, { mustExist: true });
  const stat = await fs.promises.stat(targetAbs);
  if (stat.isDirectory()) {
    throw new Error(`EISDIR: "${relativePath}" is a directory. Use fs_list to inspect directories.`);
  }

  const fd = await fs.promises.open(targetAbs, 'r');
  try {
    const readLen = Math.min(stat.size, MAX_READ_BYTES);
    const buf = Buffer.alloc(readLen);
    if (readLen > 0) {
      await fd.read(buf, 0, readLen, 0);
    }
    const truncatedByBytes = stat.size > MAX_READ_BYTES;

    if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) {
      return {
        output: {
          path: relativePath,
          binary: true,
          sizeBytes: stat.size,
          message: 'File appears to be binary; UTF-8 text preview omitted.',
        },
        truncated: truncatedByBytes,
      };
    }

    const fullText = buf.toString('utf-8');
    const allLines = fullText.split(/\r?\n/);
    const startLine = Math.max(
      1,
      Number.isFinite(Number(args.startLine)) ? Math.floor(Number(args.startLine)) : 1
    );
    const maxLines = Math.min(
      2000,
      Math.max(1, Number.isFinite(Number(args.maxLines)) ? Math.floor(Number(args.maxLines)) : 400)
    );
    const slice = allLines.slice(startLine - 1, startLine - 1 + maxLines);
    const truncated = truncatedByBytes || startLine - 1 + slice.length < allLines.length;

    return {
      output: {
        path: relativePath,
        sizeBytes: stat.size,
        totalLinesRead: allLines.length,
        startLine,
        returnedLines: slice.length,
        truncated,
        content: slice.join('\n'),
      },
      truncated,
    };
  } finally {
    await fd.close();
  }
}

async function runFsWrite(
  args: Record<string, unknown>,
  opts: BuiltinExecOptions
): Promise<InternalToolResult> {
  if (typeof args.path !== 'string' || !args.path.trim()) {
    throw new Error('fs_write requires a non-empty "path" string.');
  }
  if (typeof args.content !== 'string') {
    throw new Error('fs_write requires a string "content" argument.');
  }

  const bytes = Buffer.byteLength(args.content, 'utf-8');
  if (bytes > MAX_WRITE_BYTES) {
    throw new Error(`Content exceeds maximum allowed write size of ${MAX_WRITE_BYTES} bytes.`);
  }

  const mode = args.mode === 'append' ? 'append' : 'overwrite';
  const createDirs = args.createDirs !== false;
  const { rootReal, targetAbs, relativePath } = resolveContainedPath(args.path, {
    mustExist: false,
  });

  if (targetAbs === rootReal) {
    throw new Error('Cannot write file content to the SANDBOX_ROOT directory itself.');
  }

  const parentDir = path.dirname(targetAbs);
  if (!fs.existsSync(parentDir)) {
    if (!createDirs) {
      throw new Error(`Parent directory does not exist for "${relativePath}" (createDirs=false).`);
    }
    await fs.promises.mkdir(parentDir, { recursive: true });
    const parentReal = fs.realpathSync(parentDir);
    if (!isInsideRoot(rootReal, parentReal)) {
      throw new Error('Parent directory resolved outside SANDBOX_ROOT after creation.');
    }
  }

  let beforeText: string | null = null;
  if (fs.existsSync(targetAbs)) {
    const lst = fs.lstatSync(targetAbs);
    if (lst.isDirectory()) {
      throw new Error(`EISDIR: Cannot overwrite directory "${relativePath}".`);
    }
    if (lst.isSymbolicLink()) {
      const realDest = fs.realpathSync(targetAbs);
      if (!isInsideRoot(rootReal, realDest)) {
        throw new Error(`Symlink write escape blocked for "${relativePath}".`);
      }
    }
    if (lst.size <= MAX_READ_BYTES) {
      beforeText = await fs.promises.readFile(targetAbs, 'utf-8');
    }
  }

  const afterText =
    mode === 'append' && beforeText !== null ? beforeText + args.content : args.content;

  if (mode === 'append') {
    await fs.promises.appendFile(targetAbs, args.content, 'utf-8');
  } else {
    await fs.promises.writeFile(targetAbs, args.content, 'utf-8');
  }

  const finalStat = await fs.promises.stat(targetAbs);
  const { diff, truncated } = createUnifiedDiff(relativePath, beforeText, afterText);
  opts.onChunk?.({ stream: 'diff', chunk: diff, truncated });

  return {
    output: {
      path: relativePath,
      mode,
      bytesWritten: bytes,
      totalSizeBytes: finalStat.size,
      diffTruncated: truncated,
    },
    diff,
    truncated,
  };
}

async function runFsEdit(
  args: Record<string, unknown>,
  opts: BuiltinExecOptions
): Promise<InternalToolResult> {
  if (typeof args.path !== 'string' || !args.path.trim()) {
    throw new Error('fs_edit requires a non-empty "path" string.');
  }
  if (typeof args.oldText !== 'string' || args.oldText.length === 0) {
    throw new Error('fs_edit requires a non-empty "oldText" string.');
  }
  if (typeof args.newText !== 'string') {
    throw new Error('fs_edit requires a string "newText" argument.');
  }

  const replaceAll = Boolean(args.replaceAll);
  const { targetAbs, relativePath } = resolveContainedPath(args.path, { mustExist: true });
  const stat = await fs.promises.stat(targetAbs);
  if (stat.isDirectory()) {
    throw new Error(`EISDIR: "${relativePath}" is a directory.`);
  }
  if (stat.size > MAX_WRITE_BYTES) {
    throw new Error(`File "${relativePath}" exceeds maximum editable size of ${MAX_WRITE_BYTES} bytes.`);
  }

  const rawBuf = await fs.promises.readFile(targetAbs);
  if (rawBuf.subarray(0, Math.min(rawBuf.length, 4096)).includes(0)) {
    throw new Error(`Cannot apply text edit to binary file "${relativePath}".`);
  }

  const oldText = args.oldText;
  const newText = args.newText;
  const beforeText = rawBuf.toString('utf-8');
  let matchCount = 0;
  let searchPos = 0;
  while (true) {
    const idx = beforeText.indexOf(oldText, searchPos);
    if (idx < 0) break;
    matchCount++;
    searchPos = idx + oldText.length;
  }

  if (matchCount === 0) {
    throw new Error(`oldText was not found in "${relativePath}".`);
  }
  if (matchCount > 1 && !replaceAll) {
    throw new Error(
      `oldText matched ${matchCount} locations in "${relativePath}". Provide more surrounding context or pass replaceAll: true.`
    );
  }

  const afterText = replaceAll
    ? beforeText.split(oldText).join(newText)
    : beforeText.replace(oldText, () => newText);

  if (Buffer.byteLength(afterText, 'utf-8') > MAX_WRITE_BYTES) {
    throw new Error(`Edited content exceeds maximum file size of ${MAX_WRITE_BYTES} bytes.`);
  }

  await fs.promises.writeFile(targetAbs, afterText, 'utf-8');
  const { diff, truncated } = createUnifiedDiff(relativePath, beforeText, afterText);
  opts.onChunk?.({ stream: 'diff', chunk: diff, truncated });

  return {
    output: {
      path: relativePath,
      replacements: replaceAll ? matchCount : 1,
      bytesBefore: Buffer.byteLength(beforeText, 'utf-8'),
      bytesAfter: Buffer.byteLength(afterText, 'utf-8'),
      diffTruncated: truncated,
    },
    diff,
    truncated,
  };
}

async function runFsDelete(
  args: Record<string, unknown>,
  opts: BuiltinExecOptions
): Promise<InternalToolResult> {
  if (typeof args.path !== 'string' || !args.path.trim()) {
    throw new Error('fs_delete requires a non-empty "path" string.');
  }
  const recursive = Boolean(args.recursive);
  const { rootReal, targetAbs, relativePath } = resolveContainedPath(args.path, {
    mustExist: true,
    allowFinalSymlink: true,
  });

  if (targetAbs === rootReal || relativePath === '.') {
    throw new Error('Refusing to delete SANDBOX_ROOT itself.');
  }

  const lst = await fs.promises.lstat(targetAbs);
  let targetType: 'file' | 'dir' | 'symlink' = 'file';
  let diff: string | undefined;

  if (lst.isSymbolicLink()) {
    targetType = 'symlink';
    await fs.promises.unlink(targetAbs);
    diff = `--- a/${relativePath} (symlink)\n+++ /dev/null\n@@ -1 +0,0 @@\n-[symlink deleted]`;
  } else if (lst.isDirectory()) {
    targetType = 'dir';
    const children = await fs.promises.readdir(targetAbs);
    if (children.length > 0 && !recursive) {
      throw new Error(
        `ENOTEMPTY: Directory "${relativePath}" is not empty. Pass recursive: true to delete it.`
      );
    }
    await fs.promises.rm(targetAbs, { recursive, force: false });
    diff = `--- a/${relativePath}/ (directory)\n+++ /dev/null\n@@ -1 +0,0 @@\n-[directory deleted${recursive ? ' recursively' : ''}]`;
  } else {
    targetType = 'file';
    let beforeText: string | null = null;
    if (lst.size <= MAX_READ_BYTES) {
      const buf = await fs.promises.readFile(targetAbs);
      if (!buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) {
        beforeText = buf.toString('utf-8');
      }
    }
    await fs.promises.unlink(targetAbs);
    if (beforeText !== null) {
      diff = createUnifiedDiff(relativePath, beforeText, null).diff;
    } else {
      diff = `--- a/${relativePath}\n+++ /dev/null\n@@ -1 +0,0 @@\n-[deleted ${lst.size} bytes]`;
    }
  }

  if (diff) {
    opts.onChunk?.({ stream: 'diff', chunk: diff });
  }

  return {
    output: {
      deleted: true,
      path: relativePath,
      type: targetType,
      recursive: targetType === 'dir' ? recursive : undefined,
    },
    diff,
  };
}

async function runFsList(args: Record<string, unknown>): Promise<InternalToolResult> {
  const { rootReal, targetAbs, relativePath } = resolveContainedPath(args.path ?? '.', {
    mustExist: true,
  });
  const stat = await fs.promises.stat(targetAbs);
  if (!stat.isDirectory()) {
    throw new Error(`ENOTDIR: "${relativePath}" is not a directory.`);
  }

  const recursive = Boolean(args.recursive);
  const maxEntries = Math.min(
    MAX_LIST_ENTRIES,
    Math.max(1, Number.isFinite(Number(args.maxEntries)) ? Math.floor(Number(args.maxEntries)) : 200)
  );

  interface Entry {
    path: string;
    type: 'file' | 'dir' | 'symlink';
    sizeBytes?: number;
    modifiedAt?: string;
  }

  const entries: Entry[] = [];
  let truncated = false;

  const walk = async (dirAbs: string) => {
    const dirents = await fs.promises.readdir(dirAbs, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const d of dirents) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      const childAbs = path.join(dirAbs, d.name);
      try {
        assertNotServerInternalSecretPath(childAbs);
      } catch {
        continue;
      }

      const rel = path.relative(rootReal, childAbs);
      if (d.isSymbolicLink()) {
        try {
          const linkReal = fs.realpathSync(childAbs);
          if (!isInsideRoot(rootReal, linkReal)) {
            continue;
          }
          entries.push({ path: rel, type: 'symlink' });
        } catch {
          // broken symlink
        }
        continue;
      }

      try {
        const st = await fs.promises.stat(childAbs);
        if (d.isDirectory()) {
          entries.push({
            path: rel,
            type: 'dir',
            modifiedAt: st.mtime.toISOString(),
          });
          if (recursive && entries.length < maxEntries) {
            await walk(childAbs);
          }
        } else {
          entries.push({
            path: rel,
            type: 'file',
            sizeBytes: st.size,
            modifiedAt: st.mtime.toISOString(),
          });
        }
      } catch {
        // skip unreadable entry
      }
    }
  };

  await walk(targetAbs);
  return {
    output: {
      root: relativePath,
      recursive,
      count: entries.length,
      truncated,
      entries,
    },
    truncated,
  };
}

function globPatternToRegex(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      out += '[^/]';
      i += 1;
    } else if (ch === '{') {
      const close = normalized.indexOf('}', i);
      if (close > i) {
        const parts = normalized
          .slice(i + 1, close)
          .split(',')
          .map((p) => p.replace(/[.+^${}()|[\]\\]/g, '\\$&'));
        out += `(?:${parts.join('|')})`;
        i = close + 1;
      } else {
        out += '\\{';
        i += 1;
      }
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  out += '$';
  return new RegExp(out);
}

async function runGlobFiles(
  args: Record<string, unknown>,
  opts: BuiltinExecOptions
): Promise<InternalToolResult> {
  if (typeof args.pattern !== 'string' || !args.pattern.trim()) {
    throw new Error('glob_files requires a non-empty "pattern" string.');
  }
  const pattern = args.pattern.trim();
  const maxResults = Math.min(
    MAX_LIST_ENTRIES,
    Math.max(1, Number.isFinite(Number(args.maxResults)) ? Math.floor(Number(args.maxResults)) : 200)
  );
  const { rootReal, targetAbs, relativePath } = resolveContainedPath(args.path ?? '.', {
    mustExist: true,
  });
  const st = await fs.promises.stat(targetAbs);
  if (!st.isDirectory()) {
    throw new Error(`ENOTDIR: "${relativePath}" is not a directory.`);
  }

  const regex = globPatternToRegex(pattern);
  const matches: Array<{ path: string; sizeBytes: number; modifiedAt: string }> = [];
  let truncated = false;

  const walk = async (dirAbs: string) => {
    if (opts.signal?.aborted) throw new Error('glob_files aborted.');
    if (matches.length >= maxResults) {
      truncated = true;
      return;
    }
    const dirents = await fs.promises.readdir(dirAbs, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const d of dirents) {
      if (opts.signal?.aborted) throw new Error('glob_files aborted.');
      if (matches.length >= maxResults) {
        truncated = true;
        return;
      }
      if (d.name === '.git' || d.name === 'node_modules' || d.name === '.lulu-data') continue;
      if (d.isSymbolicLink()) continue;

      const childAbs = path.join(dirAbs, d.name);
      try {
        assertNotServerInternalSecretPath(childAbs);
      } catch {
        continue;
      }

      if (d.isDirectory()) {
        await walk(childAbs);
      } else if (d.isFile()) {
        const relFromBase = path.relative(targetAbs, childAbs).split(path.sep).join('/');
        const relFromRoot = path.relative(rootReal, childAbs).split(path.sep).join('/');
        if (regex.test(relFromBase) || regex.test(relFromRoot)) {
          const fst = await fs.promises.stat(childAbs);
          matches.push({
            path: relFromRoot,
            sizeBytes: fst.size,
            modifiedAt: fst.mtime.toISOString(),
          });
        }
      }
    }
  };

  await walk(targetAbs);
  return {
    output: {
      pattern,
      basePath: relativePath,
      count: matches.length,
      truncated,
      files: matches,
    },
    truncated,
  };
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

async function runNodeSearchFallback(opts: {
  rootReal: string;
  targetAbs: string;
  pattern: string;
  glob?: string;
  caseSensitive: boolean;
  maxResults: number;
  signal?: AbortSignal;
}): Promise<{
  engine: string;
  matches: Array<{ path: string; line: number; text: string }>;
  truncated: boolean;
}> {
  const { rootReal, targetAbs, pattern, glob, caseSensitive, maxResults, signal } = opts;
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, caseSensitive ? '' : 'i');
  } catch (err) {
    throw new Error(
      `Invalid regular expression "${pattern}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const globRegex = glob ? globToRegex(glob) : null;
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let truncated = false;

  const scanFile = async (fileAbs: string) => {
    if (signal?.aborted) throw new Error('Search aborted.');
    if (matches.length >= maxResults) {
      truncated = true;
      return;
    }
    try {
      assertNotServerInternalSecretPath(fileAbs);
    } catch {
      return;
    }
    const baseName = path.basename(fileAbs);
    if (globRegex && !globRegex.test(baseName)) return;

    const st = await fs.promises.stat(fileAbs);
    if (st.size > MAX_WRITE_BYTES) return;
    const buf = await fs.promises.readFile(fileAbs);
    if (buf.subarray(0, Math.min(buf.length, 2048)).includes(0)) return;

    const rel = path.relative(rootReal, fileAbs);
    const lines = buf.toString('utf-8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i])) {
        matches.push({
          path: rel,
          line: i + 1,
          text: sanitizeTextOutput(lines[i], 300),
        });
        if (matches.length >= maxResults) {
          truncated = true;
          return;
        }
      }
    }
  };

  const walk = async (curAbs: string) => {
    if (signal?.aborted) throw new Error('Search aborted.');
    if (matches.length >= maxResults) {
      truncated = true;
      return;
    }
    const lst = await fs.promises.lstat(curAbs);
    if (lst.isSymbolicLink()) return;
    if (lst.isFile()) {
      await scanFile(curAbs);
      return;
    }
    if (!lst.isDirectory()) return;
    const dirents = await fs.promises.readdir(curAbs, { withFileTypes: true });
    for (const d of dirents) {
      if (d.name === '.git' || d.name === 'node_modules' || d.name === '.lulu-data') continue;
      if (d.isSymbolicLink()) continue;
      const child = path.join(curAbs, d.name);
      if (d.isDirectory()) {
        await walk(child);
      } else if (d.isFile()) {
        await scanFile(child);
      }
      if (matches.length >= maxResults) {
        truncated = true;
        return;
      }
    }
  };

  await walk(targetAbs);
  return {
    engine: 'node_fs_fallback (isolated ripgrep unavailable)',
    matches,
    truncated,
  };
}

async function runRgSearch(
  args: Record<string, unknown>,
  opts: BuiltinExecOptions
): Promise<InternalToolResult> {
  if (typeof args.pattern !== 'string' || !args.pattern.trim()) {
    throw new Error('rg_search requires a non-empty "pattern" string.');
  }
  const pattern = args.pattern;
  const caseSensitive = Boolean(args.caseSensitive);
  const glob = typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : undefined;
  const maxResults = Math.min(
    MAX_SEARCH_RESULTS,
    Math.max(1, Number.isFinite(Number(args.maxResults)) ? Math.floor(Number(args.maxResults)) : 50)
  );

  const { rootReal, targetAbs, relativePath } = resolveContainedPath(args.path ?? '.', {
    mustExist: true,
  });

  if (!RG_AVAILABLE||!isStrictLegacyWorkerReady()) {
    const res = await runNodeSearchFallback({
      rootReal,
      targetAbs,
      pattern,
      glob,
      caseSensitive,
      maxResults,
      signal: opts.signal,
    });
    const preview = res.matches
      .slice(0, 60)
      .map((m) => `${m.path}:${m.line}: ${m.text}`)
      .join('\n');
    if (preview) {
      opts.onChunk?.({ stream: 'stdout', chunk: preview, truncated: res.truncated });
    }
    return {
      output: {
        pattern,
        searchPath: relativePath,
        engine: res.engine,
        matchCount: res.matches.length,
        truncated: res.truncated,
        matches: res.matches,
      },
      stdout: preview || undefined,
      truncated: res.truncated,
    };
  }

  const rgArgs: string[] = [
    '--no-follow',
    '--line-number',
    '--with-filename',
    '--color=never',
    '--max-count',
    String(maxResults),
  ];
  if (!caseSensitive) rgArgs.push('--ignore-case');
  if (glob) rgArgs.push('--glob', glob);
  rgArgs.push('--', pattern, relativePath);

  return new Promise((resolve, reject) => {
    const child = spawnIsolatedProcess('rg', rgArgs, {
      cwd: rootReal,
      sandboxRoot: rootReal,
      isolateNetwork: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    const maxBytes = 2 * 1024 * 1024;
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, 15000);

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    };
    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      clearTimeout(timer);
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= maxBytes) return;
      const slice = chunk.subarray(0, Math.max(0, maxBytes - stdoutBytes));
      stdoutBytes += slice.byteLength;
      stdout += slice.toString('utf-8');
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 16384) {
        stderr += chunk.toString('utf-8');
      }
    });

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`rg_search failed: ${sanitizeTextOutput(err.message, 400)}`));
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (timedOut) {
        reject(new Error('rg_search timed out after 15000ms.'));
        return;
      }
      if (code !== 0 && code !== 1) {
        const msg = stderr.trim() || `exit code ${String(code)}`;
        reject(new Error(`rg_search failed: ${sanitizeTextOutput(msg, 400)}`));
        return;
      }
      const allLines = stdout.split(/\r?\n/).filter(Boolean);
      const truncated = allLines.length > maxResults;
      const lines = allLines.slice(0, maxResults);
      const matches = lines.map((line) => {
        const first = line.indexOf(':');
        const second = first >= 0 ? line.indexOf(':', first + 1) : -1;
        if (first > 0 && second > first) {
          return {
            path: line.slice(0, first),
            line: Number(line.slice(first + 1, second)) || 0,
            text: sanitizeTextOutput(line.slice(second + 1), 300),
          };
        }
        return { path: relativePath, line: 0, text: sanitizeTextOutput(line, 300) };
      });
      const preview = lines.slice(0, 60).join('\n');
      if (preview) {
        opts.onChunk?.({ stream: 'stdout', chunk: preview, truncated });
      }
      resolve({
        output: {
          pattern,
          searchPath: relativePath,
          engine: 'rg',
          matchCount: matches.length,
          truncated,
          matches,
        },
        stdout: preview || undefined,
        truncated,
      });
    });
  });
}

// --- OS-Isolated Subprocess Runner (proc_run / proc_kill) ---

async function runProcRun(
  args: Record<string, unknown>,
  opts: BuiltinExecOptions
): Promise<InternalToolResult> {
  if (typeof args.command !== 'string' || !args.command.trim()) {
    throw new Error('proc_run requires a non-empty "command" executable name.');
  }
  const command = args.command.trim();
  if (command.includes('\0') || /[\r\n]/.test(command)) {
    throw new Error('proc_run command contains invalid control characters.');
  }

  let cmdArgs: string[] = [];
  if (args.args !== undefined) {
    if (!Array.isArray(args.args)) {
      throw new Error('proc_run "args" must be an array of strings.');
    }
    if (args.args.length > 64) {
      throw new Error('proc_run accepts at most 64 arguments.');
    }
    cmdArgs = args.args.map((a) => {
      const s = String(a);
      if (s.includes('\0')) {
        throw new Error('proc_run arguments cannot contain null bytes.');
      }
      return s;
    });
  }

  const { rootReal, targetAbs: cwdAbs, relativePath: cwdRel } = resolveContainedPath(args.cwd ?? '.', {
    mustExist: true,
  });
  const cwdStat = await fs.promises.stat(cwdAbs);
  if (!cwdStat.isDirectory()) {
    throw new Error(`ENOTDIR: Working directory "${cwdRel}" is not a directory.`);
  }

  const timeoutMs = Math.min(
    60000,
    Math.max(500, Number.isFinite(Number(args.timeoutMs)) ? Math.floor(Number(args.timeoutMs)) : 15000)
  );
  const maxOutputBytes = Math.min(
    MAX_PROC_OUTPUT_HARD_CAP,
    Math.max(
      1024,
      Number.isFinite(Number(args.maxOutputBytes))
        ? Math.floor(Number(args.maxOutputBytes))
        : MAX_PROC_OUTPUT_BYTES
    )
  );
  const background = Boolean(args.background);

  const procId = `proc-${crypto.randomUUID().slice(0, 10)}`;
  const startedAt = Date.now();

  // Execute inside real OS-isolated, non-root worker with read-only rootfs, dropped caps,
  // isolated network namespace (--net), scrubbed env, and scoped SANDBOX_ROOT mount
  const child = spawnIsolatedProcess(command, cmdArgs, {
    cwd: cwdAbs,
    sandboxRoot: rootReal,
    isolateNetwork: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const tracked: TrackedProcess = {
    procId,
    pid: child.pid ?? 0,
    command,
    args: cmdArgs,
    cwd: cwdRel,
    child,
    startedAt,
    exited: false,
    exitCode: null,
    signal: null,
  };
  procRegistry.set(procId, tracked);

  let stdoutBuf = '';
  let stderrBuf = '';
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stdoutTruncated = false;
  let stderrTruncated = false;

  const appendStream = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
    const rawStr = chunk.toString('utf-8');
    if (stream === 'stdout') {
      if (stdoutTruncated) return;
      const remaining = maxOutputBytes - stdoutBytes;
      if (remaining <= 0) {
        stdoutTruncated = true;
        return;
      }
      const chunkBytes = Buffer.byteLength(rawStr, 'utf-8');
      if (chunkBytes <= remaining) {
        stdoutBuf += rawStr;
        stdoutBytes += chunkBytes;
        opts.onChunk?.({ stream: 'stdout', chunk: rawStr });
      } else {
        const sliced = Buffer.from(rawStr, 'utf-8').subarray(0, remaining).toString('utf-8');
        stdoutBuf += sliced;
        stdoutBytes = maxOutputBytes;
        stdoutTruncated = true;
        opts.onChunk?.({
          stream: 'stdout',
          chunk: `${sliced}\n... [stdout capped at ${maxOutputBytes} bytes]`,
          truncated: true,
        });
      }
    } else {
      if (stderrTruncated) return;
      const remaining = maxOutputBytes - stderrBytes;
      if (remaining <= 0) {
        stderrTruncated = true;
        return;
      }
      const chunkBytes = Buffer.byteLength(rawStr, 'utf-8');
      if (chunkBytes <= remaining) {
        stderrBuf += rawStr;
        stderrBytes += chunkBytes;
        opts.onChunk?.({ stream: 'stderr', chunk: rawStr });
      } else {
        const sliced = Buffer.from(rawStr, 'utf-8').subarray(0, remaining).toString('utf-8');
        stderrBuf += sliced;
        stderrBytes = maxOutputBytes;
        stderrTruncated = true;
        opts.onChunk?.({
          stream: 'stderr',
          chunk: `${sliced}\n... [stderr capped at ${maxOutputBytes} bytes]`,
          truncated: true,
        });
      }
    }
  };

  child.stdout?.on('data', (d: Buffer) => appendStream('stdout', d));
  child.stderr?.on('data', (d: Buffer) => appendStream('stderr', d));

  if (background) {
    return new Promise((resolve, reject) => {
      let settled = false;
      child.once('error', (err) => {
        tracked.exited = true;
        procRegistry.delete(procId);
        if (!settled) {
          settled = true;
          const code = (err as NodeJS.ErrnoException).code;
          reject(
            new Error(
              `Failed to spawn "${command}"${code ? ` (${code})` : ''}: ${err.message}`
            )
          );
        }
      });

      child.once('spawn', () => {
        tracked.pid = child.pid ?? 0;
        tracked.ttlTimer = setTimeout(() => {
          if (!tracked.exited) {
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore
            }
          }
        }, BACKGROUND_PROC_TTL_MS);

        child.once('close', (code, sig) => {
          tracked.exited = true;
          tracked.exitCode = code;
          tracked.signal = sig;
          cleanupTrackedProcess(procId);
        });

        if (!settled) {
          settled = true;
          resolve({
            output: {
              procId,
              pid: tracked.pid,
              command,
              args: cmdArgs,
              cwd: cwdRel,
              status: 'running',
              background: true,
              autoKillAfterMs: BACKGROUND_PROC_TTL_MS,
            },
            pid: tracked.pid,
            procId,
            exitCode: null,
          });
        }
      });
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;

    const killChild = (sig: NodeJS.Signals) => {
      if (!tracked.exited) {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild('SIGTERM');
      setTimeout(() => killChild('SIGKILL'), 1500);
    }, timeoutMs);

    const onAbort = () => {
      killChild('SIGTERM');
      setTimeout(() => killChild('SIGKILL'), 1000);
    };
    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      clearTimeout(timer);
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
      cleanupTrackedProcess(procId);
    };

    child.once('spawn', () => {
      tracked.pid = child.pid ?? 0;
    });

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      tracked.exited = true;
      cleanup();
      procRegistry.delete(procId);
      const code = (err as NodeJS.ErrnoException).code;
      reject(
        new Error(`Failed to spawn "${command}"${code ? ` (${code})` : ''}: ${err.message}`)
      );
    });

    child.once('close', (code, sig) => {
      if (settled) return;
      settled = true;
      tracked.exited = true;
      tracked.exitCode = code;
      tracked.signal = sig;
      cleanup();

      const durationMs = Date.now() - startedAt;
      const truncated = stdoutTruncated || stderrTruncated;

      if (timedOut) {
        const err = new Error(
          `Process "${command}" (pid ${tracked.pid}) timed out after ${durationMs}ms.`
        ) as Error & {
          stdout?: string;
          stderr?: string;
          exitCode?: number | null;
          truncated?: boolean;
          pid?: number;
          procId?: string;
        };
        err.stdout = stdoutBuf;
        err.stderr = stderrBuf;
        err.exitCode = code ?? 124;
        err.truncated = truncated;
        err.pid = tracked.pid;
        err.procId = procId;
        reject(err);
        return;
      }

      const payload = {
        procId,
        pid: tracked.pid,
        command,
        args: cmdArgs,
        cwd: cwdRel,
        exitCode: code,
        signal: sig,
        durationMs,
        stdout: stdoutBuf,
        stderr: stderrBuf,
        stdoutTruncated,
        stderrTruncated,
      };

      if (code !== 0) {
        const err = new Error(
          `Process "${command}" exited with code ${code ?? 'null'}${sig ? ` (signal ${sig})` : ''}${stderrBuf.trim() ? `: ${sanitizeTextOutput(stderrBuf.trim(), 300)}` : ''}`
        ) as Error & {
          output?: unknown;
          stdout?: string;
          stderr?: string;
          exitCode?: number | null;
          truncated?: boolean;
          pid?: number;
          procId?: string;
        };
        err.output = payload;
        err.stdout = stdoutBuf;
        err.stderr = stderrBuf;
        err.exitCode = code;
        err.truncated = truncated;
        err.pid = tracked.pid;
        err.procId = procId;
        reject(err);
        return;
      }

      resolve({
        output: payload,
        stdout: stdoutBuf,
        stderr: stderrBuf || undefined,
        exitCode: code,
        truncated,
        pid: tracked.pid,
        procId,
      });
    });
  });
}

async function runProcKill(args: Record<string, unknown>): Promise<InternalToolResult> {
  const procIdArg = typeof args.procId === 'string' ? args.procId.trim() : '';
  const pidArg =
    args.pid !== undefined && Number.isInteger(Number(args.pid)) ? Number(args.pid) : null;

  if (!procIdArg && pidArg === null) {
    throw new Error('proc_kill requires either "procId" or a tracked "pid" returned by proc_run.');
  }

  let entry: TrackedProcess | undefined;
  if (procIdArg) {
    entry = procRegistry.get(procIdArg);
  } else if (pidArg !== null) {
    for (const item of procRegistry.values()) {
      if (item.pid === pidArg) {
        entry = item;
        break;
      }
    }
  }

  if (!entry) {
    throw new Error(
      `No tracked proc_run process found for ${procIdArg ? `procId "${procIdArg}"` : `pid ${pidArg}`}. proc_kill can only terminate processes spawned via proc_run.`
    );
  }

  const rawSignal = typeof args.signal === 'string' ? args.signal.trim().toUpperCase() : 'SIGTERM';
  const sig: NodeJS.Signals =
    rawSignal === 'SIGKILL' ? 'SIGKILL' : rawSignal === 'SIGINT' ? 'SIGINT' : 'SIGTERM';

  if (entry.exited) {
    return {
      output: {
        procId: entry.procId,
        pid: entry.pid,
        signal: sig,
        killed: false,
        alreadyExited: true,
        exitCode: entry.exitCode,
      },
      exitCode: entry.exitCode,
      pid: entry.pid,
      procId: entry.procId,
    };
  }

  const killed = entry.child.kill(sig);
  cleanupTrackedProcess(entry.procId);

  return {
    output: {
      procId: entry.procId,
      pid: entry.pid,
      command: entry.command,
      signal: sig,
      killed,
      alreadyExited: false,
    },
    pid: entry.pid,
    procId: entry.procId,
  };
}

// --- Network Allowlist, net_check & http_request Implementations ---

function getEffectiveNetAllowlist(): string[] {
  const fromEnv = parseCsvEnv(process.env.NET_CHECK_ALLOWLIST);
  const fromStore = store.getBuiltinConfig().netAllowlist;
  return Array.from(new Set([...fromEnv, ...fromStore]));
}

async function resolveAndValidateNetTarget(
  hostname: string
): Promise<{ hostname: string; resolvedIp: string; resolvedIps: string[] }> {
  const allowlist = getEffectiveNetAllowlist();
  return validateEgressHost(hostname, {
    allowlist,
    requireAllowlist: true,
    allowLoopback: false,
    allowPrivate: false,
  });
}

async function runTcpCheck(
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<InternalToolResult> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid TCP port "${String(port)}". Port must be an integer between 1 and 65535.`);
  }
  const { hostname, resolvedIp } = await resolveAndValidateNetTarget(host);
  const started = Date.now();

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('TCP check aborted.'));
      return;
    }

    const socket = net.createConnection({ host: resolvedIp, port });
    let settled = false;

    const cleanup = () => {
      socket.removeAllListeners();
      socket.destroy();
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('TCP check aborted by client.'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    socket.setTimeout(timeoutMs);

    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      const latencyMs = Date.now() - started;
      cleanup();
      resolve({
        output: {
          reachable: true,
          mode: 'tcp',
          host: hostname,
          resolvedIp,
          port,
          latencyMs,
        },
      });
    });

    socket.once('timeout', () => {
      if (settled) return;
      settled = true;
      const latencyMs = Date.now() - started;
      cleanup();
      reject(
        new Error(
          `ETIMEDOUT: TCP connect to ${hostname} (${resolvedIp}:${port}) timed out after ${latencyMs}ms.`
        )
      );
    });

    socket.once('error', (err) => {
      if (settled) return;
      settled = true;
      const latencyMs = Date.now() - started;
      cleanup();
      const code = (err as NodeJS.ErrnoException).code ?? 'TCP_ERROR';
      reject(
        new Error(
          `${code}: TCP connect to ${hostname} (${resolvedIp}:${port}) failed after ${latencyMs}ms — ${err.message}`
        )
      );
    });
  });
}

async function runHttpCheck(
  rawUrl: string,
  method: 'HEAD' | 'GET',
  timeoutMs: number,
  signal?: AbortSignal
): Promise<InternalToolResult> {
  const allowlist = getEffectiveNetAllowlist();
  const started = Date.now();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  const { response: resp, finalUrl, hostname, resolvedIp } = await safeFetch(
    rawUrl,
    {
      method,
      signal: combined,
    },
    {
      allowlist,
      requireAllowlist: true,
      allowLoopback: false,
      allowPrivate: false,
      followRedirects: false,
    }
  );
  const latencyMs = Date.now() - started;
  const location = resp.headers.get('location') ?? undefined;
  const contentType = resp.headers.get('content-type') ?? undefined;

  // Validate redirect Location target if present so metadata/disallowed redirects are surfaced and blocked
  if (location && [301, 302, 303, 307, 308].includes(resp.status)) {
    const resolvedNext = new URL(location, finalUrl).toString();
    await validateEgressUrl(resolvedNext, {
      allowlist,
      requireAllowlist: true,
      allowLoopback: false,
      allowPrivate: false,
    });
  }

  let errorSummary: string | undefined;
  if (!resp.ok && method === 'GET') {
    const body = await resp.text().catch(() => '');
    errorSummary = sanitizeUpstreamErrorText(body, resp.status, resp.statusText).message;
  } else {
    await resp.body?.cancel().catch(() => {});
  }

  return {
    output: {
      reachable: true,
      mode: 'http',
      url: finalUrl,
      host: hostname,
      resolvedIp,
      method,
      status: resp.status,
      statusText: resp.statusText,
      ok: resp.ok,
      latencyMs,
      contentType,
      redirectLocation: location,
      ...(errorSummary ? { summary: errorSummary } : {}),
    },
  };
}

/** Same target policy is checked before approval and immediately before dispatch. */
export async function preflightBuiltinTool(name:string,args:Record<string,unknown>,role?:string):Promise<string|undefined>{
  if(name==='terminal_session')return role==='admin'?builtinArgumentError(name,args):'Persistent terminal requires an authenticated administrator.';
  if(name!=='net_check')return undefined;
  const error=builtinArgumentError(name,args);if(error)return error;
  if(args.mode==='scan'&&role!=='admin')return 'Port scans require an authenticated administrator.';
  try{
    if(args.mode==='http')await validateEgressUrl(args.url as string,{allowlist:getEffectiveNetAllowlist(),requireAllowlist:true,allowLoopback:false,allowPrivate:false});
    else await resolveAndValidateNetTarget(args.host as string);
    return undefined;
  }catch(err){return err instanceof Error?err.message:'Network target validation failed.';}
}
async function scanTcpPorts(host:string,ports:number[],signal?:AbortSignal):Promise<InternalToolResult>{
  const {hostname,resolvedIp}=await resolveAndValidateNetTarget(host);
  type Result={port:number;status:'open'|'closed'|'inconclusive';detail?:string};
  const results:Result[]=[];
  const probe=(port:number)=>new Promise<Result>(resolve=>{
    if(signal?.aborted){resolve({port,status:'inconclusive',detail:'cancelled'});return;}
    const socket=net.createConnection({host:resolvedIp,port});let done=false;
    const finish=(status:Result['status'],detail?:string)=>{if(done)return;done=true;signal?.removeEventListener('abort',abort);socket.destroy();resolve({port,status,...(detail?{detail}:{})});};
    const abort=()=>finish('inconclusive','cancelled');signal?.addEventListener('abort',abort,{once:true});socket.setTimeout(1500);
    socket.once('connect',()=>finish('open'));socket.once('timeout',()=>finish('inconclusive','timeout'));socket.once('error',(e:NodeJS.ErrnoException)=>finish(e.code==='ECONNREFUSED'?'closed':'inconclusive',e.code||'socket error'));
  });
  for(let i=0;i<ports.length;i+=16){if(signal?.aborted)throw Error('Port scan cancelled.');results.push(...await Promise.all(ports.slice(i,i+16).map(probe)));}
  if(signal?.aborted)throw Error('Port scan cancelled.');
  return {output:{mode:'scan',host:hostname,resolvedIp,scannedPorts:ports,openPorts:results.filter(r=>r.status==='open').map(r=>r.port),closedPorts:results.filter(r=>r.status==='closed').map(r=>r.port),inconclusivePorts:results.filter(r=>r.status==='inconclusive'),note:'TCP reachability only; open port numbers do not establish a service identity.'}};
}
async function runNetCheck(args:Record<string,unknown>,opts:BuiltinExecOptions):Promise<InternalToolResult>{
  args=prepareBuiltinArguments('net_check',args);const error=builtinArgumentError('net_check',args);if(error)throw Error(error);
  if(args.mode==='scan')return scanTcpPorts(args.host as string,args.ports as number[],opts.signal);
  const timeoutMs=Math.min(15000,Math.max(200,Number.isFinite(Number(args.timeoutMs))?Math.floor(Number(args.timeoutMs)):5000));
  if(args.mode==='tcp')return runTcpCheck(args.host as string,args.port as number,timeoutMs,opts.signal);
  return runHttpCheck((args.url as string).trim(),args.method==='GET'?'GET':'HEAD',timeoutMs,opts.signal);
}

const ALLOWED_HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const BLOCKED_REQ_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding']);

async function runHttpRequest(
  args: Record<string, unknown>,
  opts: BuiltinExecOptions
): Promise<InternalToolResult> {
  if (typeof args.url !== 'string' || !args.url.trim()) {
    throw new Error('http_request requires a non-empty "url" string.');
  }

  const method =
    typeof args.method === 'string' ? args.method.trim().toUpperCase() : 'GET';
  if (!ALLOWED_HTTP_METHODS.has(method)) {
    throw new Error(`Unsupported HTTP method "${method}".`);
  }

  const timeoutMs = Math.min(
    30000,
    Math.max(500, Number.isFinite(Number(args.timeoutMs)) ? Math.floor(Number(args.timeoutMs)) : 10000)
  );
  const maxRespBytes = Math.min(
    MAX_PROC_OUTPUT_HARD_CAP,
    Math.max(
      1024,
      Number.isFinite(Number(args.maxResponseBytes))
        ? Math.floor(Number(args.maxResponseBytes))
        : MAX_HTTP_RESP_BYTES
    )
  );

  const reqHeaders: Record<string, string> = {};
  if (args.headers && typeof args.headers === 'object' && !Array.isArray(args.headers)) {
    for (const [k, v] of Object.entries(args.headers as Record<string, unknown>)) {
      const cleanK = k.trim();
      if (!cleanK || BLOCKED_REQ_HEADERS.has(cleanK.toLowerCase())) continue;
      if (/[\r\n]/.test(cleanK)) continue;
      const val = String(v ?? '').replace(/[\r\n]+/g, ' ');
      reqHeaders[cleanK] = val;
    }
  }

  let bodyStr: string | undefined;
  if (args.body !== undefined && args.body !== null && method !== 'GET' && method !== 'HEAD') {
    bodyStr = typeof args.body === 'string' ? args.body : JSON.stringify(args.body);
    if (Buffer.byteLength(bodyStr, 'utf-8') > MAX_HTTP_REQ_BYTES) {
      throw new Error(`Request body exceeds maximum allowed size of ${MAX_HTTP_REQ_BYTES} bytes.`);
    }
  }

  const allowlist = getEffectiveNetAllowlist();
  const started = Date.now();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

  // Enforce DNS resolution + allowlist + metadata block on initial URL AND every redirect hop
  const { response: resp, finalUrl, hostname, resolvedIp } = await safeFetch(
    args.url.trim(),
    {
      method,
      headers: reqHeaders,
      body: bodyStr,
      signal: combined,
    },
    {
      allowlist,
      requireAllowlist: true,
      allowLoopback: false,
      allowPrivate: false,
      followRedirects: true,
      maxRedirects: 5,
      allowCrossOriginRedirect: true,
    }
  );
  const parsed = new URL(finalUrl);

  const respHeaders: Record<string, string> = {};
  resp.headers.forEach((value, key) => {
    if (key.toLowerCase() !== 'set-cookie') {
      respHeaders[key] = value;
    }
  });

  let bodyText = '';
  let bytesRead = 0;
  let truncated = false;

  if (method !== 'HEAD' && resp.body) {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = maxRespBytes - bytesRead;
        if (remaining <= 0) {
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        if (value.byteLength <= remaining) {
          bytesRead += value.byteLength;
          const piece = decoder.decode(value, { stream: true });
          bodyText += piece;
          opts.onChunk?.({ stream: 'stdout', chunk: piece });
        } else {
          const sliced = value.subarray(0, remaining);
          bytesRead += sliced.byteLength;
          const piece = decoder.decode(sliced, { stream: false });
          bodyText += piece;
          truncated = true;
          opts.onChunk?.({
            stream: 'stdout',
            chunk: `${piece}\n... [HTTP response capped at ${maxRespBytes} bytes]`,
            truncated: true,
          });
          await reader.cancel().catch(() => {});
          break;
        }
      }
      if (!truncated) {
        const tail = decoder.decode();
        if (tail) {
          bodyText += tail;
          opts.onChunk?.({ stream: 'stdout', chunk: tail });
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  const latencyMs = Date.now() - started;

  return {
    output: {
      url: parsed.toString(),
      host: hostname,
      resolvedIp,
      method,
      status: resp.status,
      statusText: resp.statusText,
      ok: resp.ok,
      latencyMs,
      headers: respHeaders,
      bytesRead,
      truncated,
      body: bodyText,
    },
    stdout: bodyText || undefined,
    truncated,
  };
}

// --- Server-Side SSH Exec Implementation (Host Keys/Aliases + Explicit Target Allowlist) ---

function getEffectiveSshAllowlist(): string[] {
  const fromEnv = parseCsvEnv(process.env.SSH_TARGET_ALLOWLIST);
  const fromStore = store.getBuiltinConfig().sshAllowlist;
  return Array.from(new Set([...fromEnv, ...fromStore]));
}

async function runSshExec(
  args: Record<string, unknown>,
  opts: BuiltinExecOptions
): Promise<InternalToolResult> {
  if (typeof args.target !== 'string' || !args.target.trim()) {
    throw new Error('ssh_exec requires a non-empty "target" host alias or user@host.');
  }
  if (typeof args.command !== 'string' || !args.command.trim()) {
    throw new Error('ssh_exec requires a non-empty "command" string.');
  }

  const target = args.target.trim();
  const command = args.command;
  if (target.startsWith('-') || !/^[a-zA-Z0-9._@-]+$/.test(target)) {
    throw new Error(
      `Invalid SSH target "${target}". Targets cannot start with "-" or contain spaces/special shell characters.`
    );
  }
  if (command.includes('\0') || command.length > 4096) {
    throw new Error('SSH command contains null bytes or exceeds the 4096-character limit.');
  }

  const allowlist = getEffectiveSshAllowlist();
  if (allowlist.length === 0) {
    throw new Error(
      'SSH target allowlist is empty. Configure SSH_TARGET_ALLOWLIST or add allowed host aliases in Settings > MCP Tool Connector.'
    );
  }

  const isAllowed = allowlist.some((item) => item.toLowerCase() === target.toLowerCase());
  if (!isAllowed) {
    throw new Error(`SSH target "${target}" is not permitted by SSH_TARGET_ALLOWLIST.`);
  }

  if (!SSH_AVAILABLE) {
    throw new Error(
      'OpenSSH client binary ("ssh") is not installed on the server host (ENOENT). Install openssh-client on the host to execute ssh_exec.'
    );
  }

  const timeoutMs = Math.min(
    60000,
    Math.max(1000, Number.isFinite(Number(args.timeoutMs)) ? Math.floor(Number(args.timeoutMs)) : 15000)
  );

  // Resolve and pin SSH target IP server-side (blocks cloud metadata & prevents DNS rebinding).
  // Supports explicit `user@host`, raw `host`, or SSH config alias with `HostName` directive.
  const rawHostPart = target.includes('@') ? target.slice(target.lastIndexOf('@') + 1) : target;
  let hostToResolve = rawHostPart;
  const configPath = (process.env.SSH_CONFIG_PATH ?? '').trim();
  const readOnlyBindPaths: string[] = [];

  if (configPath) {
    if (!fs.existsSync(configPath)) {
      throw new Error(`Configured SSH_CONFIG_PATH does not exist on server: "${configPath}"`);
    }
    readOnlyBindPaths.push(configPath);
    // If target matches a Host alias in SSH_CONFIG_PATH, extract its HostName so we can validate & pin it
    try {
      const cfgLines = fs.readFileSync(configPath, 'utf-8').split(/\r?\n/);
      let inMatchingBlock = false;
      for (const rawLine of cfgLines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const hostMatch = line.match(/^Host\s+(.+)$/i);
        if (hostMatch) {
          const patterns = hostMatch[1].trim().split(/\s+/);
          inMatchingBlock = patterns.some((p) => p.toLowerCase() === rawHostPart.toLowerCase());
          continue;
        }
        if (inMatchingBlock) {
          const hnMatch = line.match(/^HostName\s+(\S+)$/i);
          if (hnMatch) {
            hostToResolve = hnMatch[1];
            break;
          }
        }
      }
    } catch {
      // Fall back to resolving rawHostPart
    }
  }

  const pinnedSsh = await validateEgressHost(hostToResolve, {
    allowLoopback: true,
    allowPrivate: true,
  });

  const sshArgs: string[] = [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ForwardAgent=no',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'PermitLocalCommand=no',
    '-o',
    `HostName=${pinnedSsh.resolvedIp}`,
    '-o',
    `HostKeyAlias=${rawHostPart}`,
  ];

  if (configPath) {
    sshArgs.push('-F', configPath);
  }

  const identityFile = (process.env.SSH_IDENTITY_FILE ?? '').trim();
  if (identityFile) {
    if (!fs.existsSync(identityFile)) {
      throw new Error(`Configured SSH_IDENTITY_FILE does not exist on server: "${identityFile}"`);
    }
    readOnlyBindPaths.push(identityFile);
    sshArgs.push('-i', identityFile, '-o', 'IdentitiesOnly=yes');
  }

  const hostKnownHosts = path.join(os.homedir(), '.ssh', 'known_hosts');
  if (fs.existsSync(hostKnownHosts)) {
    readOnlyBindPaths.push(hostKnownHosts);
    sshArgs.push('-o', `UserKnownHostsFile=${hostKnownHosts}`);
  }

  sshArgs.push('--', target, command);
  const started = Date.now();

  return new Promise((resolve, reject) => {
    const child = spawnIsolatedProcess('ssh', sshArgs, {
      sandboxRoot: ensureSandboxRootReal(),
      useNamespaces: true,
      isolateNetwork: false,
      readOnlyBindPaths,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, timeoutMs);

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    };
    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      clearTimeout(timer);
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutTruncated) return;
      const text = chunk.toString('utf-8');
      const rem = MAX_SSH_STDOUT - stdoutBytes;
      if (rem <= 0) {
        stdoutTruncated = true;
        return;
      }
      const bLen = Buffer.byteLength(text, 'utf-8');
      if (bLen <= rem) {
        stdoutBuf += text;
        stdoutBytes += bLen;
        opts.onChunk?.({ stream: 'stdout', chunk: text });
      } else {
        const sliced = Buffer.from(text, 'utf-8').subarray(0, rem).toString('utf-8');
        stdoutBuf += sliced;
        stdoutBytes = MAX_SSH_STDOUT;
        stdoutTruncated = true;
        opts.onChunk?.({
          stream: 'stdout',
          chunk: `${sliced}\n... [SSH stdout capped at ${MAX_SSH_STDOUT} bytes]`,
          truncated: true,
        });
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrTruncated) return;
      const text = chunk.toString('utf-8');
      const rem = MAX_SSH_STDERR - stderrBytes;
      if (rem <= 0) {
        stderrTruncated = true;
        return;
      }
      const bLen = Buffer.byteLength(text, 'utf-8');
      if (bLen <= rem) {
        stderrBuf += text;
        stderrBytes += bLen;
        opts.onChunk?.({ stream: 'stderr', chunk: text });
      } else {
        const sliced = Buffer.from(text, 'utf-8').subarray(0, rem).toString('utf-8');
        stderrBuf += sliced;
        stderrBytes = MAX_SSH_STDERR;
        stderrTruncated = true;
        opts.onChunk?.({
          stream: 'stderr',
          chunk: `${sliced}\n... [SSH stderr capped at ${MAX_SSH_STDERR} bytes]`,
          truncated: true,
        });
      }
    });

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        reject(new Error('OpenSSH client binary ("ssh") was not found on server host (ENOENT).'));
        return;
      }
      reject(new Error(`SSH spawn failed on "${target}": ${err.message}`));
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const durationMs = Date.now() - started;
      const truncated = stdoutTruncated || stderrTruncated;

      if (timedOut) {
        const err = new Error(
          `SSH command on "${target}" timed out after ${durationMs}ms.${stderrBuf.trim() ? ` stderr: ${sanitizeTextOutput(stderrBuf.trim(), 300)}` : ''}`
        ) as Error & { stdout?: string; stderr?: string; exitCode?: number | null; truncated?: boolean };
        err.stdout = stdoutBuf;
        err.stderr = stderrBuf;
        err.exitCode = code ?? 124;
        err.truncated = truncated;
        reject(err);
        return;
      }

      if (code !== 0) {
        const err = new Error(
          `SSH exited with code ${code ?? 255} on "${target}"${stderrBuf.trim() ? `: ${sanitizeTextOutput(stderrBuf.trim(), 300)}` : ''}`
        ) as Error & { stdout?: string; stderr?: string; exitCode?: number | null; truncated?: boolean };
        err.stdout = stdoutBuf;
        err.stderr = stderrBuf;
        err.exitCode = code ?? 255;
        err.truncated = truncated;
        reject(err);
        return;
      }

      resolve({
        output: {
          target,
          exitCode: 0,
          durationMs,
          stdout: stdoutBuf,
          stderr: stderrBuf,
          truncated,
        },
        stdout: stdoutBuf,
        stderr: stderrBuf || undefined,
        exitCode: 0,
        truncated,
      });
    });
  });
}

// --- Public BuiltinToolsManager ---

let ptyProbe:{key:string;checked:number;ready:boolean}|undefined;
function toolExecutable(name:string):boolean{
  if(name==='terminal_session'){
    const key=JSON.stringify([process.env.SANDBOX_ROOT,process.env.LULU_WORKER_ROOTFS,process.env.LULU_DATA_DIR]);
    if(!ptyProbe||ptyProbe.key!==key||Date.now()-ptyProbe.checked>5000){
      ptyProbe={key,checked:Date.now(),ready:getPtyBoundary().activeStrategy==='bubblewrap_mount_net_seccomp'};
    }
    return ptyProbe.ready;
  }
  if(name==='proc_run'||name==='proc_kill')return isStrictLegacyWorkerReady();
  if(name==='ssh_exec')return isStrictLegacyWorkerReady()&&SSH_AVAILABLE;
  return true;
}
class BuiltinToolsManager {
  getTools(): McpToolDefinition[] {
    return BUILTIN_TOOL_DEFINITIONS.filter(t=>toolExecutable(t.name)).map((t) => ({
      ...t,
      securityTier: classifyToolSecurityTier(t.name, t.riskLevel),
    }));
  }

  resolveTool(nameOrQualified: string): McpToolDefinition | null {
    const found = BUILTIN_TOOL_DEFINITIONS.find(
      (t) => t.name === nameOrQualified || t.qualifiedName === nameOrQualified
    );
    if (!found||!toolExecutable(found.name)) return null;
    return {
      ...found,
      securityTier: classifyToolSecurityTier(found.name, found.riskLevel),
    };
  }

  getConfig(): BuiltinToolsConfig {
    return store.getBuiltinConfig();
  }

  updateConfig(input: Partial<BuiltinToolsConfig>): {
    config?: BuiltinToolsConfig;
    runtime?: BuiltinToolsRuntimeInfo;
    error?: string;
  } {
    const res = store.updateBuiltinConfig(input);
    if (res.error || !res.config) {
      return { error: res.error };
    }
    return {
      config: res.config,
      runtime: this.getRuntimeInfo(),
    };
  }

  getRuntimeInfo(): BuiltinToolsRuntimeInfo {
    const { rawPath, fromEnv } = getEffectiveSandboxRootPath();
    const caps = getWorkerIsolationCapabilities();
    return {
      effectiveSandboxRoot: rawPath,
      sandboxRootFromEnv: fromEnv,
      effectiveNetAllowlist: getEffectiveNetAllowlist(),
      effectiveSshAllowlist: getEffectiveSshAllowlist(),
      sshConfigPathSet: Boolean((process.env.SSH_CONFIG_PATH ?? '').trim()),
      sshIdentityFileSet: Boolean((process.env.SSH_IDENTITY_FILE ?? '').trim()),
      rgBinaryAvailable: RG_AVAILABLE,
      sshBinaryAvailable: SSH_AVAILABLE,
      workerIsolationStrategy: isStrictLegacyWorkerReady()?caps.activeStrategy:'blocked (legacy strict worker unavailable)',
      workerNonRoot: caps.nonRoot,
      workerReadOnlyRootfs: caps.readOnlyRootfs,
      workerCapsDropped: caps.capsDropped,
      workerNetworkIsolated: caps.networkIsolated,
    };
  }

  async executeTool(
    nameOrQualified: string,
    args: Record<string, unknown>,
    optsOrSignal?: AbortSignal | BuiltinExecOptions
  ): Promise<BuiltinExecResult> {
    const opts: BuiltinExecOptions =
      optsOrSignal && 'aborted' in optsOrSignal
        ? { signal: optsOrSignal }
        : (optsOrSignal as BuiltinExecOptions | undefined) ?? {};

    const started = Date.now();
    const def = this.resolveTool(nameOrQualified);
    if (!def) {
      return {
        ok: false,
        toolName: nameOrQualified,
        serverName: BUILTIN_SERVER_NAME,
        error: `Built-in tool "${nameOrQualified}" is not registered.`,
        durationMs: Date.now() - started,
      };
    }

    // Non-bypassable backend floor: block credential-exfiltration arguments before execution
    const exfil = checkCredentialExfiltration(def.name, args);
    if (exfil.blocked) {
      return {
        ok: false,
        toolName: def.name,
        serverName: BUILTIN_SERVER_NAME,
        error: exfil.reason || 'Blocked by credential-exfiltration policy.',
        durationMs: Date.now() - started,
      };
    }

    try {
      let res: InternalToolResult;
      switch (def.name) {
        case 'fs_read':
          res = await runFsRead(args);
          break;
        case 'fs_write':
          res = await runFsWrite(args, opts);
          break;
        case 'fs_edit':
          res = await runFsEdit(args, opts);
          break;
        case 'fs_list':
          res = await runFsList(args);
          break;
        case 'fs_delete':
          res = await runFsDelete(args, opts);
          break;
        case 'rg_search':
          res = await runRgSearch(args, opts);
          break;
        case 'glob_files':
          res = await runGlobFiles(args, opts);
          break;
        case 'proc_run':
          res = await runProcRun(args, opts);
          break;
        case 'terminal_session':
          res={output:await runTerminalSession(args,opts.actor)};break;
        case 'proc_kill':
          res = await runProcKill(args);
          break;
        case 'net_check':
          res = await runNetCheck(args, opts);
          break;
        case 'http_request':
          res = await runHttpRequest(args, opts);
          break;
        case 'ssh_exec':
          res = await runSshExec(args, opts);
          break;
        default:
          throw new Error(`Unsupported built-in tool "${def.name}".`);
      }

      return {
        ok: true,
        toolName: def.name,
        serverName: BUILTIN_SERVER_NAME,
        output: res.output,
        stdout: res.stdout,
        stderr: res.stderr,
        diff: res.diff,
        exitCode: res.exitCode,
        truncated: res.truncated,
        pid: res.pid,
        procId: res.procId,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const rich = err as Error & {
        output?: unknown;
        stdout?: string;
        stderr?: string;
        exitCode?: number | null;
        truncated?: boolean;
        pid?: number;
        procId?: string;
      };
      return {
        ok: false,
        toolName: def.name,
        serverName: BUILTIN_SERVER_NAME,
        output: rich?.output,
        stdout: rich?.stdout,
        stderr: rich?.stderr,
        exitCode: rich?.exitCode,
        truncated: rich?.truncated,
        pid: rich?.pid,
        procId: rich?.procId,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - started,
      };
    }
  }
}

export const builtinToolsManager = new BuiltinToolsManager();
