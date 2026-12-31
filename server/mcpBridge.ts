import type { ChildProcessWithoutNullStreams } from 'child_process';
import path from 'path';
import type {
  McpServerConfig,
  McpServerStatus,
  McpToolDefinition,
  ToolsSnapshot,
} from '../src/shared/types.ts';
import { safeFetch } from './egress.ts';
import {redactMcpError} from './mcpSecretVault.ts';
import { spawnIsolatedProcess } from './osWorker.ts';
import { sanitizeTextOutput, sanitizeUpstreamErrorText } from './sanitize.ts';
import { classifyToolRisk, classifyToolSecurityTier } from './shield.ts';
import { validateServiceUrl } from './store.ts';

export function interpretMcpCallResult(result:unknown):{ok:boolean;output:unknown;error?:string;pendingApproval?:boolean}{
  if(!result||typeof result!=='object'||Array.isArray(result))return {ok:false,output:result,error:'MCP returned an invalid tool result.'};
  const value=result as Record<string,unknown>;const structured=value.structuredContent as Record<string,unknown>|undefined;
  if(structured?.state==='approval_pending'||value.state==='approval_pending')return {ok:false,output:result,pendingApproval:true,error:'External approval required. Execution has not been verified; do not submit again.'};
  if(value.isError===true||structured?.ok===false)return {ok:false,output:result,error:'MCP tool reported an unsuccessful result.'};
  if(!Array.isArray(value.content)&&!structured)return {ok:false,output:result,error:'MCP returned no tool result content.'};
  return {ok:true,output:result};
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface McpRawTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

function sanitizeToolAlias(serverId: string, toolName: string): string {
  const safeServer = serverId.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 20);
  const safeTool = toolName.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 40);
  return `${safeServer}__${safeTool}`;
}

