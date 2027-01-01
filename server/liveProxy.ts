import {providerAccessEnabled,providerConnectionRevision,redactManagedProviderSecrets} from './providerConnectionRegistry.ts';
import {eligibleProfiles,profileEligible,GEMINI_ELIGIBILITY_ERROR} from './providerEligibility.ts';
import {isApprovedProviderOrigin} from './providerDestinations.ts';
import {terminalWorkflowInstruction} from './terminalWorkflow.ts';
import crypto from 'crypto';
import type { IncomingMessage, Server as HttpServer } from 'http';
import {
  Modality,
  type FunctionDeclaration,
  type LiveServerMessage,
  type Type,
} from '@google/genai';
import WebSocket, { WebSocketServer } from 'ws';
import type { ShieldTier, ToolTimelineItem } from '../src/shared/types.ts';
import { auditLog } from './audit.ts';
import { authManager, trustedBrowserOrigin, type AuthenticatedSessionContext } from './auth.ts';
import { builtinToolsManager, preflightBuiltinTool } from './builtinTools.ts';
import {prepareBuiltinArguments,builtinArgumentError,describeVerifiedNetworkResult} from './toolArguments.ts';
import {RECOVERY_FOLLOWUP,ToolWorkRecovery,mayAttemptAlternative,recoveryMessage} from './toolRecovery.ts';
import {ToolOutcomeGuard,formatOutcome,type ToolState} from './toolOutcomeGuard.ts';
import { createPinnedLookup, validateEgressUrl } from './egress.ts';
import { extractUpstreamError, getLiveAiClient,redactManagedProviderData,redactProviderFrameSequence,type LiveSession } from './geminiClient.ts';
import { mcpBridge } from './mcpBridge.ts';
import { sanitizeUpstreamErrorText } from './sanitize.ts';
import {
  approvalBroker,
  checkCredentialExfiltration,
  classifyToolSecurityTier,
  invocationToolRisk,
  normalizeShieldTier,
  shieldRequiresApproval,
} from './shield.ts';
import { store, validateServiceUrl } from './store.ts';

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload.type==='audio'?payload:redactManagedProviderData(payload)));
  }
}

function toUpperSchemaType(t: unknown): Type {
  const s = String(t ?? 'object').toUpperCase();
  return s as Type;
}

function convertSchemaForLive(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') {
    return { type: 'OBJECT', properties: {} };
  }
  const out: Record<string, unknown> = {
    type: toUpperSchemaType(schema.type ?? 'object'),
  };
  if (typeof schema.description === 'string') out.description = schema.description;
  if (schema.properties && typeof schema.properties === 'object') {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema.properties as Record<string, unknown>)) {
      if (v && typeof v === 'object') {
        props[k] = convertSchemaForLive(v as Record<string, unknown>);
      }
    }
    out.properties = props;
  }
  if (Array.isArray(schema.required)) {
    out.required = schema.required.map(String);
  }
  if (schema.items && typeof schema.items === 'object') {
    out.items = convertSchemaForLive(schema.items as Record<string, unknown>);
  }
  if (Array.isArray(schema.enum)) {
    out.enum = schema.enum.map(String);
  }
  return out;
}

