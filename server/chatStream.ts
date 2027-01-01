import {getProviderRequest,providerAccessEnabled,providerConnectionRevision,redactManagedProviderSecrets} from './providerConnectionRegistry.ts';
import {eligibleProfiles,profileEligible,GEMINI_ELIGIBILITY_ERROR} from './providerEligibility.ts';
import {isApprovedProviderOrigin} from './providerDestinations.ts';
import {authManager} from './auth.ts';
import {terminalWorkflowInstruction} from './terminalWorkflow.ts';
import crypto from 'crypto';
import type { Request, Response } from 'express';
import type {
  ChatAttachment,
  CitationSource,
  McpToolDefinition,
  ModelProfile,
  ShieldTier,
  ToolTimelineItem,
} from '../src/shared/types.ts';
import { auditLog } from './audit.ts';
import { getRequestAuthSession, type AuthenticatedSessionContext } from './auth.ts';
import { builtinToolsManager, preflightBuiltinTool } from './builtinTools.ts';
import {prepareBuiltinArguments,builtinArgumentError,describeVerifiedNetworkResult} from './toolArguments.ts';
import {MAX_TOOL_ROUNDS,RECOVERY_FOLLOWUP,ToolWorkRecovery,mayAttemptAlternative,recoveryMessage} from './toolRecovery.ts';
import {ToolOutcomeGuard} from './toolOutcomeGuard.ts';
import { safeFetch } from './egress.ts';
import { extractUpstreamError, getAiClient,redactManagedProviderData,redactProviderFrameSequence } from './geminiClient.ts';
import { mcpBridge } from './mcpBridge.ts';
import { sanitizeFilename, sanitizeUpstreamErrorText } from './sanitize.ts';
import {
  approvalBroker,
  checkCredentialExfiltration,
  classifyToolSecurityTier,
  invocationToolRisk,
  normalizeShieldTier,
  shieldRequiresApproval,
} from './shield.ts';
import { store, validateServiceUrl } from './store.ts';

interface HistoryMessage {
  role: 'user' | 'assistant';
  content: string;
  attachments?: ChatAttachment[];
}

interface StreamRequestBody {
  profileId?: string;
  messages?: HistoryMessage[];
  webSearch?: boolean;
  shieldTier?: ShieldTier;
}