function resolveMcpWorkerSandboxRoot(): string {
  const envRoot = (process.env.SANDBOX_ROOT ?? '').trim();
  if (envRoot) return path.resolve(envRoot);
  return path.resolve(process.cwd(), 'sandbox');
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class StdioMcpConnection {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private stderrChunks: string[] = [];
  private closed = false;
  public lastError?: string;
  public status: 'connected' | 'failed' | 'disconnected' = 'disconnected';
  public tools: McpToolDefinition[] = [];
  public lastCheckedAt = new Date().toISOString();

  constructor(public config: McpServerConfig) {}

  async connect(): Promise<void> {
    this.close();
    this.closed = false;
    this.stderrChunks = [];
    this.lastError = undefined;
    this.lastCheckedAt = new Date().toISOString();

    if (!this.config.enabled) {
      this.status = 'disconnected';
      this.tools = [];
      return;
    }

    const command = (this.config.command ?? '').trim();
    if (!command) {
      this.status = 'failed';
      this.lastError = 'No command configured for stdio MCP server.';
      this.tools = [];
      return;
    }

    try {
      // Spawn inside real OS-isolated non-root worker with read-only rootfs, dropped caps,
      // scrubbed environment, and isolated network namespace by default (unless allowNetwork is true).
      const sandboxRoot = resolveMcpWorkerSandboxRoot();
      const proc = spawnIsolatedProcess(command, this.config.args ?? [], {
        cwd: sandboxRoot,
        stdio: ['pipe', 'pipe', 'pipe'],
        envAllowlist: this.config.envAllowlist,
        sandboxRoot,
        isolateNetwork: !this.config.allowNetwork,
      }) as ChildProcessWithoutNullStreams;
      this.proc = proc;

      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => {
          proc.off('error', onErr);
          resolve();
        };
        const onErr = (err: Error) => {
          proc.off('spawn', onSpawn);
          reject(err);
        };
        proc.once('spawn', onSpawn);
        proc.once('error', onErr);
      });

      proc.stdout.setEncoding('utf-8');
      proc.stdout.on('data', (chunk: string) => this.handleStdout(chunk));

      proc.stderr.setEncoding('utf-8');
      proc.stderr.on('data', (chunk: string) => {
        this.stderrChunks.push(chunk);
        if (this.stderrChunks.length > 20) this.stderrChunks.shift();
      });

      proc.on('exit', (code, signal) => {
        if (!this.closed) {
          const stderrText = sanitizeTextOutput(this.stderrChunks.join(''), 400);
          const detail = stderrText ? `: ${stderrText}` : '';
          this.status = 'failed';
          this.lastError = `MCP process exited (code=${String(code)}, signal=${String(signal)})${detail}`;
          this.rejectAllPending(new Error(this.lastError));
        }
        this.proc = null;
      });

      proc.on('error', (err) => {
        this.status = 'failed';
        this.lastError = sanitizeTextOutput(err.message, 400);
        this.rejectAllPending(err);
      });

      await this.sendRpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'Lulu Chat', version: '1.0.0' },
      });

      this.sendNotification('notifications/initialized', {});
      await this.refreshTools();
      this.status = 'connected';
      this.lastCheckedAt = new Date().toISOString();
    } catch (err) {
      const stderrText = sanitizeTextOutput(this.stderrChunks.join(''), 400);
      const baseMsg = sanitizeTextOutput(err instanceof Error ? err.message : String(err), 400);
      this.status = 'failed';
      this.lastError = stderrText ? `${baseMsg} — stderr: ${stderrText}` : baseMsg;
      this.tools = [];
      this.lastCheckedAt = new Date().toISOString();
      this.close(false);
    }
  }

  private handleStdout(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue;
      }
      if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(
            new Error(
              `MCP JSON-RPC error ${msg.error.code ?? ''}: ${msg.error.message ?? 'Unknown error'}`
            )
          );
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.proc || this.proc.stdin.destroyed) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    this.proc.stdin.write(payload);
  }

  private sendRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 20000
  ): Promise<unknown> {
    if (!this.proc || this.proc.stdin.destroyed) {
      return Promise.reject(new Error(`MCP server "${this.config.name}" process is not running.`));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc!.stdin.write(payload, (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async refreshTools(): Promise<McpToolDefinition[]> {
    const res = (await this.sendRpc('tools/list', {})) as { tools?: McpRawTool[] };
    const rawTools = Array.isArray(res?.tools) ? res.tools : [];
    this.tools = rawTools.map((t) => {
      const riskLevel = classifyToolRisk(t.name, t.description, t.annotations);
      return {
        name: t.name,
        qualifiedName: sanitizeToolAlias(this.config.id, t.name),
        serverId: this.config.id,
        serverName: this.config.name,
        description: t.description ?? '',
        inputSchema:
          t.inputSchema && typeof t.inputSchema === 'object'
            ? t.inputSchema
            : { type: 'object', properties: {} },
        riskLevel,
        securityTier: classifyToolSecurityTier(t.name, riskLevel, undefined, t.description),
      };
    });
    this.lastCheckedAt = new Date().toISOString();
    return this.tools;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (this.status !== 'connected' || !this.proc) {
      await this.connect();
      if (this.status !== 'connected') {
        throw new Error(this.lastError || `MCP server "${this.config.name}" is not connected.`);
      }
    }
    if (signal?.aborted) {
      throw new Error('Tool execution aborted by client.');
    }
    return this.sendRpc('tools/call', { name, arguments: args }, 60000);
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  close(markClosed = true): void {
    if (markClosed) this.closed = true;
    this.rejectAllPending(new Error('MCP connection closed.'));
    if (this.proc) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }
}

class McpSessionExpiredError extends Error {
  constructor(message: string) { super(message); this.name = 'McpSessionExpiredError'; }
}

export class HttpMcpConnection {
  private sessionId?: string;
  private connectPromise?: Promise<void>;
  private closed = false;
  private nextId = 1;
  public lastError?: string;
  public status: 'connected' | 'failed' | 'disconnected' = 'disconnected';
  public tools: McpToolDefinition[] = [];
  public lastCheckedAt = new Date().toISOString();

  constructor(public config: McpServerConfig) {}

  private async postJsonRpc(
    method: string,
    params: Record<string, unknown>,
    isNotification = false,
    signal?: AbortSignal
  ): Promise<unknown> {
    const check = validateServiceUrl(this.config.url ?? '');
    if (!check.valid || !check.normalized) {
      throw new Error(check.error || 'Invalid MCP HTTP URL.');
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.config.headers ?? {}),
    };
    if (this.closed) throw new Error('MCP connection closed.');
    // Session IDs belong to the negotiated transport, never caller-supplied headers.
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'mcp-session-id') delete headers[key];
    }
    const sentSession = this.sessionId;
    if (sentSession) headers['Mcp-Session-Id'] = sentSession;

    const body = isNotification
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id: this.nextId++, method, params };

    const timeoutSignal = AbortSignal.timeout(30000);
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;

    // Enforce DNS resolution + cloud metadata block + manual redirect validation (no cross-origin redirects)
    const { response: resp } = await safeFetch(
      check.normalized,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: combinedSignal,
      },
      {
        allowLoopback: true,
        allowPrivate: true,
        followRedirects: true,
        maxRedirects: 5,
        allowCrossOriginRedirect: false,
      }
    );

    if (this.closed) throw new Error('MCP connection closed.');
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      const clean = sanitizeUpstreamErrorText(errBody, resp.status, resp.statusText);
      if (resp.status === 404 && sentSession) {
        // An older in-flight request must not invalidate a newly negotiated session.
        if (this.sessionId === sentSession) {
          this.sessionId = undefined;
          this.status = 'disconnected';
          this.lastError = clean.message;
          this.lastCheckedAt = new Date().toISOString();
        }
        throw new McpSessionExpiredError(clean.message);
      }
      throw new Error(clean.message);
    }
    const sid = resp.headers.get('mcp-session-id');
    if (method === 'initialize' && sid) this.sessionId = sid;

    if (isNotification || resp.status === 202) {
      return undefined;
    }

    const contentType = resp.headers.get('content-type') ?? '';
    const text = await resp.text();
    let parsed: JsonRpcResponse | null = null;

    if (contentType.includes('text/event-stream')) {
      const dataLines = text
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .filter(Boolean);
      for (let i = dataLines.length - 1; i >= 0; i--) {
        try {
          parsed = JSON.parse(dataLines[i]) as JsonRpcResponse;
          break;
        } catch {
          // continue
        }
      }
    } else if (text.trim()) {
      parsed = JSON.parse(text) as JsonRpcResponse;
    }

    if (!parsed) {
      throw new Error('MCP HTTP server returned an empty or non-JSON-RPC response.');
    }
    if (parsed.error) {
      throw new Error(
        `MCP JSON-RPC error ${parsed.error.code ?? ''}: ${parsed.error.message ?? 'Unknown error'}`
      );
    }
    return parsed.result;
  }

  async connect(): Promise<void> {
    if (this.closed || this.isConnected()) return;
    if (this.connectPromise) return this.connectPromise;
    const pending = this.initialize();
    this.connectPromise = pending;
    try {
      await pending;
    } finally {
      if (this.connectPromise === pending) this.connectPromise = undefined;
    }
  }

  private async initialize(): Promise<void> {
    this.lastError = undefined;
    this.sessionId = undefined;
    this.lastCheckedAt = new Date().toISOString();

    if (!this.config.enabled) {
      this.status = 'disconnected';
      this.tools = [];
      return;
    }

    try {
      await this.postJsonRpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'Lulu Chat', version: '1.0.0' },
      });
      await this.postJsonRpc('notifications/initialized', {}, true);
      await this.readToolList();
      if (this.closed) return;
      this.status = 'connected';
      this.lastCheckedAt = new Date().toISOString();
    } catch (err) {
      if (this.closed) return;
      this.status = 'failed';
      this.lastError = err instanceof Error ? err.message : String(err);
      this.tools = [];
      this.lastCheckedAt = new Date().toISOString();
    }
  }

  async refreshTools(): Promise<McpToolDefinition[]> {
    try {
      return await this.readToolList();
    } catch (err) {
      if (!(err instanceof McpSessionExpiredError)) throw err;
      await this.ensureConnected();
      return this.tools;
    }
  }

  private async readToolList(): Promise<McpToolDefinition[]> {
    const listingSession = this.sessionId;
    const res = (await this.postJsonRpc('tools/list', {})) as { tools?: McpRawTool[] };
    // Do not let an older successful inventory response overwrite a newly negotiated one.
    if (listingSession !== this.sessionId) {
      await this.ensureConnected();
      return this.tools;
    }
    const rawTools = Array.isArray(res?.tools) ? res.tools : [];
    this.tools = rawTools.map((t) => {
      const riskLevel = classifyToolRisk(t.name, t.description, t.annotations);
      return {
        name: t.name,
        qualifiedName: sanitizeToolAlias(this.config.id, t.name),
        serverId: this.config.id,
        serverName: this.config.name,
        description: t.description ?? '',
        inputSchema:
          t.inputSchema && typeof t.inputSchema === 'object'
            ? t.inputSchema
            : { type: 'object', properties: {} },
        riskLevel,
        securityTier: classifyToolSecurityTier(t.name, riskLevel, undefined, t.description),
      };
    });
    this.lastCheckedAt = new Date().toISOString();
    return this.tools;
  }

  private isConnected(): boolean {
    return this.status === 'connected';
  }

  private async ensureConnected(): Promise<void> {
    if (!this.isConnected()) await this.connect();
    if (!this.isConnected() || this.closed) {
      throw new Error(this.lastError || `MCP HTTP server "${this.config.name}" is not connected.`);
    }
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const previouslyApproved = this.tools.find(t => t.name === name);
    await this.ensureConnected();
    signal?.throwIfAborted();
    const current = this.tools.find(t => t.name === name);
    if (!current || (previouslyApproved && JSON.stringify(previouslyApproved) !== JSON.stringify(current))) {
      throw new Error('MCP tool definition changed; obtain fresh approval before execution.');
    }
    try {
      return await this.postJsonRpc('tools/call', { name, arguments: args }, false, signal);
    } catch (err) {
      if (!(err instanceof McpSessionExpiredError)) throw err;
      signal?.throwIfAborted();
      await this.ensureConnected();
      signal?.throwIfAborted();
      const refreshed = this.tools.find(t => t.name === name);
      if (current.riskLevel !== 'read_only' || !refreshed ||
          JSON.stringify(current) !== JSON.stringify(refreshed)) {
        throw new Error('MCP session expired and was renewed. Tool not replayed; fresh approval required.');
      }
      // Only a protocol-defined session rejection, never timeout or ambiguous failure,
      // can lead to this single read-only retry. Do not loop on another rejection.
      return this.postJsonRpc('tools/call', { name, arguments: args }, false, signal);
    }
  }

  close(): void {
    this.closed = true;
    this.status = 'disconnected';
    this.sessionId = undefined;
  }
}

