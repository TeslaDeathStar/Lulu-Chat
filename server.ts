import {getProviderRequest,providerAccessEnabled,redactManagedProviderSecrets} from './server/providerConnectionRegistry.ts';
import {registerModelProviderRoutes} from './server/modelProviders.ts';
import 'dotenv/config';
import { registerCompanionRoutes } from './server/companion.ts';
import express from 'express';
import http from 'http';
import path from 'path';
import crypto from 'node:crypto';
import type { Conversation, UpstreamModelItem, VoiceItem } from './src/shared/types.ts';
import { auditLog } from './server/audit.ts';
import {
  authManager,
  clearSessionCookie,
  getRequestAuthSession,
  requireAdminMiddleware,
  requireAuthMiddleware,
  setSessionCookie,
  verifyCsrfMiddleware,
} from './server/auth.ts';
import { builtinToolsManager, shutdownTrackedProcesses } from './server/builtinTools.ts';
import { handleChatStream } from './server/chatStream.ts';
import { safeFetch } from './server/egress.ts';
import { extractUpstreamError, getAiClient, getLiveAiClient,redactManagedProviderData,includeGeminiModel } from './server/geminiClient.ts';
import { attachLiveProxy } from './server/liveProxy.ts';
import { mcpBridge } from './server/mcpBridge.ts';
import {isApprovedProviderOrigin} from './server/providerDestinations.ts';
import {eligibleProfiles,profileEligible,isGeminiEligible,GEMINI_ELIGIBILITY_ERROR} from './server/providerEligibility.ts';
import {publicMcpConfig} from './server/mcpSecretVault.ts';
import { sanitizeUpstreamErrorText } from './server/sanitize.ts';
import { approvalBroker } from './server/shield.ts';
import {listEdgeVoices,synthesizeEdge} from './server/edgeSpeech.ts';
import {whisperAvailable,transcribeWhisper} from './server/whisperSpeech.ts';
import { store, validateServiceUrl } from './server/store.ts';

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.set('trust proxy',process.env.LULU_TRUST_PROXY?.trim()||false);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use('/api/speech/whisper',express.json({limit:'2100kb'}));
  app.use(express.json({ limit: '50mb' }));
  app.use('/api', verifyCsrfMiddleware);

  // --- Public Auth Endpoints (Enrollment, Sign-In, Status, Sign-Out) ---
  app.get('/api/auth/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const status = authManager.getStatus(req);
    if (status.idleLocked) {
      clearSessionCookie(res, req);
    }
    res.json(status);
  });

  app.post('/api/auth/setup', async (req, res) => {
    const expected=process.env.LULU_BOOTSTRAP_TOKEN??'';const provided=req.body?.bootstrapToken;
    if(!/^[a-fA-F0-9]{64}$/.test(expected)||typeof provided!=='string'||Buffer.byteLength(provided)!==Buffer.byteLength(expected)||!crypto.timingSafeEqual(Buffer.from(provided),Buffer.from(expected))){res.status(403).json({error:'Valid one-time enrollment token required.'});return;}
    const result = await authManager.setupOneTime(req.body ?? {});
    if (!result.ok || !result.token || !result.status) {
      res.status(result.statusCode ?? 400).json({ error: result.error });
      return;
    }
    setSessionCookie(res, req, result.token);
    res.status(201).json({ status: result.status });
  });

  app.post('/api/auth/login', async (req, res) => {
    const ipKey = req.ip || req.socket.remoteAddress || 'unknown';
    const result = await authManager.login(req.body ?? {}, ipKey);
    if (!result.ok || !result.token || !result.status) {
      res.status(result.statusCode ?? 401).json({ error: result.error });
      return;
    }
    setSessionCookie(res, req, result.token);
    res.json({ status: result.status });
  });

  app.post('/api/auth/logout', (req, res) => {
    authManager.logoutCurrent(req);
    clearSessionCookie(res, req);
    res.json({ ok: true });
  });

  // --- Strict Authentication Gate for All Remaining /api/* Routes ---
  app.use('/api', requireAuthMiddleware);
  registerCompanionRoutes(app);
  registerModelProviderRoutes(app);

  // Voice requests carry the exact signed-in account to reject stale tabs after account changes.
  app.use('/api',(req,res,next)=>{
    const expected=req.get('X-Lulu-Voice-Account');
    if(expected!==undefined&&expected!==getRequestAuthSession(res)?.username){res.status(403).json({error:'Voice session account changed.'});return;}
    next();
  });

  // Immutable account binding for all current browser history/turn requests.
  app.use('/api',(req,res,next)=>{
    const expected=req.get('X-Lulu-Conversation-Owner');
    if(expected!==undefined&&expected!==getRequestAuthSession(res)?.userId){res.status(403).json({error:'Conversation account changed.'});return;}
    next();
  });

  // --- Authenticated Session & Security Controls ---
  app.post('/api/auth/ping', (req, res) => {
    res.json({ ok: true, status: authManager.getStatus(req) });
  });

  app.put('/api/auth/settings', requireAdminMiddleware, (req, res) => {
    const actor = getRequestAuthSession(res);
    const result = authManager.setIdleTimeoutMinutes(req.body?.idleTimeoutMinutes, actor);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({
      ok: true,
      idleTimeoutMinutes: result.idleTimeoutMinutes,
      status: authManager.getStatus(req),
    });
  });

  // --- Multi-User Account Management (Admin Only) & Audit Attribution ---
  app.get('/api/auth/users', requireAdminMiddleware, (_req, res) => {
    res.json({ users: authManager.listUsers() });
  });

  app.post('/api/auth/users', requireAdminMiddleware, async (req, res) => {
    const actor = getRequestAuthSession(res)!;
    const result = await authManager.createUser(req.body ?? {}, actor);
    if (!result.ok || !result.user) {
      res.status(result.statusCode ?? 400).json({ error: result.error });
      return;
    }
    res.status(201).json({ user: result.user });
  });

  app.delete('/api/auth/users/:username', requireAdminMiddleware, (req, res) => {
    const actor = getRequestAuthSession(res)!;
    const result = authManager.deleteUser(req.params.username, actor);
    if (!result.ok) {
      res.status(result.statusCode ?? 400).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/auth/audit', requireAdminMiddleware, (req, res) => {
    const actor = getRequestAuthSession(res);
    const limit = Number(req.query.limit) || 50;
    const entries =
      actor?.role === 'admin'
        ? auditLog.listRecent({ limit })
        : auditLog.listRecent({ limit, actorUsername: actor?.username });
    res.json({ entries });
  });

  app.post('/api/auth/wipe', requireAdminMiddleware, (req, res) => {
    const actor = getRequestAuthSession(res);
    if (actor) {
      auditLog.record({
        actorUsername: actor.username,
        actorRole: actor.role,
        sessionHash: actor.sessionHash,
        action: 'auth.wipe',
        outcome: 'allowed',
        detail: 'Cleared only the authenticated account conversations and revoked current session.',
      });
    }
    store.clearAllConversations(actor!);
    authManager.logoutCurrent(req);
    clearSessionCookie(res, req);
    res.json({ ok: true });
  });

  // --- Model Profiles CRUD ---
  app.get('/api/profiles', (_req, res) => {
    const actor=getRequestAuthSession(res)!;
    res.setHeader('Cache-Control','no-store');res.json({profiles:eligibleProfiles(store.listProfiles(actor),actor)});
  });

  app.post('/api/profiles', requireAdminMiddleware, (req, res) => {
    const actor=getRequestAuthSession(res)!;
    if(!profileEligible(req.body??{},actor)){res.status(403).json({error:GEMINI_ELIGIBILITY_ERROR});return;}
    const result = store.createProfile(req.body ?? {},actor);
    if (result.error) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.status(201).json({ profile: result.profile });
  });

  app.put('/api/profiles/:id', requireAdminMiddleware, (req, res) => {
    const actor=getRequestAuthSession(res)!;const existing=store.getProfile(req.params.id,actor);
    if(existing&&!profileEligible({...existing,...req.body},actor)){res.status(403).json({error:GEMINI_ELIGIBILITY_ERROR});return;}
    const result = store.updateProfile(req.params.id, req.body ?? {},actor);
    if (result.error) {
      const code = result.error.includes('not found') ? 404 : 400;
      res.status(code).json({ error: result.error });
      return;
    }
    res.json({ profile: result.profile });
  });

  app.delete('/api/profiles/:id', requireAdminMiddleware, (req, res) => {
    const result = store.deleteProfile(req.params.id,getRequestAuthSession(res)!);
    if (!result.ok) {
      const code = result.error?.includes('not found') ? 404 : 400;
      res.status(code).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  });

  // --- Live Upstream Model Discovery ---
  app.get('/api/models', async (req, res) => {
    res.set('Cache-Control','no-store');
    const profileId = typeof req.query.profileId === 'string' ? req.query.profileId.trim() : '';
    const actor=getRequestAuthSession(res)!;
    const profile = profileId ? store.getProfile(profileId,actor) : eligibleProfiles(store.listProfiles(actor),actor)[0];

    if (!profile) {
      res.status(404).json({ error: `Profile "${profileId}" not found.` });
      return;
    }

    if(!profileEligible(profile,actor)){res.status(403).json({error:GEMINI_ELIGIBILITY_ERROR});return;}
    if(!providerAccessEnabled(profile,actor)){res.status(403).json({error:'Provider connection unavailable.'});return;}
    try {
      if(!profile.providerConnectionId&&profile.localServiceUrl&&!isApprovedProviderOrigin(profile.localServiceUrl)){res.status(403).json({error:'Provider destination is not approved by the server operator.'});return;}
      if (profile.providerType === 'ollama') {
        const check = validateServiceUrl(profile.localServiceUrl);
        if (!check.valid || !check.normalized) {
          res.status(400).json({
            error:
              check.error ||
              'Ollama profile requires a valid localServiceUrl (e.g. http://127.0.0.1:11434).',
          });
          return;
        }
        const endpoint=`${check.normalized}/api/tags`;
        const request=getProviderRequest(profile,endpoint,actor);
        const {response:upstream}=await safeFetch(endpoint,{headers:request.headers,signal:AbortSignal.timeout(8000)},request.policy);
        if (!upstream.ok) {
          const text=request.managed?(await upstream.body?.cancel().catch(()=>{}),'Provider request failed.'):await upstream.text().catch(()=> '');
          const clean=sanitizeUpstreamErrorText(redactManagedProviderSecrets(text),upstream.status,request.managed?undefined:upstream.statusText);
          res.status(upstream.status).json({
            error: `Ollama GET /api/tags failed — ${clean.message}`,
            rawExcerpt: clean.rawExcerpt,
            provider: 'ollama',
          });
          return;
        }
        const data = (await upstream.json()) as {
          models?: Array<{
            name?: string;
            model?: string;
            size?: number;
            modified_at?: string;
            details?: { parameter_size?: string; quantization_level?: string };
          }>;
        };
        const models: UpstreamModelItem[] = (data.models ?? []).map((m) => {
          const id = m.name || m.model || '';
          const parts = [m.details?.parameter_size, m.details?.quantization_level].filter(Boolean);
          return {
            id,
            name: id,
            details: parts.length ? parts.join(' · ') : undefined,
            sizeBytes: typeof m.size === 'number' ? m.size : undefined,
            modifiedAt: m.modified_at,
          };
        });
        res.json(redactManagedProviderData({ models, source: 'ollama', endpoint }));
        return;
      }

      if (profile.providerType === 'openai_compatible') {
        const check = validateServiceUrl(profile.localServiceUrl);
        if (!check.valid || !check.normalized) {
          res.status(400).json({
            error:
              check.error ||
              'OpenAI-compatible profile requires a valid localServiceUrl (e.g. http://127.0.0.1:8000/v1).',
          });
          return;
        }
        const endpoint = check.normalized.endsWith('/v1')
          ? `${check.normalized}/models`
          : `${check.normalized}/v1/models`;
        const request=getProviderRequest(profile,endpoint,actor);
        const {response:upstream}=await safeFetch(endpoint,{headers:request.headers,signal:AbortSignal.timeout(8000)},request.policy);
        if (!upstream.ok) {
          const text=request.managed?(await upstream.body?.cancel().catch(()=>{}),'Provider request failed.'):await upstream.text().catch(()=> '');
          const clean=sanitizeUpstreamErrorText(redactManagedProviderSecrets(text),upstream.status,request.managed?undefined:upstream.statusText);
          res.status(upstream.status).json({
            error: `Upstream GET ${endpoint} failed — ${clean.message}`,
            rawExcerpt: clean.rawExcerpt,
            provider: 'openai_compatible',
          });
          return;
        }
        const data = (await upstream.json()) as {
          data?: Array<{ id?: string; owned_by?: string }>;
        };
        const models: UpstreamModelItem[] = (data.data ?? [])
          .filter((m) => Boolean(m.id))
          .map((m) => ({
            id: m.id!,
            name: m.id!,
            details: m.owned_by ? `owner: ${m.owned_by}` : undefined,
          }));
        res.json(redactManagedProviderData({ models, source: 'openai_compatible', endpoint }));
        return;
      }

      // Live Gemini API model listing
      const client = profile.providerType === 'gemini_live' ? getLiveAiClient(actor,profile) : getAiClient(actor,profile);
      const pager = await client.models.list({ config: { pageSize: 100 } });
      const models: UpstreamModelItem[] = [];
      for await (const m of pager) {
        if(profile.providerConnectionId&&!includeGeminiModel(profile.providerType,m))continue;
        const rawName = m.name ?? '';
        const id = rawName.replace(/^models\//, '');
        if (!id) continue;
        models.push({
          id,
          name: m.displayName || id,
          details: m.description ? m.description.slice(0, 90) : undefined,
        });
        if (models.length >= 120) break;
      }
      res.json(redactManagedProviderData({ models, source: profile.providerType }));
    } catch (err) {
      const parsed = extractUpstreamError(err);
      res.status(parsed.status && parsed.status >= 400 && parsed.status < 600 ? parsed.status : 502).json({
        error: parsed.message,
        rawExcerpt: parsed.rawExcerpt,
        code: parsed.code,
        provider: profile.providerType,
      });
    }
  });

  // Non-Live speech is a separate opt-in server provider. Explicit user click only.
  app.get('/api/speech/edge/voices',async (_req,res)=>{
    res.set('Cache-Control','no-store');
    try{res.json({voices:await listEdgeVoices()});}
    catch{res.status(503).json({error:'Edge TTS is not connected to Lulu.'});}
  });
  app.post('/api/speech/edge/:profileId',async (req,res)=>{
    res.set('Cache-Control','no-store');
    const profile=store.getProfile(req.params.profileId,getRequestAuthSession(res)!);
    if(!profile){res.status(404).json({error:'Profile not found.'});return;}
    if(!profileEligible(profile,getRequestAuthSession(res))){res.status(403).json({error:GEMINI_ELIGIBILITY_ERROR});return;}
    if(!req.body||typeof req.body!=='object'||Array.isArray(req.body)||Object.keys(req.body).length!==1||!Object.hasOwn(req.body,'text')){
      res.status(400).json({error:'Speech requires only the selected text.'});return;
    }
    try{
      const audio=await synthesizeEdge(profile,req.body.text);
      res.type('audio/mpeg').send(Buffer.from(audio));
    }catch(e){res.status(400).json({error:e instanceof Error?e.message:'Edge TTS unavailable.'});}
  });

  app.get('/api/speech/whisper/status',async (_req,res)=>{res.set('Cache-Control','no-store').json({available:await whisperAvailable()});});
  app.post('/api/speech/whisper/:profileId',async(req,res)=>{
    res.set('Cache-Control','no-store');
    if(req.get('X-Lulu-Voice-Account')!==getRequestAuthSession(res)?.username){res.status(403).json({error:'Voice session account required.'});return;}
    const profile=store.getProfile(req.params.profileId,getRequestAuthSession(res)!);
    if(!profile){res.status(404).json({error:'Profile not found.'});return;}
    if(!profileEligible(profile,getRequestAuthSession(res))){res.status(403).json({error:GEMINI_ELIGIBILITY_ERROR});return;}
    if(!req.body||typeof req.body!=='object'||Array.isArray(req.body)||Object.keys(req.body).length!==1||!Object.hasOwn(req.body,'audioWav')){res.status(400).json({error:'Only the microphone WAV is accepted.'});return;}
    try{const text=await transcribeWhisper(profile,req.body.audioWav);res.json({text});}
    catch(e){res.status(400).json({error:e instanceof Error?e.message:'Whisper transcription failed.'});}
  });

  // --- Live Gemini Voices Discovery ---
  app.get('/api/voices', async (req, res) => {
    res.set('Cache-Control','no-store');
    if(!isGeminiEligible(getRequestAuthSession(res))){res.status(403).json({error:GEMINI_ELIGIBILITY_ERROR});return;}
    try {
      const actor=getRequestAuthSession(res);
      const requestedId=req.query.profileId;
      const profile=requestedId===undefined?{providerType:'gemini_live' as const,localServiceUrl:''}:typeof requestedId==='string'&&requestedId&&actor?store.getProfile(requestedId,actor):undefined;
      if(!profile||profile.providerType!=='gemini_live'||!providerAccessEnabled(profile,actor)){res.status(403).json({error:'Selected Gemini Live profile unavailable.'});return;}
      const liveAi = getLiveAiClient(actor,profile);
      const voicesApi = (liveAi as unknown as {
        voices?: {
          list: (opts: Record<string, unknown>) => Promise<{
            voices?: Array<{
              id?: string;
              display_name?: string;
              gender?: string;
              language_code?: string;
              description?: string;
            }>;
          }>;
        };
      }).voices;

      if (!voicesApi || typeof voicesApi.list !== 'function') {
        res.status(501).json({
          error: 'Installed @google/genai SDK does not expose liveAi.voices.list().',
        });
        return;
      }

      const result = await voicesApi.list({ type: ['prebuilt'], page_size: 100 });
      const voices: VoiceItem[] = (result.voices ?? [])
        .filter((v) => Boolean(v.id))
        .map((v) => ({
          id: v.id!,
          displayName: v.display_name || v.id!,
          gender: v.gender,
          languageCode: v.language_code,
          description: v.description,
        }));
      res.json(redactManagedProviderData({ voices }));
    } catch (err) {
      const parsed = extractUpstreamError(err);
      res.status(parsed.status && parsed.status >= 400 && parsed.status < 600 ? parsed.status : 502).json({
        error: parsed.message,
        rawExcerpt: parsed.rawExcerpt,
        code: parsed.code,
      });
    }
  });

  // --- Conversations History Persistence (Owner-Isolated) ---
  function historyRevision(req:express.Request):string|null|undefined {
    const revision=req.get('X-Lulu-History-Revision');
    return revision==='new'?null:revision;
  }
  app.get('/api/conversations', (_req, res) => {
    res.setHeader('Cache-Control','no-store');
    const owner = getRequestAuthSession(res);
    res.json({ conversations: store.listConversations(owner!) });
  });

  app.post('/api/conversations', (req, res) => {
    const owner = getRequestAuthSession(res);
    const result = store.upsertConversation(req.body as Conversation, owner!,historyRevision(req));
    if (result.error || !result.conversation) {
      res.status(result.status ?? 400).json({ error: result.error });
      return;
    }
    res.status(201).json({ conversation: result.conversation });
  });

  app.put('/api/conversations/:id', (req, res) => {
    const owner = getRequestAuthSession(res);
    const body = (req.body ?? {}) as Conversation;
    const result = store.upsertConversation({ ...body, id: req.params.id }, owner!,historyRevision(req));
    if (result.error || !result.conversation) {
      res.status(result.status ?? 400).json({ error: result.error });
      return;
    }
    res.json({ conversation: result.conversation });
  });

  app.delete('/api/conversations/:id', (req, res) => {
    const owner = getRequestAuthSession(res);
    const result = store.deleteConversation(req.params.id, owner!,historyRevision(req));
    if (!result.ok) {
      res.status(result.status ?? 404).json({ error: result.error || 'Conversation not found.' });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/memories',(req,res)=>{const owner=getRequestAuthSession(res)!;res.json({memories:store.listMemories(owner,typeof req.query.profileId==='string'?req.query.profileId:undefined)});});
  app.post('/api/memories',(req,res)=>{const out=store.createMemory(req.body??{},getRequestAuthSession(res)!);res.status(out.status??(out.memory?201:400)).json(out);});
  app.put('/api/memories/:id',(req,res)=>{const out=store.updateMemory(req.params.id,req.body??{},getRequestAuthSession(res)!);res.status(out.status??(out.memory?200:400)).json(out);});
  app.delete('/api/memories/:id',(req,res)=>{const out=store.deleteMemory(req.params.id,getRequestAuthSession(res)!);res.status(out.status??(out.ok?200:404)).json(out);});
  app.get('/api/admin/ownership-migration',requireAdminMiddleware,(_req,res)=>{res.json(store.getOwnershipMigrationSummary(getRequestAuthSession(res)!));});
  // --- MCP Servers & Tools ---
  app.get('/api/mcp/servers', requireAdminMiddleware, (_req, res) => {
    res.json({ servers: store.listMcpServers().map(publicMcpConfig) });
  });

  app.post('/api/mcp/servers', requireAdminMiddleware, async (req, res) => {
    const result = store.createMcpServer(req.body ?? {});
    if (result.error || !result.server) {
      res.status(400).json({ error: result.error });
      return;
    }
    const status = await mcpBridge.reconnect(result.server);
    res.status(201).json({ server: publicMcpConfig(result.server), status });
  });

  app.put('/api/mcp/servers/:id', requireAdminMiddleware, async (req, res) => {
    const result = store.updateMcpServer(req.params.id, req.body ?? {});
    if (result.error || !result.server) {
      const code = result.error?.includes('not found') ? 404 : 400;
      res.status(code).json({ error: result.error });
      return;
    }
    const status = await mcpBridge.reconnect(result.server);
    res.json({ server: publicMcpConfig(result.server), status });
  });

  app.delete('/api/mcp/servers/:id', requireAdminMiddleware, async (req, res) => {
    const result = store.deleteMcpServer(req.params.id);
    if (!result.ok) {
      res.status(404).json({ error: result.error });
      return;
    }
    await mcpBridge.syncConfigs(store.listMcpServers());
    res.json({ ok: true });
  });

  app.post('/api/mcp/servers/:id/reconnect', requireAdminMiddleware, async (req, res) => {
    const cfg = store.getMcpServer(req.params.id);
    if (!cfg) {
      res.status(404).json({ error: 'MCP server not found.' });
      return;
    }
    const status = await mcpBridge.reconnect(cfg);
    res.json({ status });
  });

  app.get('/api/tools', async (req, res) => {
    if(getRequestAuthSession(res)?.role!=='admin'){res.json({servers:[],tools:[],builtinTools:[],pendingApprovals:[]});return;}
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const owner = getRequestAuthSession(res);
    const snapshot = await mcpBridge.getSnapshot(store.listMcpServers(), refresh);
    res.json({
      ...snapshot,
      builtinTools: builtinToolsManager.getTools(),
      builtinConfig: builtinToolsManager.getConfig(),
      builtinRuntime: builtinToolsManager.getRuntimeInfo(),
      pendingApprovals: approvalBroker.listPending(owner),
    });
  });

  app.get('/api/tools/builtin-config', requireAdminMiddleware, (_req, res) => {
    res.json({
      config: builtinToolsManager.getConfig(),
      runtime: builtinToolsManager.getRuntimeInfo(),
    });
  });

  app.put('/api/tools/builtin-config', requireAdminMiddleware, (req, res) => {
    const result = builtinToolsManager.updateConfig(req.body ?? {});
    if (result.error || !result.config || !result.runtime) {
      res.status(400).json({ error: result.error || 'Invalid built-in tool configuration.' });
      return;
    }
    res.json({
      config: result.config,
      runtime: result.runtime,
    });
  });

  app.post('/api/tools/approve', requireAdminMiddleware, (req, res) => {
    const { approvalId, decision } = (req.body ?? {}) as {
      approvalId?: string;
      decision?: string;
    };
    if (!approvalId || typeof approvalId !== 'string') {
      res.status(400).json({ error: 'approvalId is required.' });
      return;
    }
    if (decision !== 'approve' && decision !== 'deny') {
      res.status(400).json({ error: 'decision must be "approve" or "deny".' });
      return;
    }
    const owner = getRequestAuthSession(res);
    const outcome = approvalBroker.decide(approvalId, decision, owner);
    if (!outcome.ok) {
      res.status(outcome.status ?? 404).json({ error: outcome.error });
      return;
    }
    res.json({ ok: true, approvalId, decision });
  });

  // --- Streaming Chat SSE ---
  app.post('/api/chat/stream', (req, res) => {
    void handleChatStream(req, res);
  });

  // --- Vite Dev Middleware / Static Production Assets ---
  const server = http.createServer(app);
  attachLiveProxy(server);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const host=process.env.LULU_BIND_HOST?.trim() || '127.0.0.1';
  server.listen(PORT, host, () => {
    console.log(`Lulu Chat server listening on http://${host}:${PORT}`);
  });

  process.on('SIGTERM', () => {
    shutdownTrackedProcesses();
    mcpBridge.shutdownAll();
    server.close(() => process.exit(0));
  });
}

void startServer();