function sendSse(res: Response, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(redactManagedProviderData(data))}\n\n`);
}

function sanitizeJsonSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') {
    return { type: 'object', properties: {} };
  }
  const clone: Record<string, unknown> = { ...schema };
  delete clone.$schema;
  delete clone.additionalProperties;
  if (!clone.type) clone.type = 'object';
  if (clone.type === 'object' && (!clone.properties || typeof clone.properties !== 'object')) {
    clone.properties = {};
  }
  return clone;
}

function isImageMime(mime: string): boolean {
  return mime.startsWith('image/');
}

function isAudioMime(mime: string): boolean {
  return mime.startsWith('audio/');
}

function isVideoMime(mime: string): boolean {
  return mime.startsWith('video/');
}

function isPdfMime(mime: string): boolean {
  return mime === 'application/pdf';
}

function attachmentToTextFallback(att: ChatAttachment): string {
  const safeName = sanitizeFilename(att.name);
  if (att.textContent !== undefined) {
    return `\n\n[Attached file: ${safeName} (${att.mimeType})]\n${att.textContent}`;
  }
  return `\n\n[Attached file: ${safeName} (${att.mimeType}, ${att.size} bytes)]`;
}

type TextFrame={event:'token'|'thought';text:string};
function finishTextGuard(res:Response,guard:ToolOutcomeGuard<TextFrame>,managed:boolean):void{const final=guard.finish();for(const frame of managed?redactProviderFrameSequence(final.frames,f=>f.event,f=>f.text,(f,text)=>({...f,text})):final.frames)sendSse(res,frame.event,{text:frame.text});if(final.notices.length)sendSse(res,'token',{text:final.notices.join('\n')});}

async function runToolWithShield(opts: {
  res: Response;
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  shieldTier: ShieldTier;
  owner?: AuthenticatedSessionContext;
  signal: AbortSignal;
  guard:ToolOutcomeGuard<TextFrame>;
  recovery:ToolWorkRecovery;
}): Promise<{
  ok: boolean;
  denied?: boolean;
  pendingApproval?:boolean;
  recoverable?:boolean;
  output?: unknown;
  error?: string;
  serverName: string;
  displayToolName: string;
}> {
  const { res, callId, toolName, shieldTier, owner, signal, guard, recovery } = opts;
  const args=prepareBuiltinArguments(toolName,opts.args);
  const builtinDef = builtinToolsManager.resolveTool(toolName);
  const resolved = builtinDef ? null : mcpBridge.resolveTool(toolName);
  const displayToolName = builtinDef?.name ?? resolved?.tool.name ?? toolName;
  const serverName = builtinDef?.serverName ?? resolved?.tool.serverName ?? 'unregistered';
  const riskLevel = invocationToolRisk(builtinDef?displayToolName:'', builtinDef?.riskLevel ?? resolved?.tool.riskLevel ?? 'mutating',args);
  const securityTier = !builtinDef&&displayToolName==='terminal_session'?3:classifyToolSecurityTier(
    displayToolName,
    riskLevel,
    args,
    builtinDef?.description ?? resolved?.tool.description
  );
  const startedAt = new Date().toISOString();

  // Non-bypassable backend floor: block credential-exfiltration attempts even in full_access
  guard.request(callId,displayToolName);
  const attempt = recovery.start(builtinDef?.qualifiedName ?? resolved?.tool.qualifiedName ?? toolName,args);
  if (!attempt.allowed) {
    auditLog.record({actorUsername:owner?.username||'unknown',actorRole:owner?.role,sessionHash:owner?.sessionHash,action:'tool.recovery_blocked',target:`${serverName}:${displayToolName}`,outcome:'error',detail:attempt.error});
    guard.transition(callId,'failed',attempt.error);
    sendSse(res,'tool_call_end',{callId,tool_name:displayToolName,server:serverName,status:'failed',args,error:attempt.error,riskLevel,securityTier,shieldTier,startedAt,completedAt:new Date().toISOString(),durationMs:0} satisfies ToolTimelineItem);
    return {ok:false,recoverable:attempt.retryable,error:attempt.error,serverName,displayToolName};
  }
  const exfil = checkCredentialExfiltration(displayToolName, args);
  const missing=!builtinDef&&!resolved;
  const activeAdmin=owner?.role==='admin'&&authManager.isSessionActive(owner);
                  const preflight=!activeAdmin?'Active administrator session required.':builtinDef&&!exfil.blocked?await preflightBuiltinTool(displayToolName,args,owner?.role):undefined;
  if (exfil.blocked || missing || preflight) {
    const missingCapability = activeAdmin && missing && !exfil.blocked;
    const argumentFailure = Boolean(activeAdmin && builtinDef && !exfil.blocked && preflight && preflight===builtinArgumentError(displayToolName,args));
    const recoverable = recovery.noteFailure(attempt.key,missingCapability||argumentFailure);
    guard.transition(callId,missingCapability?'missing_capability':argumentFailure?'failed':'denied',recoverable?recoveryMessage(true):preflight?'The target or requested parameters did not pass validation.':undefined);
    const blockedItem: ToolTimelineItem = {
      callId,
      tool_name: displayToolName,
      server: serverName,
      status: missingCapability||argumentFailure?'failed':'denied',
      args,
      error: preflight || (missing?'The requested tool is not registered.':exfil.reason) || 'Blocked by Shield credential-exfiltration policy.',
      riskLevel,
      securityTier,
      shieldTier,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: 0,
    };
    auditLog.record({
      actorUsername: owner?.username || 'unknown',
      actorRole: owner?.role,
      sessionHash: owner?.sessionHash,
      action: missingCapability||argumentFailure?'tool.validation_failed':'tool.shield_blocked',
      target: `${serverName}:${displayToolName}`,
      outcome:missingCapability||argumentFailure?'error':'denied',
      detail: blockedItem.error,
    });
    sendSse(res, 'tool_call_end', blockedItem);
    return {
      ok: false,
      denied: !missingCapability&&!argumentFailure,
      recoverable,
      error: blockedItem.error,
      serverName,
      displayToolName,
    };
  }

  // Non-bypassable Tier 3 floor: Tier 3 actions ALWAYS hold for explicit owner approval
  const needsApproval = shieldRequiresApproval(shieldTier, riskLevel, securityTier);

  let approvalId: string | undefined;
  if (needsApproval) {
    approvalId = approvalBroker.createApprovalId();
    const awaitingItem: ToolTimelineItem = {
      callId,
      tool_name: displayToolName,
      server: serverName,
      status: 'awaiting_approval',
      args,
      riskLevel,
      securityTier,
      approvalId,
      shieldTier,
      startedAt,
    };
    guard.transition(callId,'awaiting_approval');
    sendSse(res, 'approval_required', awaitingItem);

    const decision = await approvalBroker.waitForDecision({
      approvalId,
      tool_name: displayToolName,
      server: serverName,
      riskLevel,
      securityTier,
      owner,
      args,
      signal,
    });

    if (signal.aborted) {
      recovery.halt();
      guard.transition(callId,'cancelled');
      return {
        ok: false,
        denied: true,
        error: 'Request aborted while awaiting tool approval.',
        serverName,
        displayToolName,
      };
    }

    if (decision !== 'approve') {
      recovery.halt();
      guard.transition(callId,'denied');
      const deniedItem: ToolTimelineItem = {
        callId,
        tool_name: displayToolName,
        server: serverName,
        status: 'denied',
        args,
        error:
          securityTier === 3
            ? `Tier 3 action denied by owner (explicit approval required even in "${shieldTier}").`
            : `Execution denied by user under Shield tier "${shieldTier}".`,
        riskLevel,
        securityTier,
        approvalId,
        shieldTier,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: 0,
      };
      sendSse(res, 'tool_call_end', deniedItem);
      return {
        ok: false,
        denied: true,
        error: deniedItem.error,
        serverName,
        displayToolName,
      };
    }
  }

  // Repeat target validation after any approval wait; denied targets never receive a running event.
  const recheck=(owner?.role!=='admin'||!authManager.isSessionActive(owner))?'Active administrator session required.':builtinDef?await preflightBuiltinTool(displayToolName,args,owner?.role):undefined;
  if(recheck){recovery.halt();guard.transition(callId,'denied','Target policy changed or validation failed.');sendSse(res,'tool_call_end',{callId,tool_name:displayToolName,server:serverName,status:'denied',args,error:recheck,riskLevel,securityTier,shieldTier,startedAt,completedAt:new Date().toISOString(),durationMs:0} satisfies ToolTimelineItem);return {ok:false,denied:true,error:recheck,serverName,displayToolName};}
  guard.transition(callId,'running');
  const runningItem: ToolTimelineItem = {
    callId,
    tool_name: displayToolName,
    server: serverName,
    status: 'running',
    args,
    riskLevel,
    securityTier,
    approvalId,
    shieldTier,
    startedAt,
  };
  sendSse(res, 'tool_call_start', runningItem);

  let exec: {
    ok: boolean;
    pendingApproval?:boolean;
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
  };

  if (builtinDef) {
    exec = await builtinToolsManager.executeTool(toolName, args, {
      actor:owner,
      signal,
      onChunk: (ev) => {
        sendSse(res, 'tool_output_chunk', {
          callId,
          stream: ev.stream,
          chunk: ev.chunk,
          truncated: ev.truncated,
        });
      },
    });
  } else {
    exec = await mcpBridge.executeTool(toolName, args, signal);
  }

  const recoverable = exec.ok ? false : recovery.noteFailure(attempt.key,mayAttemptAlternative({stage:signal.aborted?'cancelled':exec.pendingApproval?'pending':'execution',toolName:displayToolName,builtin:Boolean(builtinDef),riskLevel,securityTier,args,error:exec.error,output:exec.output}));
  if (exec.ok) recovery.success();
  guard.transition(callId,exec.pendingApproval?'external_approval_pending':exec.ok?'completed':'failed',exec.ok&&builtinDef?describeVerifiedNetworkResult(displayToolName,exec.output):recoverable?recoveryMessage(true):undefined);
  const completedItem: ToolTimelineItem = {
    callId,
    tool_name: exec.toolName,
    server: exec.serverName,
    status: exec.pendingApproval?'external_approval_pending':exec.ok ? 'completed' : 'failed',
    args,
    output: exec.output,
    stdout: exec.stdout,
    stderr: exec.stderr,
    diff: exec.diff,
    exitCode: exec.exitCode,
    truncated: exec.truncated,
    pid: exec.pid,
    procId: exec.procId,
    error: exec.ok ? undefined : exec.error,
    riskLevel,
    securityTier,
    approvalId,
    shieldTier,
    startedAt,
    completedAt: new Date().toISOString(),
    durationMs: exec.durationMs,
  };
  auditLog.record({
    actorUsername: owner?.username || 'unknown',
    actorRole: owner?.role,
    sessionHash: owner?.sessionHash,
    action: 'tool.executed',
    target: `${exec.serverName}:${exec.toolName}`,
    outcome: exec.ok ? 'allowed' : 'error',
    detail: exec.ok
      ? `Completed in ${exec.durationMs}ms (Tier ${securityTier}, Shield ${shieldTier}).`
      : exec.error,
  });

  sendSse(res, 'tool_call_end', completedItem);

  return {
    ok: exec.ok,
    pendingApproval:exec.pendingApproval,
    recoverable,
    output: exec.output,
    error: exec.error,
    serverName: exec.serverName,
    displayToolName: exec.toolName,
  };
}

function buildGeminiUserContent(msg: HistoryMessage): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [];
  let text = msg.content ?? '';

  for (const att of msg.attachments ?? []) {
    if (isImageMime(att.mimeType) && att.dataBase64) {
      parts.push({
        type: 'image',
        mime_type: att.mimeType,
        data: att.dataBase64,
      });
    } else if (isAudioMime(att.mimeType) && att.dataBase64) {
      parts.push({
        type: 'audio',
        mime_type: att.mimeType,
        data: att.dataBase64,
      });
    } else if (isVideoMime(att.mimeType) && att.dataBase64) {
      parts.push({
        type: 'video',
        mime_type: att.mimeType,
        data: att.dataBase64,
      });
    } else if (isPdfMime(att.mimeType) && att.dataBase64) {
      parts.push({
        type: 'document',
        mime_type: att.mimeType,
        data: att.dataBase64,
      });
    } else {
      text += attachmentToTextFallback(att);
    }
  }

  if (text.trim() || parts.length === 0) {
    parts.push({ type: 'text', text: text || ' ' });
  }
  return parts;
}

async function streamGeminiApi(opts: {
  connectClient:typeof getAiClient;
  res: Response;
  profile: ModelProfile;
  messages: HistoryMessage[];
  webSearch: boolean;
  shieldTier: ShieldTier;
  mcpTools: McpToolDefinition[];
  owner?: AuthenticatedSessionContext;
  signal: AbortSignal;
}): Promise<void> {
  const { res, profile, messages, webSearch, shieldTier, mcpTools, owner, signal } = opts;
  const ai = opts.connectClient(owner,profile);
  const revision=providerConnectionRevision(profile,owner);
  const model = profile.model.trim() || 'gemini-helium';

  let allowWebSearch = webSearch;
  if (webSearch && shieldTier === 'ask') {
    const callId = `web-${crypto.randomUUID().slice(0, 8)}`;
    const approvalId = approvalBroker.createApprovalId();
    const lastUserText =
      [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const startedAt = new Date().toISOString();

    sendSse(res, 'approval_required', {
      callId,
      tool_name: 'google_search',
      server: 'provider:gemini_api',
      status: 'awaiting_approval',
      args: { query_context: lastUserText.slice(0, 240) },
      riskLevel: 'external',
      securityTier: 2,
      approvalId,
      shieldTier,
      startedAt,
    } satisfies ToolTimelineItem);

    const decision = await approvalBroker.waitForDecision({
      approvalId,
      tool_name: 'google_search',
      server: 'provider:gemini_api',
      riskLevel: 'external',
      securityTier: 2,
      owner,
      signal,
    });

    if (signal.aborted) return;

    if (decision !== 'approve') {
      allowWebSearch = false;
      sendSse(res, 'tool_call_end', {
        callId,
        tool_name: 'google_search',
        server: 'provider:gemini_api',
        status: 'denied',
        args: { query_context: lastUserText.slice(0, 240) },
        error: 'Web search network action denied by user under Shield tier "ask".',
        riskLevel: 'external',
        approvalId,
        shieldTier,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: 0,
      } satisfies ToolTimelineItem);
    } else {
      sendSse(res, 'tool_call_end', {
        callId,
        tool_name: 'google_search',
        server: 'provider:gemini_api',
        status: 'completed',
        args: { query_context: lastUserText.slice(0, 240) },
        output: { approved: true, grounding: 'google_search enabled' },
        riskLevel: 'external',
        approvalId,
        shieldTier,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: 0,
      } satisfies ToolTimelineItem);
    }
  }

  const tools: Array<Record<string, unknown>> = [];
  if (allowWebSearch) {
    tools.push({ type: 'google_search' });
  }
  for (const t of mcpTools) {
    tools.push({
      type: 'function',
      name: t.qualifiedName,
      description: `[${t.serverName}] ${t.description || t.name}`,
      parameters: sanitizeJsonSchema(t.inputSchema),
    });
  }

  // Build stateless step history for Interactions API
  const inputSteps: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === 'user') {
      inputSteps.push({
        type: 'user_input',
        content: buildGeminiUserContent(m),
      });
    } else if (m.content) {
      inputSteps.push({
        type: 'model_output',
        content: [{ type: 'text', text: m.content }],
      });
    }
  }

  const citationsMap = new Map<string, CitationSource>();
  const MAX_TURNS = MAX_TOOL_ROUNDS;
  const guard=new ToolOutcomeGuard<TextFrame>();
  const recovery=new ToolWorkRecovery();

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    if (signal.aborted) return;
    if(profile.providerConnectionId&&(!revision||providerConnectionRevision(profile,owner)!==revision))throw Error('Provider connection changed. Start a new request.');

    const payload: Record<string, unknown> = {
      model,
      input: inputSteps,
      stream: true,
      store: false,
    };
    if (terminalWorkflowInstruction(profile.systemPrompt,mcpTools,allowWebSearch)) {
      payload.system_instruction = terminalWorkflowInstruction(profile.systemPrompt,mcpTools,allowWebSearch);
    }
    if (tools.length > 0) {
      payload.tools = tools;
    }

    const stream = (await ai.interactions.create(
      payload as Parameters<typeof ai.interactions.create>[0],signal
    )) as unknown as AsyncIterable<Record<string, unknown>>;

    let completedInteraction: Record<string, unknown> | null = null;
    let emittedTextInTurn = false;

    for await (const event of stream) {
      if (signal.aborted) break;
      if(profile.providerConnectionId&&providerConnectionRevision(profile,owner)!==revision)throw Error('Provider connection changed. Start a new request.');

      const eventType = String(event.event_type ?? '');
      if (eventType === 'step.delta') {
        const delta = event.delta as Record<string, unknown> | undefined;
        if (delta?.type === 'text' && typeof delta.text === 'string' && delta.text) {
          emittedTextInTurn = true;
          guard.buffer({event:'token',text:delta.text});
        } else if (
          (delta?.type === 'thought_summary' || delta?.type === 'thought') &&
          typeof delta.text === 'string' &&
          delta.text
        ) {
          guard.buffer({event:'thought',text:delta.text});
        } else if (delta?.type === 'thought_summary' && delta.content) {
          const contentArr = Array.isArray(delta.content) ? delta.content : [delta.content];
          const text = contentArr
            .filter((c: Record<string, unknown>) => c?.type === 'text' && typeof c.text === 'string')
            .map((c: Record<string, unknown>) => String(c.text))
            .join('');
          if (text) guard.buffer({event:'thought',text:text});
        }
      } else if (eventType === 'interaction.completed') {
        completedInteraction = (event.interaction as Record<string, unknown>) ?? null;
      } else if (eventType === 'error') {
        const errObj = (event.error as Record<string, unknown>) ?? event;
        throw new Error(
          typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errObj)
        );
      }
    }

    if (signal.aborted) return;

    const steps = Array.isArray(completedInteraction?.steps)
      ? (completedInteraction!.steps as Array<Record<string, unknown>>)
      : [];

    // Extract any citations or unstreamed fallback text from completed steps
    for (const step of steps) {
      if (step.type === 'model_output' && Array.isArray(step.content)) {
        for (const block of step.content as Array<Record<string, unknown>>) {
          if (block.type === 'text') {
            if (!emittedTextInTurn && typeof block.text === 'string' && block.text) {
              guard.buffer({event:'token',text:block.text});
            }
            if (Array.isArray(block.annotations)) {
              for (const ann of block.annotations as Array<Record<string, unknown>>) {
                if (ann.type === 'url_citation' && typeof ann.url === 'string') {
                  citationsMap.set(ann.url, {
                    url: ann.url,
                    title: typeof ann.title === 'string' ? ann.title : undefined,
                  });
                }
              }
            }
          }
        }
      }
    }

    if (citationsMap.size > 0) {
      sendSse(res, 'citations', { sources: Array.from(citationsMap.values()) });
    }

    const functionCalls = steps.filter((s) => s.type === 'function_call');
    if(redactManagedProviderSecrets(JSON.stringify(functionCalls))!==JSON.stringify(functionCalls))throw Error('Provider returned a credential-containing tool call. Execution was blocked.');
    if (functionCalls.length === 0) {
      if(turn+1<MAX_TURNS&&recovery.shouldRequestAlternative()){
        inputSteps.push(...steps,{type:'user_input',content:[{type:'text',text:RECOVERY_FOLLOWUP}]});
        continue;
      }
      finishTextGuard(res,guard,!!profile.providerConnectionId);
      sendSse(res, 'done', {
        finishReason: 'stop',
        interactionId: typeof completedInteraction?.id === 'string' ? completedInteraction.id : undefined,
      });
      return;
    }

    // Append model steps and execute function calls via Shield + MCP bridge
    inputSteps.push(...steps);

    for (const fc of functionCalls) {
      if (signal.aborted) return;
      const callId = typeof fc.id === 'string' ? fc.id : crypto.randomUUID();
      const fnName = String(fc.name ?? '');
      const rawArgs = fc.arguments;
      const args: Record<string, unknown> =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};

      const outcome = await runToolWithShield({
        res,
        callId,
        toolName: fnName,
        args,
        shieldTier,
        owner,
        signal,
        guard,
        recovery,
      });
      if(signal.aborted)return;
      if(!outcome.ok&&!outcome.recoverable){finishTextGuard(res,guard,!!profile.providerConnectionId);sendSse(res,'done',{finishReason:'tool_not_completed'});return;}

      inputSteps.push({
        type: 'function_result',
        call_id: callId,
        name: fnName,
        result: JSON.stringify(
          outcome.ok
            ? outcome.output ?? { ok: true }
            : { error: outcome.error ?? 'Tool execution failed', denied: outcome.denied ?? false, pendingApproval:outcome.pendingApproval??false, executed:false, recoverable:outcome.recoverable??false,recovery:recoveryMessage(outcome.recoverable??false) }
        ),
      });
    }
  }

  finishTextGuard(res,guard,!!profile.providerConnectionId);
  sendSse(res, 'done', { finishReason: 'max_tool_turns' });
}

async function streamOllama(opts: {
  res: Response;
  profile: ModelProfile;
  messages: HistoryMessage[];
  shieldTier: ShieldTier;
  mcpTools: McpToolDefinition[];
  owner?: AuthenticatedSessionContext;
  signal: AbortSignal;
}): Promise<void> {
  const { res, profile, messages, shieldTier, mcpTools, owner, signal } = opts;
  const revision=providerConnectionRevision(profile,owner);
  const urlCheck = validateServiceUrl(profile.localServiceUrl);
  if (!urlCheck.valid || !urlCheck.normalized) {
    const err = new Error(
      urlCheck.error || 'Ollama profile requires a valid localServiceUrl (e.g. http://127.0.0.1:11434).'
    ) as Error & { status?: number };
    err.status = 400;
    throw err;
  }
  const model = profile.model.trim();
  if (!model) {
    const err = new Error(
      'No Ollama model selected for this profile. Fetch models from Ollama in Settings or enter an installed model name.'
    ) as Error & { status?: number };
    err.status = 400;
    throw err;
  }

  const ollamaMessages: Array<Record<string, unknown>> = [];
  if (terminalWorkflowInstruction(profile.systemPrompt,mcpTools)) {
    ollamaMessages.push({ role: 'system', content: terminalWorkflowInstruction(profile.systemPrompt,mcpTools) });
  }
  for (const m of messages) {
    let text = m.content ?? '';
    const images: string[] = [];
    for (const att of m.attachments ?? []) {
      if (isImageMime(att.mimeType) && att.dataBase64) {
        images.push(att.dataBase64);
      } else {
        text += attachmentToTextFallback(att);
      }
    }
    const entry: Record<string, unknown> = {
      role: m.role,
      content: text,
    };
    if (images.length > 0) entry.images = images;
    ollamaMessages.push(entry);
  }

  const tools = mcpTools.map((t) => ({
    type: 'function',
    function: {
      name: t.qualifiedName,
      description: `[${t.serverName}] ${t.description || t.name}`,
      parameters: sanitizeJsonSchema(t.inputSchema),
    },
  }));

  const MAX_TURNS = MAX_TOOL_ROUNDS;
  const guard=new ToolOutcomeGuard<TextFrame>();
  const recovery=new ToolWorkRecovery();
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    if (signal.aborted) return;
    if(profile.providerConnectionId&&(!revision||providerConnectionRevision(profile,owner)!==revision))throw Error('Provider connection changed. Start a new request.');

    const body: Record<string, unknown> = {
      model,
      messages: ollamaMessages,
      stream: true,
    };
    if (tools.length > 0) body.tools = tools;

    const endpoint=`${urlCheck.normalized}/api/chat`;
    const request=getProviderRequest(profile,endpoint,owner);
    const {response:upstream}=await safeFetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json',...request.headers},body:JSON.stringify(body),signal},request.policy);

    if (!upstream.ok) {
      const errText=request.managed?(await upstream.body?.cancel().catch(()=>{}),'Provider request failed.'):await upstream.text().catch(()=> '');
      const clean=sanitizeUpstreamErrorText(redactManagedProviderSecrets(errText),upstream.status,request.managed?undefined:upstream.statusText);
      const err = new Error(`Ollama ${clean.message}`) as Error & {
        status?: number;
        rawExcerpt?: string;
      };
      err.status = upstream.status;
      err.rawExcerpt = clean.rawExcerpt;
      throw err;
    }

    if (!upstream.body) {
      throw new Error('Ollama returned an empty response body.');
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let assistantText = '';
    const collectedToolCalls: Array<{
      id?: string;
      function: { name: string; arguments: Record<string, unknown> | string };
    }> = [];

    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        return;
      }
      if(profile.providerConnectionId&&providerConnectionRevision(profile,owner)!==revision){await reader.cancel().catch(()=>{});throw Error('Provider connection changed. Start a new request.');}
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof chunk.error === 'string') {
          throw new Error(`Ollama stream error: ${chunk.error}`);
        }
        const msg = chunk.message as Record<string, unknown> | undefined;
        if (msg) {
          if (typeof msg.thinking === 'string' && msg.thinking) {
            guard.buffer({event:'thought',text:msg.thinking});
          }
          if (typeof msg.content === 'string' && msg.content) {
            assistantText += msg.content;
            guard.buffer({event:'token',text:msg.content});
          }
          if (Array.isArray(msg.tool_calls)) {
            for (const tc of msg.tool_calls as Array<{
              id?: string;
              function?: { name?: string; arguments?: Record<string, unknown> | string };
            }>) {
              if (tc?.function?.name) {
                collectedToolCalls.push({
                  id: tc.id,
                  function: {
                    name: tc.function.name,
                    arguments: tc.function.arguments ?? {},
                  },
                });
              }
            }
          }
        }
      }
    }

    if(redactManagedProviderSecrets(JSON.stringify(collectedToolCalls))!==JSON.stringify(collectedToolCalls))throw Error('Provider returned a credential-containing tool call. Execution was blocked.');
    if (collectedToolCalls.length === 0) {
      if(turn+1<MAX_TURNS&&recovery.shouldRequestAlternative()){
        if(assistantText)ollamaMessages.push({role:'assistant',content:assistantText});
        ollamaMessages.push({role:'user',content:RECOVERY_FOLLOWUP});
        continue;
      }
      finishTextGuard(res,guard,!!profile.providerConnectionId);
      sendSse(res, 'done', { finishReason: 'stop' });
      return;
    }

    ollamaMessages.push({
      role: 'assistant',
      content: assistantText,
      tool_calls: collectedToolCalls,
    });

    for (const tc of collectedToolCalls) {
      if (signal.aborted) return;
      const callId = tc.id || crypto.randomUUID();
      let parsedArgs: Record<string, unknown> = {};
      if (typeof tc.function.arguments === 'string') {
        try {
          parsedArgs = JSON.parse(tc.function.arguments) as Record<string, unknown>;
        } catch {
          parsedArgs = { raw: tc.function.arguments };
        }
      } else if (tc.function.arguments && typeof tc.function.arguments === 'object') {
        parsedArgs = tc.function.arguments;
      }

      const outcome = await runToolWithShield({
        res,
        callId,
        toolName: tc.function.name,
        args: parsedArgs,
        shieldTier,
        owner,
        signal,
        guard,
        recovery,
      });
      if(signal.aborted)return;
      if(!outcome.ok&&!outcome.recoverable){finishTextGuard(res,guard,!!profile.providerConnectionId);sendSse(res,'done',{finishReason:'tool_not_completed'});return;}

      ollamaMessages.push({
        role: 'tool',
        content: JSON.stringify(
          outcome.ok
            ? outcome.output ?? { ok: true }
            : { error: outcome.error ?? 'Tool execution failed', denied: outcome.denied ?? false, pendingApproval:outcome.pendingApproval??false, executed:false, recoverable:outcome.recoverable??false,recovery:recoveryMessage(outcome.recoverable??false) }
        ),
      });
    }
  }

  finishTextGuard(res,guard,!!profile.providerConnectionId);
  sendSse(res, 'done', { finishReason: 'max_tool_turns' });
}

async function streamOpenAiCompatible(opts: {
  res: Response;
  profile: ModelProfile;
  messages: HistoryMessage[];
  shieldTier: ShieldTier;
  mcpTools: McpToolDefinition[];
  owner?: AuthenticatedSessionContext;
  signal: AbortSignal;
}): Promise<void> {
  const { res, profile, messages, shieldTier, mcpTools, owner, signal } = opts;
  const revision=providerConnectionRevision(profile,owner);
  const urlCheck = validateServiceUrl(profile.localServiceUrl);
  if (!urlCheck.valid || !urlCheck.normalized) {
    const err = new Error(
      urlCheck.error ||
        'OpenAI-compatible profile requires a valid localServiceUrl (e.g. http://127.0.0.1:8000/v1).'
    ) as Error & { status?: number };
    err.status = 400;
    throw err;
  }
  const model = profile.model.trim();
  if (!model) {
    const err = new Error(
      'No model selected for this OpenAI-compatible profile.'
    ) as Error & { status?: number };
    err.status = 400;
    throw err;
  }

  const endpoint = urlCheck.normalized.endsWith('/v1')
    ? `${urlCheck.normalized}/chat/completions`
    : `${urlCheck.normalized}/v1/chat/completions`;

  const oaiMessages: Array<Record<string, unknown>> = [];
  if (terminalWorkflowInstruction(profile.systemPrompt,mcpTools)) {
    oaiMessages.push({ role: 'system', content: terminalWorkflowInstruction(profile.systemPrompt,mcpTools) });
  }
  for (const m of messages) {
    const imageParts: Array<Record<string, unknown>> = [];
    let text = m.content ?? '';
    for (const att of m.attachments ?? []) {
      if (isImageMime(att.mimeType) && att.dataBase64) {
        imageParts.push({
          type: 'image_url',
          image_url: { url: `data:${att.mimeType};base64,${att.dataBase64}` },
        });
      } else {
        text += attachmentToTextFallback(att);
      }
    }
    if (imageParts.length > 0 && m.role === 'user') {
      oaiMessages.push({
        role: 'user',
        content: [{ type: 'text', text }, ...imageParts],
      });
    } else {
      oaiMessages.push({ role: m.role, content: text });
    }
  }

  const tools = mcpTools.map((t) => ({
    type: 'function',
    function: {
      name: t.qualifiedName,
      description: `[${t.serverName}] ${t.description || t.name}`,
      parameters: sanitizeJsonSchema(t.inputSchema),
    },
  }));

  const MAX_TURNS = MAX_TOOL_ROUNDS;
  const guard=new ToolOutcomeGuard<TextFrame>();
  const recovery=new ToolWorkRecovery();
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    if (signal.aborted) return;
    if(profile.providerConnectionId&&(!revision||providerConnectionRevision(profile,owner)!==revision))throw Error('Provider connection changed. Start a new request.');

    const body: Record<string, unknown> = {
      model,
      messages: oaiMessages,
      stream: true,
    };
    if (tools.length > 0) body.tools = tools;

    const request=getProviderRequest(profile,endpoint,owner);
    const {response:upstream}=await safeFetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json',...request.headers},body:JSON.stringify(body),signal},request.policy);

    if (!upstream.ok) {
      const errText=request.managed?(await upstream.body?.cancel().catch(()=>{}),'Provider request failed.'):await upstream.text().catch(()=> '');
      const clean=sanitizeUpstreamErrorText(redactManagedProviderSecrets(errText),upstream.status,request.managed?undefined:upstream.statusText);
      const err = new Error(`Upstream ${clean.message}`) as Error & {
        status?: number;
        rawExcerpt?: string;
      };
      err.status = upstream.status;
      err.rawExcerpt = clean.rawExcerpt;
      throw err;
    }

    if (!upstream.body) {
      throw new Error('OpenAI-compatible endpoint returned an empty response body.');
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let assistantText = '';
    const toolCallAccum = new Map<
      number,
      { id: string; name: string; argumentsStr: string }
    >();

    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        return;
      }
      if(profile.providerConnectionId&&providerConnectionRevision(profile,owner)!==revision){await reader.cancel().catch(()=>{});throw Error('Provider connection changed. Start a new request.');}
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payloadStr = line.slice(5).trim();
        if (!payloadStr || payloadStr === '[DONE]') continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(payloadStr) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (parsed.error) {
          const e = parsed.error as Record<string, unknown>;
          throw new Error(typeof e.message === 'string' ? e.message : JSON.stringify(e));
        }
        const choices = parsed.choices as Array<Record<string, unknown>> | undefined;
        const delta = choices?.[0]?.delta as Record<string, unknown> | undefined;
        if (!delta) continue;

        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          guard.buffer({event:'thought',text:delta.reasoning_content});
        }
        if (typeof delta.content === 'string' && delta.content) {
          assistantText += delta.content;
          guard.buffer({event:'token',text:delta.content});
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls as Array<Record<string, unknown>>) {
            const idx = typeof tc.index === 'number' ? tc.index : 0;
            const current = toolCallAccum.get(idx) ?? {
              id: typeof tc.id === 'string' ? tc.id : crypto.randomUUID(),
              name: '',
              argumentsStr: '',
            };
            if (typeof tc.id === 'string' && tc.id) current.id = tc.id;
            const fn = tc.function as Record<string, unknown> | undefined;
            if (typeof fn?.name === 'string') current.name += fn.name;
            if (typeof fn?.arguments === 'string') current.argumentsStr += fn.arguments;
            toolCallAccum.set(idx, current);
          }
        }
      }
    }

    const calls = Array.from(toolCallAccum.values()).filter((c) => c.name);
    if(redactManagedProviderSecrets(JSON.stringify(calls))!==JSON.stringify(calls))throw Error('Provider returned a credential-containing tool call. Execution was blocked.');
    if (calls.length === 0) {
      if(turn+1<MAX_TURNS&&recovery.shouldRequestAlternative()){
        if(assistantText)oaiMessages.push({role:'assistant',content:assistantText});
        oaiMessages.push({role:'user',content:RECOVERY_FOLLOWUP});
        continue;
      }
      finishTextGuard(res,guard,!!profile.providerConnectionId);
      sendSse(res, 'done', { finishReason: 'stop' });
      return;
    }

    oaiMessages.push({
      role: 'assistant',
      content: assistantText || null,
      tool_calls: calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.argumentsStr || '{}' },
      })),
    });

    for (const c of calls) {
      if (signal.aborted) return;
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = c.argumentsStr ? (JSON.parse(c.argumentsStr) as Record<string, unknown>) : {};
      } catch {
        parsedArgs = { raw: c.argumentsStr };
      }

      const outcome = await runToolWithShield({
        res,
        callId: c.id,
        toolName: c.name,
        args: parsedArgs,
        shieldTier,
        owner,
        signal,
        guard,
        recovery,
      });
      if(signal.aborted)return;
      if(!outcome.ok&&!outcome.recoverable){finishTextGuard(res,guard,!!profile.providerConnectionId);sendSse(res,'done',{finishReason:'tool_not_completed'});return;}

      oaiMessages.push({
        role: 'tool',
        tool_call_id: c.id,
        content: JSON.stringify(
          outcome.ok
            ? outcome.output ?? { ok: true }
            : { error: outcome.error ?? 'Tool execution failed', denied: outcome.denied ?? false, pendingApproval:outcome.pendingApproval??false, executed:false, recoverable:outcome.recoverable??false,recovery:recoveryMessage(outcome.recoverable??false) }
        ),
      });
    }
  }

  finishTextGuard(res,guard,!!profile.providerConnectionId);
  sendSse(res, 'done', { finishReason: 'max_tool_turns' });
}

export async function handleChatStream(req: Request, res: Response,connectGeminiClient:typeof getAiClient=getAiClient): Promise<void> {
  const body = (req.body ?? {}) as StreamRequestBody;
  const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
  const owner = getRequestAuthSession(res);
  const profile = profileId ? store.getProfile(profileId,owner!) : eligibleProfiles(store.listProfiles(owner!),owner)[0];

  if (!profile) {
    res.status(404).json({ error: `Model profile "${profileId}" not found.` });
    return;
  }

  if(!profileEligible(profile,owner)){res.status(403).json({error:GEMINI_ELIGIBILITY_ERROR});return;}
  if(!providerAccessEnabled(profile,owner)){res.status(403).json({error:'Provider connection unavailable.'});return;}
  if(!profile.providerConnectionId&&profile.localServiceUrl&&!isApprovedProviderOrigin(profile.localServiceUrl)){res.status(403).json({error:'Provider destination is not approved by the server operator.'});return;}
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (messages.length === 0) {
    res.status(400).json({ error: 'At least one message is required.' });
    return;
  }

  const shieldTier = normalizeShieldTier(body.shieldTier);
  const webSearch = Boolean(body.webSearch);

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const abortController = new AbortController();
  const onClose = () => {
    abortController.abort();
  };
  res.on('close', onClose);
  req.on('aborted', onClose);

  const requestId = crypto.randomUUID();
  sendSse(res, 'meta', {
    requestId,
    providerType: profile.providerType,
    model: profile.model,
    shieldTier,
  });

  try {
    if (profile.providerType === 'gemini_live') {
      const err = new Error(
        `Profile "${profile.name}" uses provider "gemini_live", which streams over WS /ws/live. Click Live Session to connect via WebSocket, or switch to a text streaming profile.`
      ) as Error & { status?: number; code?: string };
      err.status = 400;
      err.code = 'LIVE_PROVIDER_REQUIRES_WS';
      throw err;
    }

    // Ensure MCP servers are synced and combine built-in + connected MCP tools
    if(owner?.role==='admin')await mcpBridge.syncConfigs(store.listMcpServers());
    const mcpTools = owner?.role==='admin'?[...builtinToolsManager.getTools(), ...mcpBridge.getConnectedTools()]:[];

    if (profile.providerType === 'gemini_api') {
      await streamGeminiApi({
        connectClient:connectGeminiClient,
        res,
        profile,
        messages,
        webSearch,
        shieldTier,
        mcpTools,
        owner,
        signal: abortController.signal,
      });
    } else if (profile.providerType === 'ollama') {
      await streamOllama({
        res,
        profile,
        messages,
        shieldTier,
        mcpTools,
        owner,
        signal: abortController.signal,
      });
    } else if (profile.providerType === 'openai_compatible') {
      await streamOpenAiCompatible({
        res,
        profile,
        messages,
        shieldTier,
        mcpTools,
        owner,
        signal: abortController.signal,
      });
    }
  } catch (err) {
    if (!abortController.signal.aborted) {
      const parsed = extractUpstreamError(err);
      sendSse(res, 'error', {
        status: parsed.status,
        code: parsed.code,
        message: parsed.message,
        rawExcerpt: parsed.rawExcerpt,
        provider: profile.providerType,
      });
    }
  } finally {
    res.off('close', onClose);
    req.off('aborted', onClose);
    if (!res.writableEnded) {
      res.end();
    }
  }
}