type AnyMcpConnection = StdioMcpConnection | HttpMcpConnection;

class McpBridgeManager {
  private connections = new Map<string, AnyMcpConnection>();

  async syncConfigs(configs: McpServerConfig[]): Promise<void> {
    const validIds = new Set(configs.map((c) => c.id));
    for (const [id, conn] of this.connections.entries()) {
      if (!validIds.has(id)) {
        conn.close();
        this.connections.delete(id);
      }
    }

    for (const cfg of configs) {
      const existing = this.connections.get(cfg.id);
      const changed =
        !existing ||
        existing.config.transport !== cfg.transport ||
        existing.config.command !== cfg.command ||
        JSON.stringify(existing.config.args) !== JSON.stringify(cfg.args) ||
        JSON.stringify(existing.config.envAllowlist) !== JSON.stringify(cfg.envAllowlist) ||
        Boolean(existing.config.allowNetwork) !== Boolean(cfg.allowNetwork) ||
        existing.config.url !== cfg.url ||
        JSON.stringify(existing.config.headers) !== JSON.stringify(cfg.headers) ||
        existing.config.enabled !== cfg.enabled ||
        existing.config.name !== cfg.name;

      if (changed) {
        if (existing) existing.close();
        const conn: AnyMcpConnection =
          cfg.transport === 'http' ? new HttpMcpConnection(cfg) : new StdioMcpConnection(cfg);
        this.connections.set(cfg.id, conn);
        if (cfg.enabled) {
          await conn.connect();
        }
      }
    }
  }