async function bridgeLocalLiveUrl(clientWs: WebSocket, localServiceUrl: string): Promise<void> {
  const check = validateServiceUrl(localServiceUrl);
  if (!check.valid || !check.normalized) {
    sendJson(clientWs, {
      type: 'error',
      status: 400,
      code: 'INVALID_LOCAL_SERVICE_URL',
      message: check.error || `Invalid localServiceUrl: "${localServiceUrl}"`,
    });
    clientWs.close(1008, 'Invalid localServiceUrl');
    return;
  }

  const wsUrl = check.normalized.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');

  let validatedTarget: Awaited<ReturnType<typeof validateEgressUrl>>;
  try {
    validatedTarget = await validateEgressUrl(wsUrl, {
      allowedProtocols: ['ws:', 'wss:'],
      allowLoopback: true,
      allowPrivate: true,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    sendJson(clientWs, {
      type: 'error',
      status: 403,
      code: 'EGRESS_BLOCKED',
      message: msg,
    });
    clientWs.close(1008, 'Egress blocked');
    return;
  }

  let upstreamWs: WebSocket;
  let settled = false;

  try {
    const pinnedLookup = createPinnedLookup(validatedTarget.resolvedIp);
    upstreamWs = new WebSocket(wsUrl, {
      handshakeTimeout: 6000,
      lookup: pinnedLookup,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    sendJson(clientWs, {
      type: 'error',
      status: 502,
      code: 'LOCAL_LIVE_BRIDGE_FAILED',
      message: `Cannot open local live bridge at ${wsUrl}: ${msg}`,
    });
    clientWs.close(1011, 'Local live bridge failed');
    return;
  }

  upstreamWs.on('open', () => {
    settled = true;
    sendJson(clientWs, {
      type: 'connected',
      mode: 'local_live_bridge',
      endpoint: wsUrl,
    });
  });

  upstreamWs.on('unexpected-response', (_req, res) => {
    settled = true;
    let body = '';
    res.on('data', (chunk) => {
      body += chunk.toString();
    });
    res.on('end', () => {
      const clean = sanitizeUpstreamErrorText(body, res.statusCode, res.statusMessage);
      sendJson(clientWs, {
        type: 'error',
        status: res.statusCode ?? 502,
        code: 'INCOMPATIBLE_LOCAL_LIVE_BRIDGE',
        message: `Local service at ${localServiceUrl} does not expose a compatible WebSocket live bridge (${clean.message}). Clear localServiceUrl to use Gemini Live directly.`,
        rawExcerpt: clean.rawExcerpt,
      });
      clientWs.close(1011, 'Incompatible local live bridge');
    });
  });

  upstreamWs.on('error', (err) => {
    if (settled && clientWs.readyState !== WebSocket.OPEN) return;
    settled = true;
    const code = (err as NodeJS.ErrnoException).code ?? 'WS_UPSTREAM_ERROR';
    sendJson(clientWs, {
      type: 'error',
      status: 502,
      code,
      message: `Local live bridge connection to ${localServiceUrl} failed (${code}): ${err.message}. Clear localServiceUrl to use Gemini Live directly, or run a compatible WebSocket live bridge.`,
    });
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.close(1011, 'Upstream live bridge error');
    }
  });

  upstreamWs.on('message', (data) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(data.toString());
    }
  });

  upstreamWs.on('close', (code, reason) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      sendJson(clientWs, {
        type: 'closed',
        code,
        reason: reason.toString() || 'Local live bridge closed connection.',
      });
      clientWs.close(1000);
    }
  });

  clientWs.on('message', (data) => {
    if (upstreamWs.readyState === WebSocket.OPEN) {
      upstreamWs.send(data.toString());
    }
  });

  clientWs.on('close', () => {
    if (
      upstreamWs.readyState === WebSocket.OPEN ||
      upstreamWs.readyState === WebSocket.CONNECTING
    ) {
      upstreamWs.close();
    }
  });
}

