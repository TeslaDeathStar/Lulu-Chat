import type { LiveServerMessage } from '@google/genai';
import tls from 'node:tls';
import net from 'node:net';
import WebSocket from 'ws';
import { createPinnedLookup, safeFetch, validateEgressUrl, type DnsLookupFn } from './egress.ts';
import { sanitizeUpstreamErrorText } from './sanitize.ts';
import {getProviderRequest,redactManagedProviderSecrets,type ProviderActor} from './providerConnectionRegistry.ts';

const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';
const GEMINI_LIVE_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

type GeminiProvider='gemini_api'|'gemini_live';
type NativeProfile=Parameters<typeof getProviderRequest>[0];
function nativeRequest(profile:NativeProfile,target:string,actor?:ProviderActor) {
  const request=getProviderRequest(profile,target,actor);
  if(!request.headers['x-goog-api-key']||request.headers['x-goog-api-key']==='MY_GEMINI_API_KEY'){
    throw Object.assign(new Error('Gemini API credential is not configured for this connection.'),{status:401,code:'MISSING_GEMINI_API_KEY'});
  }
  return request;
}
export function redactManagedProviderData<T>(value:T):T {
  // Provider-controlled diagnostic and metadata strings never return managed secrets.
  if(typeof value==='string')return redactManagedProviderSecrets(value) as T;
  if(Array.isArray(value))return value.map(v=>redactManagedProviderData(v)) as T;
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[redactManagedProviderSecrets(k),redactManagedProviderData(v)])) as T;
  return value;
}
// Buffered text frames are coalesced by channel before redaction so a provider
// cannot split a credential across successive deltas of the same channel.
export function redactProviderFrameSequence<T>(frames:readonly T[],channel:(f:T)=>string|undefined,text:(f:T)=>string|undefined,replace:(f:T,v:string)=>T):T[]{
  const grouped=new Map<string,string>();
  for(const frame of frames){const c=channel(frame),t=text(frame);if(c!==undefined&&t!==undefined)grouped.set(c,(grouped.get(c)??'')+t);}
  const emitted=new Set<string>(),out:T[]=[];
  for(const frame of frames){const c=channel(frame),t=text(frame);if(c===undefined||t===undefined){out.push(frame);continue;}if(!emitted.has(c)){emitted.add(c);out.push(replace(frame,redactManagedProviderSecrets(grouped.get(c)??'')));}}
  return out;
}

async function geminiRequest(profile:NativeProfile,actor:ProviderActor|undefined,path:string,init:RequestInit={}):Promise<Response>{
  const url=new URL(path,GEMINI_ORIGIN);
  if(url.origin!==GEMINI_ORIGIN)throw new Error('Gemini API origin mismatch.');
  const request=nativeRequest(profile,url.toString(),actor);
  const headers=new Headers(init.headers);
  for(const [k,v] of Object.entries(request.headers))headers.set(k,v);
  const {response}=await safeFetch(url.toString(),{...init,headers,signal:init.signal??AbortSignal.timeout(60_000)},{
    ...request.policy,allowedProtocols:['https:'],allowLoopback:false,allowPrivate:false,followRedirects:false,
  });
  if(!response.ok){
    if(request.managed){await response.body?.cancel().catch(()=>{});throw Object.assign(new Error('Provider request failed (HTTP '+response.status+').'),{status:response.status});}
    const clean=sanitizeUpstreamErrorText(await response.text(),response.status,response.statusText);
    throw Object.assign(new Error(clean.message),{status:response.status,rawExcerpt:clean.rawExcerpt});
  }
  return response;
}