  async reconnect(config: McpServerConfig): Promise<McpServerStatus> {
    const existing = this.connections.get(config.id);
    if (existing) existing.close();
    const conn: AnyMcpConnection =
      config.transport === 'http' ? new HttpMcpConnection(config) : new StdioMcpConnection(config);
    this.connections.set(config.id, conn);
    if (config.enabled) {
      await conn.connect();
    }
    return this.buildServerStatus(conn);
  }

  private buildServerStatus(conn: AnyMcpConnection): McpServerStatus {
    return {
      id: conn.config.id,
      name: conn.config.name,
      transport: conn.config.transport,
      enabled: conn.config.enabled,
      status: conn.status,
      error: redactMcpError(conn.config,conn.lastError),
      toolCount: conn.tools.length,
      lastCheckedAt: conn.lastCheckedAt,
    };
  }

  async getSnapshot(configs: McpServerConfig[], refresh = false): Promise<ToolsSnapshot> {
    await this.syncConfigs(configs);
    const servers: McpServerStatus[] = [];
    const tools: McpToolDefinition[] = [];

    for (const cfg of configs) {
      const conn = this.connections.get(cfg.id);
      if (!conn) continue;
      if (refresh && cfg.enabled) {
        if (conn.status === 'connected') {
          try {
            await conn.refreshTools();
          } catch (err) {
            conn.status = 'failed';
            conn.lastError = err instanceof Error ? err.message : String(err);
            conn.tools = [];
          }
        } else {
          await conn.connect();
        }
      }
      servers.push(this.buildServerStatus(conn));
      if (conn.status === 'connected') {
        tools.push(...conn.tools);
      }
    }

    return { servers, tools };
  }