export function attachLiveProxy(server: HttpServer,livePath='/ws/live',connectClient:typeof getLiveAiClient=getLiveAiClient): void {
  const wss = new WebSocketServer({ noServer: true });
  const wsSessions = new WeakMap<IncomingMessage, AuthenticatedSessionContext>();

  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    const urlStr = req.url ?? '/';
    const parsed = new URL(urlStr, 'http://localhost');
    if (parsed.pathname!==livePath&&!parsed.pathname.startsWith('/ws/')) {
      return;
    }

    if(!trustedBrowserOrigin(req.headers.origin)){socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");socket.destroy();return;}
    const auth = authManager.verifyUpgradeAuth(req);
    if (!auth.allowed || !auth.session) {
      const statusText = auth.statusCode === 403 ? 'Forbidden' : 'Unauthorized';
      const body = JSON.stringify({ error: auth.reason });
      socket.write(
        `HTTP/1.1 ${auth.statusCode} ${statusText}\r\n` +
          'Content-Type: application/json\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          'Connection: close\r\n\r\n' +
          body
      );
      socket.destroy();
      return;
    }

    if (parsed.pathname !== livePath) {
      const body = JSON.stringify({ error: 'Unknown WebSocket endpoint.' });
      socket.write(
        'HTTP/1.1 404 Not Found\r\n' +
          'Content-Type: application/json\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          'Connection: close\r\n\r\n' +
          body
      );
      socket.destroy();
      return;
    }

    wsSessions.set(req, auth.session);
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', async (clientWs: WebSocket, req: IncomingMessage) => {
    const ownerSession = wsSessions.get(req);
    const expiryTimer=setInterval(()=>{if(!authManager.isSessionActive(ownerSession)&&clientWs.readyState===WebSocket.OPEN)clientWs.close(1008,'Session expired');},1000);expiryTimer.unref();clientWs.once('close',()=>clearInterval(expiryTimer));
    const parsed = new URL(req.url ?? '/ws/live', 'http://localhost');
    const expectedOwner=parsed.searchParams.get('ownerId');
    if(expectedOwner!==null&&expectedOwner!==ownerSession?.userId){sendJson(clientWs,{type:'error',status:403,code:'ACCOUNT_CHANGED',message:'Live conversation account changed.'});clientWs.close(1008,'Account changed');return;}
    const profileId = parsed.searchParams.get('profileId') ?? '';
    const shieldTier: ShieldTier = normalizeShieldTier(parsed.searchParams.get('shieldTier'));
    const webSearch = parsed.searchParams.get('webSearch') === '1';

    const profile = profileId ? store.getProfile(profileId,ownerSession!) : eligibleProfiles(store.listProfiles(ownerSession!),ownerSession).find((p) => p.providerType === 'gemini_live');
    if (!profile) {
      sendJson(clientWs, {
        type: 'error',
        status: 404,
        code: 'PROFILE_NOT_FOUND',
        message: `Profile "${profileId}" was not found.`,
      });
      clientWs.close(1008, 'Profile not found');
      return;
    }

    if(!profileEligible(profile,ownerSession)){sendJson(clientWs,{type:'error',status:403,code:'PROVIDER_NOT_ELIGIBLE',message:GEMINI_ELIGIBILITY_ERROR});clientWs.close(1008,'Provider not eligible');return;}

    if(!providerAccessEnabled(profile,ownerSession)){sendJson(clientWs,{type:'error',status:403,code:'PROVIDER_UNAVAILABLE',message:'Provider connection unavailable.'});clientWs.close(1008,'Provider unavailable');return;}

    // If localServiceUrl is configured on this profile, attempt real live bridge proxy and surface exact upstream failure
    if (!profile.providerConnectionId && profile.localServiceUrl && profile.localServiceUrl.trim()) {
      if(!isApprovedProviderOrigin(profile.localServiceUrl)){sendJson(clientWs,{type:'error',status:403,code:'EGRESS_BLOCKED',message:'Provider destination is not approved by the server operator.'});clientWs.close(1008,'Egress blocked');return;}
      await bridgeLocalLiveUrl(clientWs, profile.localServiceUrl.trim());
      return;
    }

    if (profile.providerType !== 'gemini_live') {
      sendJson(clientWs, {
        type: 'error',
        status: 400,
        code: 'UNSUPPORTED_LIVE_PROVIDER',
        message: `Profile "${profile.name}" uses provider "${profile.providerType}" which does not support Gemini Live WebSocket sessions. Switch to a "gemini_live" profile.`,
      });
      clientWs.close(1008, 'Unsupported provider for /ws/live');
      return;
    }

    const abortController = new AbortController();
    const profileIdentity=JSON.stringify(profile);
    const connectionRevision=providerConnectionRevision(profile,ownerSession);
    const connectionTimer=setInterval(()=>{const current=ownerSession?store.getProfile(profile.id,ownerSession):undefined;if(!current||JSON.stringify(current)!==profileIdentity||!providerAccessEnabled(current,ownerSession)||providerConnectionRevision(current,ownerSession)!==connectionRevision)clientWs.close(1008,'Provider configuration changed; reconnect Live.');},1000);
    clientWs.once('close',()=>clearInterval(connectionTimer));
    let liveSession: LiveSession | null = null;

    clientWs.on('close', () => {
      abortController.abort();
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // ignore
        }
        liveSession = null;
      }
    });

    try {
      const liveAi = connectClient(ownerSession,profile);
      if(ownerSession?.role==='admin')await mcpBridge.syncConfigs(store.listMcpServers());
    const mcpTools = ownerSession?.role==='admin'?[...builtinToolsManager.getTools(), ...mcpBridge.getConnectedTools()]:[];

      const liveTools: Array<Record<string, unknown>> = [];
      if (webSearch) {
        liveTools.push({ googleSearch: {} });
      }
      if (mcpTools.length > 0) {
        const declarations: FunctionDeclaration[] = mcpTools.map((t) => ({
          name: t.qualifiedName,
          description: `[${t.serverName}] ${t.description || t.name}`,
          parameters: convertSchemaForLive(t.inputSchema) as unknown as FunctionDeclaration['parameters'],
        }));
        liveTools.push({ functionDeclarations: declarations });
      }

      const voiceName = profile.voiceName.trim() || 'Zephyr';
      const model = profile.model.trim() || 'gemini-4-live';

      let turnGuard=new ToolOutcomeGuard<Record<string,unknown>>();
      let recovery=new ToolWorkRecovery();
      let turnCompletePending=false;
      let actionBlocked=false;
      let toolTail=Promise.resolve();
      const announced=new Set<string>();
      const recordOutcome=(g:ToolOutcomeGuard<Record<string,unknown>>,id:string,state:ToolState,detail?:string)=>{
        const o=g.transition(id,state,detail);
        if(['denied','failed','cancelled','missing_capability','external_approval_pending'].includes(state)){
          announced.add(id);sendJson(clientWs,{type:'output_transcript',text:formatOutcome(o)+'\n'});
        }
        return o;
      };
      const emitTurn=()=>{
        if(!turnCompletePending||turnGuard.pending)return;
        // Do not submit a second user turn after denial, interruption or an uncertain mutation.
        // The provider has already received the recoverable tool result; at most one internal
        // follow-up is sent if it ends the turn without establishing a verified result.
        if(!actionBlocked&&liveSession&&!abortController.signal.aborted&&recovery.shouldRequestAlternative()){
          turnCompletePending=false;
          try{liveSession.sendRealtimeInput({text:RECOVERY_FOLLOWUP});return;}
          catch{recovery.halt();turnCompletePending=true;}
        }
        const final=turnGuard.finish();
        const frames=profile.providerConnectionId?redactProviderFrameSequence(final.frames,f=>typeof f.text==='string'?String(f.type):undefined,f=>typeof f.text==='string'?f.text:undefined,(f,text)=>({...f,text})):final.frames;
        for(const frame of frames)sendJson(clientWs,frame);
        const remaining=final.notices.filter((_,i)=>i>=final.outcomes.length||!announced.has(final.outcomes[i].callId));
        if(remaining.length)sendJson(clientWs,{type:'output_transcript',text:remaining.join('\n')});
        announced.clear();
        sendJson(clientWs,{type:'turn_complete'});
        turnGuard=new ToolOutcomeGuard<Record<string,unknown>>();recovery=new ToolWorkRecovery();turnCompletePending=false;actionBlocked=false;
      };
      const output=(frame:Record<string,unknown>)=>{if(mcpTools.length>0||(profile.providerConnectionId&&typeof frame.text==='string'))turnGuard.buffer(frame);else sendJson(clientWs,frame);};
      const session = await liveAi.live.connect({
        model,
        signal:abortController.signal,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName,
              },
            },
          },
          systemInstruction: terminalWorkflowInstruction(profile.systemPrompt,mcpTools,webSearch) || undefined,
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          ...(liveTools.length > 0 ? { tools: liveTools as never } : {}),
        },
        callbacks: {
          onopen: () => {
            sendJson(clientWs, {
              type: 'connected',
              mode: 'gemini_live',
              model,
              voiceName,
              shieldTier,
            });
          },
          onmessage: (message: LiveServerMessage) => {
            const sc = message.serverContent;
            if (sc?.inputTranscription?.text) {
              const inputFrame={type:'input_transcript',text:sc.inputTranscription.text};
              if(profile.providerConnectionId)turnGuard.buffer(inputFrame);else sendJson(clientWs,inputFrame);
            }
            if (sc?.outputTranscription?.text) {
              output({
                type: 'output_transcript',
                text: sc.outputTranscription.text,
              });
            }
            if (sc?.interrupted) {
              sendJson(clientWs, { type:'interrupted' });
              if(turnGuard.pending){abortController.abort();clientWs.close(1008,'Tool turn interrupted');return;}
              turnGuard.cancel();turnGuard=new ToolOutcomeGuard<Record<string,unknown>>();recovery=new ToolWorkRecovery();turnCompletePending=false;actionBlocked=false;announced.clear();
              return;
            }
            for (const part of sc?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                output({
                  type: 'audio',
                  data: part.inlineData.data,
                  mimeType: part.inlineData.mimeType ?? 'audio/pcm;rate=24000',
                });
              }
              if (part.text) {
                output({
                  type: 'text',
                  text: part.text,
                });
              }
            }

            const fnCalls = message.toolCall?.functionCalls ?? [];
            if(redactManagedProviderSecrets(JSON.stringify(fnCalls))!==JSON.stringify(fnCalls)){sendJson(clientWs,{type:'error',message:'Provider credential output blocked.'});clientWs.close(1008,'Credential output blocked');return;}
            if (fnCalls.length > 0 && liveSession) {
              const guard=turnGuard;
              const batch=fnCalls.map(call=>({call,callId:call.id||crypto.randomUUID()}));
              try{for(const {call,callId} of batch)guard.request(callId,call.name||'unknown_tool');}
              catch{abortController.abort();clientWs.close(1008,'Duplicate tool call rejected');return;}
              toolTail=toolTail.then(async()=>{
                const responses = [];
                for (const {call,callId} of batch) {
                  if(abortController.signal.aborted)return;
                  const fnName = call.name || '';
                  const args=prepareBuiltinArguments(fnName,call.args&&typeof call.args==='object'&&!Array.isArray(call.args)?call.args as Record<string,unknown>:{});
                  const builtinDef = builtinToolsManager.resolveTool(fnName);
                  const resolved = builtinDef ? null : mcpBridge.resolveTool(fnName);
                  const displayToolName = builtinDef?.name ?? resolved?.tool.name ?? fnName;
                  const serverName =
                    builtinDef?.serverName ?? resolved?.tool.serverName ?? 'unregistered';
                  const riskLevel = invocationToolRisk(builtinDef?displayToolName:'',builtinDef?.riskLevel ?? resolved?.tool.riskLevel ?? 'mutating',args);
                  const securityTier = !builtinDef&&displayToolName==='terminal_session'?3:classifyToolSecurityTier(
                    displayToolName,
                    riskLevel,
                    args,
                    builtinDef?.description ?? resolved?.tool.description
                  );
                  const startedAt = new Date().toISOString();

                  const attempt=recovery.start(builtinDef?.qualifiedName??resolved?.tool.qualifiedName??fnName,args);
                  if(!attempt.allowed){
                    const wasBlocked=actionBlocked;
                    recordOutcome(guard,callId,wasBlocked?'denied':'failed',attempt.error);
                    actionBlocked=!attempt.retryable;
                    auditLog.record({actorUsername:ownerSession?.username||'unknown',actorRole:ownerSession?.role,sessionHash:ownerSession?.sessionHash,action:'tool.recovery_blocked',target:`${serverName}:${displayToolName}`,outcome:'error',detail:attempt.error});
                    sendJson(clientWs,{type:'tool_call_end',item:{callId,tool_name:displayToolName,server:serverName,status:wasBlocked?'denied':'failed',args,error:attempt.error,riskLevel,securityTier,shieldTier,startedAt,completedAt:new Date().toISOString(),durationMs:0} satisfies ToolTimelineItem});
                    responses.push({id:callId,name:fnName,response:{error:attempt.error,executed:false,recoverable:attempt.retryable,recovery:recoveryMessage(attempt.retryable)}});
                    continue;
                  }

                  // Non-bypassable backend floor: block credential-exfiltration attempts even in full_access
                  const exfil = checkCredentialExfiltration(displayToolName, args);
                  const missing=!builtinDef&&!resolved;
                  const activeAdmin=ownerSession?.role==='admin'&&authManager.isSessionActive(ownerSession);
                  const preflight=!activeAdmin?'Active administrator session required.':builtinDef&&!exfil.blocked&&!actionBlocked?await preflightBuiltinTool(displayToolName,args,ownerSession?.role):undefined;
                  if (exfil.blocked||missing||preflight||actionBlocked) {
                    const missingCapability=activeAdmin&&missing&&!exfil.blocked&&!actionBlocked;
                    const argumentFailure=Boolean(activeAdmin&&builtinDef&&!exfil.blocked&&!actionBlocked&&preflight&&preflight===builtinArgumentError(displayToolName,args));
                    const recoverable=recovery.noteFailure(attempt.key,missingCapability||argumentFailure);
                    const state=missingCapability?'missing_capability':argumentFailure?'failed':'denied';
                    recordOutcome(guard,callId,state,recoverable?recoveryMessage(true):preflight?'The target or requested parameters did not pass validation.':undefined);
                    const errMsg = actionBlocked?'A previous action did not complete. Start a new turn before another action.':preflight||(missing?'The requested tool is not registered.':exfil.reason)||'Blocked by Shield credential-exfiltration policy.';
                    actionBlocked=!recoverable;
                    auditLog.record({
                      actorUsername: ownerSession?.username || 'unknown',
                      actorRole: ownerSession?.role,
                      sessionHash: ownerSession?.sessionHash,
                      action: missingCapability||argumentFailure?'tool.validation_failed':'tool.shield_blocked',
                      target: `${serverName}:${displayToolName}`,
                      outcome: missingCapability||argumentFailure?'error':'denied',
                      detail: errMsg,
                    });
                    sendJson(clientWs, {
                      type: 'tool_call_end',
                      item: {
                        callId,
                        tool_name: displayToolName,
                        server: serverName,
                        status: missingCapability||argumentFailure?'failed':'denied',
                        args,
                        error: errMsg,
                        riskLevel,
                        securityTier,
                        shieldTier,
                        startedAt,
                        completedAt: new Date().toISOString(),
                        durationMs: 0,
                      } satisfies ToolTimelineItem,
                    });
                    responses.push({
                      id: callId,
                      name: fnName,
                      response: { error: errMsg, denied: !missingCapability&&!argumentFailure,executed:false,recoverable,recovery:recoveryMessage(recoverable) },
                    });
                    continue;
                  }

                  const needsApproval = shieldRequiresApproval(shieldTier, riskLevel, securityTier);

                  let approvalId: string | undefined;
                  if (needsApproval) {
                    approvalId = approvalBroker.createApprovalId();
                    guard.transition(callId,'awaiting_approval');
                    sendJson(clientWs, {
                      type: 'approval_required',
                      item: {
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
                      } satisfies ToolTimelineItem,
                    });

                    const decision = await approvalBroker.waitForDecision({
                      approvalId,
                      tool_name: displayToolName,
                      server: serverName,
                      riskLevel,
                      securityTier,
                      owner: ownerSession,
                      args,
                      signal: abortController.signal,
                    });

                    if (decision !== 'approve') {
                      recordOutcome(guard,callId,'denied');actionBlocked=true;recovery.halt();
                      const errMsg =
                        securityTier === 3
                          ? `Tier 3 action denied by owner (explicit approval required even in "${shieldTier}").`
                          : `Execution denied by user under Shield tier "${shieldTier}".`;
                      sendJson(clientWs, {
                        type: 'tool_call_end',
                        item: {
                          callId,
                          tool_name: displayToolName,
                          server: serverName,
                          status: 'denied',
                          args,
                          error: errMsg,
                          riskLevel,
                          securityTier,
                          approvalId,
                          shieldTier,
                          startedAt,
                          completedAt: new Date().toISOString(),
                          durationMs: 0,
                        } satisfies ToolTimelineItem,
                      });
                      responses.push({
                        id: callId,
                        name: fnName,
                        response: { error: errMsg, denied: true },
                      });
                      continue;
                    }
                  }

                  if(abortController.signal.aborted)return;
                  const recheck=(ownerSession?.role!=='admin'||!authManager.isSessionActive(ownerSession))?'Active administrator session required.':builtinDef?await preflightBuiltinTool(displayToolName,args,ownerSession?.role):undefined;
                  if(recheck){recovery.halt();recordOutcome(guard,callId,'denied','Target policy changed or validation failed.');actionBlocked=true;sendJson(clientWs,{type:'tool_call_end',item:{callId,tool_name:displayToolName,server:serverName,status:'denied',args,error:recheck,riskLevel,securityTier,shieldTier,startedAt,completedAt:new Date().toISOString(),durationMs:0} satisfies ToolTimelineItem});responses.push({id:callId,name:fnName,response:{error:recheck,denied:true,executed:false}});continue;}
                  guard.transition(callId,'running');
                  sendJson(clientWs, {
                    type: 'tool_call_start',
                    item: {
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
                    } satisfies ToolTimelineItem,
                  });

                  const exec: {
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
                  } = builtinDef
                    ? await builtinToolsManager.executeTool(fnName, args, {
                        actor:ownerSession,
                        signal: abortController.signal,
                        onChunk: (ev) => {
                          sendJson(clientWs, {
                            type: 'tool_output_chunk',
                            callId,
                            stream: ev.stream,
                            chunk: ev.chunk,
                            truncated: ev.truncated,
                          });
                        },
                      })
                    : await mcpBridge.executeTool(fnName, args, abortController.signal);

                  const recoverable=exec.ok?false:recovery.noteFailure(attempt.key,mayAttemptAlternative({stage:abortController.signal.aborted?'cancelled':exec.pendingApproval?'pending':'execution',toolName:displayToolName,builtin:Boolean(builtinDef),riskLevel,securityTier,args,error:exec.error,output:exec.output}));
                  if(exec.ok)recovery.success();
                  recordOutcome(guard,callId,exec.pendingApproval?'external_approval_pending':exec.ok?'completed':'failed',exec.ok&&builtinDef?describeVerifiedNetworkResult(displayToolName,exec.output):recoverable?recoveryMessage(true):undefined);
                  if(!exec.ok&&!recoverable)actionBlocked=true;
                  auditLog.record({
                    actorUsername: ownerSession?.username || 'unknown',
                    actorRole: ownerSession?.role,
                    sessionHash: ownerSession?.sessionHash,
                    action: 'tool.executed',
                    target: `${exec.serverName}:${exec.toolName}`,
                    outcome: exec.ok ? 'allowed' : 'error',
                    detail: exec.ok
                      ? `Live tool completed in ${exec.durationMs}ms (Tier ${securityTier}, Shield ${shieldTier}).`
                      : exec.error,
                  });

                  sendJson(clientWs, {
                    type: 'tool_call_end',
                    item: {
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
                    } satisfies ToolTimelineItem,
                  });

                  responses.push({
                    id: callId,
                    name: fnName,
                    response: exec.ok
                      ? { result: exec.output ?? { ok: true } }
                      : { error: exec.error ?? 'Tool execution failed',pendingApproval:exec.pendingApproval??false,executed:false,recoverable,recovery:recoveryMessage(recoverable) },
                  });
                }

                if (liveSession && responses.length > 0 && !abortController.signal.aborted) {
                  // A completion before the response is not the provider's post-tool answer boundary.
                  turnCompletePending=false;
                  liveSession.sendToolResponse({ functionResponses: responses });
                }
                emitTurn();
              }).catch(()=>{abortController.abort();sendJson(clientWs,{type:'error',status:500,code:'TOOL_TURN_FAILED',message:'The tool turn could not be verified.'});clientWs.close(1011,'Tool turn failed');});
            }
            if(sc?.turnComplete){turnCompletePending=true;emitTurn();}
          },
          onerror: (errEvent) => {
            const parsed = extractUpstreamError(
              (errEvent as unknown as { error?: unknown; message?: string })?.error ?? errEvent
            );
            sendJson(clientWs, {
              type: 'error',
              status: parsed.status ?? 502,
              code: parsed.code ?? 'GEMINI_LIVE_ERROR',
              message: parsed.message,
            });
          },
          onclose: (closeEvent) => {
            const code = closeEvent?.code ?? 1000;
            const reason = closeEvent?.reason || '';
            if (code !== 1000 && reason) {
              sendJson(clientWs, {
                type: 'error',
                status: code,
                code: `LIVE_CLOSED_${code}`,
                message: `Gemini Live session closed (${code}): ${reason}`,
              });
            } else {
              sendJson(clientWs, {
                type: 'closed',
                code,
                reason: reason || 'Gemini Live session ended.',
              });
            }
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.close(1000);
            }
          },
        },
      });

      liveSession = session;

      clientWs.on('message', (rawData) => {
        if(!authManager.isSessionActive(ownerSession)){clientWs.close(1008,'Session expired');return;}
        if (!liveSession) return;
        try {
          const msg = JSON.parse(rawData.toString()) as {
            type?: string;
            data?: string;
            mimeType?: string;
            text?: string;
          };
          if (msg.type === 'audio' && msg.data) {
            liveSession.sendRealtimeInput({
              audio: {
                data: msg.data,
                mimeType: msg.mimeType || 'audio/pcm;rate=16000',
              },
            });
          } else if (msg.type === 'video' && msg.data) {
            liveSession.sendRealtimeInput({
              video: {
                data: msg.data,
                mimeType: msg.mimeType || 'image/jpeg',
              },
            });
          } else if (msg.type === 'text' && msg.text) {
            liveSession.sendRealtimeInput({
              text: msg.text,
            });
          }
        } catch (err) {
          sendJson(clientWs, {
            type: 'error',
            status: 400,
            code: 'INVALID_LIVE_FRAME',
            message: err instanceof Error ? err.message : 'Invalid Live WebSocket message frame.',
          });
        }
      });
    } catch (err) {
      const parsed = extractUpstreamError(err);
      sendJson(clientWs, {
        type: 'error',
        status: parsed.status ?? 502,
        code: parsed.code ?? 'GEMINI_LIVE_CONNECT_FAILED',
        message: parsed.message,
      });
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.close(1011, 'Gemini Live connect failed');
      }
    }
  });
}