async function* readEvents(response: Response): AsyncGenerator<Record<string, unknown>> {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    throw new Error('Gemini Interactions did not return an SSE stream.');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let data: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split(/\r?\n/);
      pending = done ? '' : lines.pop() ?? '';
      for (const line of lines) {
        if (line.startsWith('data:')) {
          data.push(line.slice(5).trimStart());
        } else if (!line && data.length) {
          const payload = data.join('\n');
          data = [];
          if (payload === '[DONE]') return;
          yield JSON.parse(payload) as Record<string, unknown>;
        }
      }
      if (pending.length + data.reduce((n, row) => n + row.length, 0) > 8 * 1024 * 1024) {
        throw new Error('Gemini SSE event exceeded size limit.');
      }
      if (done) {
        if (data.length) {
          const payload = data.join('\n');
          if (payload !== '[DONE]') yield JSON.parse(payload) as Record<string, unknown>;
        }
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export type GeminiModel = { name?: string; displayName?: string; description?: string; supportedGenerationMethods?: string[] };
export function includeGeminiModel(providerType:string,model:GeminiModel):boolean {
  return providerType!=='gemini_live'||(Array.isArray(model.supportedGenerationMethods)&&model.supportedGenerationMethods.includes('bidiGenerateContent'));
}
type Voice = { id?: string; display_name?: string; gender?: string; language_code?: string; description?: string };

function pinnedClient(profile:NativeProfile,actor?:ProviderActor){return {
  interactions: {
    async create(payload: Record<string, unknown>, signal?: AbortSignal) {
      return readEvents(await geminiRequest(profile,actor,'/v1beta/interactions?alt=sse', {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(payload), signal,
      }));
    },
  },
  models: {
    async list(options: { config: { pageSize: number } }) {
      return (async function* () {
        let pageToken = '';
        do {
          const q = new URLSearchParams({ pageSize: String(options.config.pageSize) });
          if (pageToken) q.set('pageToken', pageToken);
          const result = await (await geminiRequest(profile,actor,'/v1beta/models?' + q)).json() as {
            models?: GeminiModel[]; nextPageToken?: string;
          };
          yield* result.models ?? [];
          const next = result.nextPageToken ?? '';
          if (next && next === pageToken) throw new Error('Gemini model pagination repeated a token.');
          pageToken = next;
        } while (pageToken);
      })();
    },
  },
  voices: {
    async list(_opts: Record<string, unknown>): Promise<{ voices?: Voice[] }> {
      return await (await geminiRequest(profile,actor,'/v1beta/voices?type=prebuilt&page_size=100')).json() as { voices?: Voice[] };
    },
  },
};}

export interface LiveSession {
  sendRealtimeInput(input: Record<string, unknown>): void;
  sendToolResponse(response: Record<string, unknown>): void;
  close(): void;
}

interface LiveConnectOptions {
  model: string;
  config: {
    responseModalities: string[];
    speechConfig?: unknown;
    systemInstruction?: string;
    inputAudioTranscription?: unknown;
    outputAudioTranscription?: unknown;
    tools?: unknown;
  };
  callbacks: {
    onopen: () => void;
    onmessage: (message: LiveServerMessage) => void;
    onerror: (error: unknown) => void;
    onclose: (event: { code: number; reason: string }) => void;
  };
  signal?: AbortSignal;
}

export async function pinnedWebSocket(url: string, allowLocal: boolean, headers?: Record<string,string>, lookupFn?: DnsLookupFn): Promise<WebSocket> {
  const target = await validateEgressUrl(url, {
    allowedProtocols: ['ws:', 'wss:'], allowLoopback: allowLocal, allowPrivate: allowLocal, lookupFn,
  });
  // ws 8 forwards Node request options, but its @types omit lookup and type
  // checkServerIdentity incorrectly. Use the actual Node transport contract.
  const options = {
    headers, handshakeTimeout: 6000, followRedirects: false,
    agent: false, lookup: createPinnedLookup(target.resolvedIp), autoSelectFamily: false,
    rejectUnauthorized: true,
    ...(target.url.protocol === 'wss:' ? {
      servername: net.isIP(target.hostname) ? undefined : target.hostname,
      checkServerIdentity: (_name: string, cert: tls.PeerCertificate) => tls.checkServerIdentity(target.hostname, cert),
    } : {}),
    maxPayload: 16 * 1024 * 1024,
  };
  return new WebSocket(target.url.toString(), options as unknown as WebSocket.ClientOptions);
}

async function connectLive(opts:LiveConnectOptions,profile:NativeProfile,actor?:ProviderActor):Promise<LiveSession>{
  const request=nativeRequest(profile,GEMINI_LIVE_URL,actor);
  const headers=request.headers;
  if (!headers['x-goog-api-key']) throw new Error('Gemini Live API origin is not bound.');
  // The documented Gemini Developer API Live handshake uses ?key=. It is
  // attached only after checking the exact fixed provider origin, never to
  // a profile URL, and redirect following is disabled.
  const url = new URL(GEMINI_LIVE_URL);
  url.searchParams.set('key', headers['x-goog-api-key']);
  const ws = await pinnedWebSocket(url.toString(), false, undefined, request.policy.lookupFn);
  if (opts.signal?.aborted) {
    ws.terminate();
    throw opts.signal.reason ?? new Error('Gemini Live session aborted.');
  }
  return await new Promise<LiveSession>((resolve, reject) => {
    let ready = false;
    const timer = setTimeout(() => {
      if (!ready) {
        reject(new Error('Gemini Live setup timed out.'));
        ws.terminate();
      }
    }, 15_000);
    const send = (frame: Record<string, unknown>) => {
      if (ws.readyState !== WebSocket.OPEN) throw new Error('Gemini Live session is not open.');
      ws.send(JSON.stringify(frame));
    };
    const session: LiveSession = {
      sendRealtimeInput: input => send({ realtimeInput: input }),
      sendToolResponse: response => send({ toolResponse: response }),
      close: () => ws.close(),
    };
    const abort = () => ws.terminate();
    opts.signal?.addEventListener('abort', abort, { once: true });
    ws.on('open', () => {
      try {
        const { responseModalities, speechConfig, systemInstruction, ...other } = opts.config;
        send({ setup: {
          model: opts.model.startsWith('models/') ? opts.model : 'models/' + opts.model,
          generationConfig: { responseModalities, speechConfig },
          ...(systemInstruction ? { systemInstruction: { parts: [{ text: systemInstruction }] } } : {}),
          ...other,
        }});
      } catch (err) {
        reject(err);
        ws.terminate();
      }
    });
    ws.on('message', raw => {
      try {
        const message = JSON.parse(raw.toString()) as LiveServerMessage;
        if (!ready && message.setupComplete) {
          ready = true;
          clearTimeout(timer);
          resolve(session);
          opts.callbacks.onopen();
        }
        if (ready) opts.callbacks.onmessage(message);
      } catch (err) {
        if (!ready) reject(err);
        else opts.callbacks.onerror(err);
        ws.terminate();
      }
    });
    ws.on('error', err => {
      clearTimeout(timer);
      const failure=request.managed?new Error('Gemini Live provider connection failed.'):err;
      if (!ready) reject(failure);
      else opts.callbacks.onerror(failure);
    });
    ws.on('close', (code, reason) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      if (!ready) reject(new Error('Gemini Live closed during setup (' + code + ').'));
      else opts.callbacks.onclose({ code, reason: request.managed?'Provider closed the session.':sanitizeUpstreamErrorText(reason.toString()).message });
    });
  });
}

function enforceNativeProfile(profile:NativeProfile, type:GeminiProvider):NativeProfile {
  if(profile.providerType!==type)throw new Error('Selected profile is not the requested Gemini provider.');
  if(profile.localServiceUrl?.trim()&&profile.providerConnectionId&&profile.localServiceUrl.trim().replace(/\/+$/,'')!==GEMINI_ORIGIN)throw new Error('Selected provider is not the native Gemini endpoint.');
  return profile;
}
export function getAiClient(actor?:ProviderActor,selected?:NativeProfile){
  const profile=enforceNativeProfile(selected??{providerType:'gemini_api',localServiceUrl:''},'gemini_api');
  nativeRequest(profile,GEMINI_ORIGIN+'/v1beta/models',actor);
  return pinnedClient(profile,actor);
}
export function getLiveAiClient(actor?:ProviderActor,selected?:NativeProfile){
  const profile=enforceNativeProfile(selected??{providerType:'gemini_live',localServiceUrl:''},'gemini_live');
  nativeRequest(profile,GEMINI_ORIGIN+'/v1beta/models',actor);
  return {...pinnedClient(profile,actor),live:{connect:(opts:LiveConnectOptions)=>connectLive(opts,profile,actor)}};
}

export function extractUpstreamError(err: unknown): {
  status?: number;
  code?: string;
  message: string;
  rawExcerpt?: string;
} {
  if (!err) return { message: 'Unknown upstream error' };
  if (typeof err === 'string') {
    const clean = sanitizeUpstreamErrorText(redactManagedProviderSecrets(err));
    return { message: clean.message, rawExcerpt: clean.rawExcerpt };
  }
  const e = err as Record<string, unknown>;
  const status =
    typeof e.status === 'number'
      ? e.status
      : typeof e.statusCode === 'number'
        ? e.statusCode
        : typeof (e.cause as Record<string, unknown> | undefined)?.status === 'number'
          ? ((e.cause as Record<string, unknown>).status as number)
          : undefined;
  const code =
    typeof e.code === 'string'
      ? e.code
      : typeof (e.cause as Record<string, unknown> | undefined)?.code === 'string'
        ? ((e.cause as Record<string, unknown>).code as string)
        : undefined;
  const rawMessage =
    typeof e.message === 'string' && e.message.trim()
      ? e.message.trim()
      : JSON.stringify(err);
  const preExistingExcerpt = typeof e.rawExcerpt === 'string' ? e.rawExcerpt : undefined;
  const clean = sanitizeUpstreamErrorText(redactManagedProviderSecrets(rawMessage), preExistingExcerpt ? undefined : status);
  return {
    status,
    code: code?redactManagedProviderSecrets(code):undefined,
    message: clean.message,
    rawExcerpt: preExistingExcerpt ? redactManagedProviderSecrets(preExistingExcerpt) : clean.rawExcerpt,
  };
}