  getConnectedTools(): McpToolDefinition[] {
    const out: McpToolDefinition[] = [];
    for (const conn of this.connections.values()) {
      if (conn.status === 'connected') {
        out.push(...conn.tools);
      }
    }
    return out;
  }

  resolveTool(nameOrQualified: string): { conn: AnyMcpConnection; tool: McpToolDefinition } | null {
    for (const conn of this.connections.values()) {
      if (conn.status !== 'connected') continue;
      const found = conn.tools.find(
        (t) => t.qualifiedName === nameOrQualified || t.name === nameOrQualified
      );
      if (found) return { conn, tool: found };
    }
    return null;
  }

  async executeTool(
    nameOrQualified: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<{
    ok: boolean;
    pendingApproval?: boolean;
    toolName: string;
    serverName: string;
    output?: unknown;
    error?: string;
    durationMs: number;
  }> {
    const started = Date.now();
    const resolved = this.resolveTool(nameOrQualified);
    if (!resolved) {
      return {
        ok: false,
        toolName: nameOrQualified,
        serverName: 'unregistered',
        error: `Tool "${nameOrQualified}" is not registered on any connected MCP server.`,
        durationMs: Date.now() - started,
      };
    }

    try {
      const result = await resolved.conn.callTool(resolved.tool.name, args, signal);
      return {
        ...interpretMcpCallResult(result),
        toolName: resolved.tool.name,
        serverName: resolved.tool.serverName,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        toolName: resolved.tool.name,
        serverName: resolved.tool.serverName,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - started,
      };
    }
  }

  shutdownAll(): void {
    for (const conn of this.connections.values()) {
      conn.close();
    }
    this.connections.clear();
  }
}

export const mcpBridge = new McpBridgeManager();
