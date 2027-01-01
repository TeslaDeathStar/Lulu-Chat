import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  BuiltinToolsConfig,
  Conversation,
  McpServerConfig,
  ModelProfile,
  ProviderType,
} from '../src/shared/types.ts';
import {validateEdgeVoice} from './edgeSpeech.ts';
import { isCloudMetadataTarget } from './egress.ts';
import { sanitizeEnvAllowlist } from './osWorker.ts';
import { sanitizeFilename } from './sanitize.ts';
import {bindSharedProfileAuthorization,validateProfileProviderConnection,profileEndpoint} from './providerConnectionRegistry.ts';
import {isApprovedProviderOrigin} from './providerDestinations.ts';
import {authManager} from './auth.ts';
import {openMcpHeaders,sealMcpHeaders,validateMcpHeaders,type PersistedMcpConfig} from './mcpSecretVault.ts';
import {OWNER_SCHEMA,migrateOwnership,verifyOwnership,reservedConversationId,stripOwner,type StoreOwner,type OwnedProfile,type OwnedConversation,type OwnedMemory,type MemoryRecord,type OwnershipState} from './storeOwnership.ts';

interface PersistedData extends OwnershipState {
  schemaVersion:2;
  mcpServers:McpServerConfig[];
  builtinConfig:BuiltinToolsConfig;
}

function defaultBuiltinConfig(): BuiltinToolsConfig {
  return {
    sandboxRoot: '',
    netAllowlist: [],
    sshAllowlist: [],
  };
}

function getStoreDataDir(): string {
  const override = (process.env.LULU_DATA_DIR ?? '').trim();
  return override ? path.resolve(override) : path.resolve(process.cwd(), '.lulu-data');
}

function getStorePath(): string {
  return path.join(getStoreDataDir(), 'store.json');
}

const VALID_PROVIDERS = new Set<ProviderType>([
  'gemini_live',
  'gemini_api',
  'ollama',
  'openai_compatible',
]);

export function validateServiceUrl(raw: string): { valid: boolean; normalized: string; error?: string } {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { valid: true, normalized: '' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, normalized: '', error: `Invalid URL format: "${trimmed}"` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      normalized: '',
      error: `Unsupported URL scheme "${parsed.protocol}". Only http: and https: are permitted.`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      normalized: '',
      error: 'Service URLs must not include embedded credentials.',
    };
  }
  if (isCloudMetadataTarget(parsed.hostname)) {
    return {
      valid: false,
      normalized: '',
      error: `Blocked metadata endpoint host "${parsed.hostname}".`,
    };
  }
  const normalized = trimmed.replace(/\/+$/, '');
  return { valid: true, normalized };
}

function buildDefaultProfiles(): ModelProfile[] {
  const now = new Date().toISOString();
  return [
    {
      id: 'profile-gemini-helium',
      name: 'Gemini Helium',
      systemPrompt:
        'You are Lulu, a concise, accurate, and capable AI assistant. Be direct and technically rigorous.',
      providerType: 'gemini_api',
      model: 'gemini-helium',
      voiceName: '',
      localServiceUrl: '',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'profile-gemini-live',
      name: 'Gemini Live',
      systemPrompt:
        'You are Lulu, a real-time voice and screen-aware assistant. Respond naturally and concisely.',
      providerType: 'gemini_live',
      model: 'gemini-4-live',
      voiceName: 'Zephyr',
      localServiceUrl: '',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'profile-local-ollama',
      name: 'Local Ollama',
      systemPrompt: 'You are Lulu, a helpful local AI assistant.',
      providerType: 'ollama',
      model: '',
      voiceName: '',
      localServiceUrl: 'http://127.0.0.1:11434',
      createdAt: now,
      updatedAt: now,
    },
  ];
}

function parseEnvMcpServers(): McpServerConfig[] {
  const raw = process.env.MCP_SERVERS_JSON;
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const now = new Date().toISOString();
    return parsed
      .filter((item): item is Record<string, unknown> => item && typeof item === 'object')
      .map((item) => {
        const transport = item.transport === 'http' ? 'http' : 'stdio';
        return {
          id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : crypto.randomUUID(),
          name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : 'MCP Server',
          transport,
          command: typeof item.command === 'string' ? item.command.trim() : undefined,
          args: Array.isArray(item.args) ? item.args.map(String) : undefined,
          envAllowlist:
            transport === 'stdio' && Array.isArray(item.envAllowlist)
              ? sanitizeEnvAllowlist(item.envAllowlist.map(String))
              : undefined,
          url: typeof item.url === 'string' ? item.url.trim() : undefined,
          headers:
            item.headers && typeof item.headers === 'object' && !Array.isArray(item.headers)
              ? Object.fromEntries(
                  Object.entries(item.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)])
                )
              : undefined,
          enabled: item.enabled !== false,
          createdAt: now,
          updatedAt: now,
        } satisfies McpServerConfig;
      });
  } catch {
    return [];
  }
}

export class LuluStore {
  private data: PersistedData;
  private digest: string|null = null;
  private readonly storePath:string;
  constructor(storePath=getStorePath()) {
    this.storePath=path.resolve(storePath);
    this.data=this.load();
  }
  private fingerprint(raw:Buffer|string):string{return crypto.createHash('sha256').update(raw).digest('hex');}
  private readExisting():Buffer|null{
    let stat:fs.Stats;
    try{stat=fs.lstatSync(this.storePath);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}
    if(!stat.isFile()||stat.isSymbolicLink()||(stat.mode&0o077)||stat.nlink!==1)throw Error('Store file is not a private regular file; preserve it and repair permissions.');
    const fd=fs.openSync(this.storePath,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try{return fs.readFileSync(fd);}finally{fs.closeSync(fd);}
  }
  private load():PersistedData{
    const raw=this.readExisting();
    if(!raw){
      const initial:PersistedData={schemaVersion:OWNER_SCHEMA,profiles:[],mcpServers:parseEnvMcpServers(),conversations:[],memories:[],quarantine:[],builtinConfig:defaultBuiltinConfig()};
      this.saveData(initial);return initial;
    }
    this.digest=this.fingerprint(raw);
    let parsed:Record<string,unknown>;
    try{const candidate=JSON.parse(raw.toString('utf8'));if(!candidate||typeof candidate!=='object'||Array.isArray(candidate))throw Error('Invalid store');parsed=candidate;}catch{throw Error('Lulu store is unreadable; original file preserved. Recovery required.');}
    if(parsed.schemaVersion!==undefined&&parsed.schemaVersion!==1&&parsed.schemaVersion!==OWNER_SCHEMA)throw Error('Unsupported Lulu store schema; original preserved.');
    if(!Array.isArray(parsed.mcpServers)||!parsed.builtinConfig||typeof parsed.builtinConfig!=='object'||Array.isArray(parsed.builtinConfig))throw Error('Invalid store configuration; original preserved.');
    const ownership=parsed.schemaVersion===OWNER_SCHEMA?verifyOwnership(parsed):migrateOwnership(parsed,authManager.listUsers());
    const rawMcp=parsed.mcpServers as PersistedMcpConfig[];
    const mcpServers=rawMcp.map(openMcpHeaders);
    const known=new Set(mcpServers.map(s=>s.id));for(const config of parseEnvMcpServers())if(!known.has(config.id)){mcpServers.push(config);known.add(config.id);}
    const builtinRaw=parsed.builtinConfig as Partial<BuiltinToolsConfig>;
    const builtinConfig:BuiltinToolsConfig={sandboxRoot:typeof builtinRaw.sandboxRoot==='string'?builtinRaw.sandboxRoot.trim():'',netAllowlist:Array.isArray(builtinRaw.netAllowlist)?builtinRaw.netAllowlist.map(s=>String(s).trim()).filter(Boolean):[],sshAllowlist:Array.isArray(builtinRaw.sshAllowlist)?builtinRaw.sshAllowlist.map(s=>String(s).trim()).filter(Boolean):[]};
    const next:PersistedData={schemaVersion:OWNER_SCHEMA,...ownership,mcpServers,builtinConfig};
    // Migration and new environment configuration commit atomically, never overwrite unreadable data.
    if(parsed.schemaVersion!==OWNER_SCHEMA||rawMcp.some(s=>s.headers&&Object.keys(s.headers).length)||JSON.stringify(next)!==JSON.stringify({...parsed,mcpServers:rawMcp.map(openMcpHeaders)}))this.saveData(next);
    return next;
  }
  private saveData(target:PersistedData):void{
    const directory=path.dirname(this.storePath);fs.mkdirSync(directory,{recursive:true,mode:0o700});
    const stats=fs.lstatSync(directory);if(!stats.isDirectory()||stats.isSymbolicLink()||(stats.mode&0o077))throw Error('Store directory must be private; repair permissions.');
    const lock=this.storePath+'.lock';let lockFd:number;
    try{lockFd=fs.openSync(lock,'wx',0o600);}catch{throw Error('Store writer lock is occupied; recover the writer before retrying.');}
    const temp=this.storePath+'.'+crypto.randomUUID()+'.tmp';let renamed=false;
    try{
      const current=this.readExisting(),digest=current?this.fingerprint(current):null;
      if(digest!==this.digest)throw Error('Store changed in another writer; reload before saving.');
      const payload=JSON.stringify({...target,mcpServers:target.mcpServers.map(sealMcpHeaders)},null,2);const fd=fs.openSync(temp,'wx',0o600);
      try{fs.writeFileSync(fd,payload,'utf8');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
      fs.renameSync(temp,this.storePath);renamed=true;
      const dirFd=fs.openSync(directory,'r');try{fs.fsyncSync(dirFd);}finally{fs.closeSync(dirFd);}
      this.digest=this.fingerprint(payload);
    }catch(error){
      // A failed fsync after rename may have committed the file; prevent further writes until restart/reload.
      if(renamed)this.digest=null;
      throw error;
    }finally{
      if(fs.existsSync(temp))fs.unlinkSync(temp);
      fs.closeSync(lockFd);fs.unlinkSync(lock);
    }
  }
  private commit(next:PersistedData):void{this.saveData(next);this.data=next;}
  private owner(o:StoreOwner):void{if(!o||!o.userId||!authManager.isSessionActive(o))throw Error('Authenticated active store owner required.');}
  private admin(o:StoreOwner):void{this.owner(o);if(o.role!=='admin')throw Error('Administrator required for model configuration.');}
  private ensureProfiles(o:StoreOwner):void{
    this.owner(o);if(this.data.profiles.some(p=>p.ownerId===o.userId))return;
    this.commit({...this.data,profiles:[...this.data.profiles,...buildDefaultProfiles().map(p=>({...p,ownerId:o.userId}))]});
  }
  getOwnershipMigrationSummary(o:StoreOwner):{quarantined:number;counts:Record<string,number>}{this.admin(o);const counts:Record<string,number>={};for(const row of this.data.quarantine)counts[row.reason]=(counts[row.reason]??0)+1;return {quarantined:this.data.quarantine.length,counts};}

  // Profiles
  listProfiles(owner:StoreOwner): ModelProfile[] {
    this.ensureProfiles(owner);return this.data.profiles.filter(p=>p.ownerId===owner.userId||owner.role==='member'&&this.sharedProfile(p)).map(stripOwner);
  }

  getProfile(id:string,owner:StoreOwner):ModelProfile|undefined {
    this.ensureProfiles(owner);const p=this.data.profiles.find(p=>p.id===id&&(p.ownerId===owner.userId||owner.role==='member'&&this.sharedProfile(p)));return p?stripOwner(p):undefined;
  }

  private sharedProfile(p:OwnedProfile):boolean{return !!p.availableToMembers&&!!p.providerConnectionId&&authManager.listUsers().some(u=>u.id===p.ownerId&&u.role==='admin'&&u.active);}
  isSharedProviderProfile(p:Pick<ModelProfile,'providerType'|'localServiceUrl'|'providerConnectionId'>&Partial<Pick<ModelProfile,'id'>>,owner:StoreOwner,adminId:string):boolean{if(owner.role!=='member'||!p.id||!p.providerConnectionId)return false;const actual=this.data.profiles.find(r=>r.id===p.id&&r.ownerId===adminId&&this.sharedProfile(r));return !!actual&&actual.providerConnectionId===p.providerConnectionId&&actual.providerType===p.providerType&&profileEndpoint(actual)===profileEndpoint(p);}
  createProfile(input: Partial<ModelProfile>,owner:StoreOwner): { profile?: ModelProfile; error?: string } {
    this.admin(owner);this.ensureProfiles(owner);
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) return { error: 'Profile name is required.' };
    if (!input.providerType || !VALID_PROVIDERS.has(input.providerType)) {
      return { error: `Invalid providerType: "${String(input.providerType)}"` };
    }
    const urlCheck = validateServiceUrl(input.localServiceUrl ?? '');
    if (!urlCheck.valid) return { error: urlCheck.error };
    try{validateProfileProviderConnection({providerType:input.providerType,localServiceUrl:urlCheck.normalized,providerConnectionId:input.providerConnectionId},owner);}catch(e){return {error:(e as Error).message};}
    if(!input.providerConnectionId&&urlCheck.normalized&&!isApprovedProviderOrigin(urlCheck.normalized))return {error:'Provider destination is not approved by the server operator.'};
    if(input.availableToMembers!==undefined&&typeof input.availableToMembers!=='boolean'||input.availableToMembers&&!input.providerConnectionId)return {error:'Only a named, managed connection can be shared.'};

    let edgeTtsVoice:string|undefined;
    try{edgeTtsVoice=validateEdgeVoice(input.edgeTtsVoice);}catch(e){return {error:(e as Error).message};}
    if(input.whisperSttEnabled!==undefined&&typeof input.whisperSttEnabled!=='boolean')return {error:'Invalid Whisper speech-to-text setting.'};
    const now = new Date().toISOString();
    const profile: OwnedProfile = {
      ownerId:owner.userId,
      ...(edgeTtsVoice!==undefined?{edgeTtsVoice}:{}),
      ...(input.whisperSttEnabled!==undefined?{whisperSttEnabled:input.whisperSttEnabled}:{}),
      id: `profile-${crypto.randomUUID()}`,
      name,
      systemPrompt: typeof input.systemPrompt === 'string' ? input.systemPrompt : '',
      providerType: input.providerType,
      model: typeof input.model === 'string' ? input.model.trim() : '',
      voiceName: typeof input.voiceName === 'string' ? input.voiceName.trim() : '',
      localServiceUrl: urlCheck.normalized,
      providerConnectionId:input.providerConnectionId??null,
      availableToMembers:input.availableToMembers??false,
      createdAt: now,
      updatedAt: now,
    };
    this.commit({...this.data,profiles:[...this.data.profiles,profile]});
    return {profile:stripOwner(profile)};
  }

  updateProfile(id:string,input:Partial<ModelProfile>,owner:StoreOwner): { profile?: ModelProfile; error?: string } {
    this.admin(owner);this.ensureProfiles(owner);
    const idx = this.data.profiles.findIndex(p=>p.id===id&&p.ownerId===owner.userId);
    if (idx === -1) return { error: 'Profile not found.' };
    const existing = this.data.profiles[idx];

    const name = input.name !== undefined ? String(input.name).trim() : existing.name;
    if (!name) return { error: 'Profile name cannot be empty.' };

    const providerType =
      input.providerType !== undefined ? input.providerType : existing.providerType;
    if (!VALID_PROVIDERS.has(providerType)) {
      return { error: `Invalid providerType: "${String(providerType)}"` };
    }

    const rawUrl =
      input.localServiceUrl !== undefined ? String(input.localServiceUrl) : existing.localServiceUrl;
    const urlCheck = validateServiceUrl(rawUrl);
    if (!urlCheck.valid) return { error: urlCheck.error };
    const providerConnectionId=input.providerConnectionId!==undefined?input.providerConnectionId:existing.providerConnectionId;
    const availableToMembers=input.availableToMembers!==undefined?input.availableToMembers:existing.availableToMembers;
    try{validateProfileProviderConnection({providerType,localServiceUrl:urlCheck.normalized,providerConnectionId},owner);}catch(e){return {error:(e as Error).message};}
    if(!providerConnectionId&&urlCheck.normalized&&!isApprovedProviderOrigin(urlCheck.normalized))return {error:'Provider destination is not approved by the server operator.'};
    if(availableToMembers!==undefined&&typeof availableToMembers!=='boolean'||availableToMembers&&!providerConnectionId)return {error:'Only a named, managed connection can be shared.'};

    let edgeTtsVoice:string|undefined;
    try{edgeTtsVoice=validateEdgeVoice(input.edgeTtsVoice);}catch(e){return {error:(e as Error).message};}
    if(input.whisperSttEnabled!==undefined&&typeof input.whisperSttEnabled!=='boolean')return {error:'Invalid Whisper speech-to-text setting.'};
    const updated: OwnedProfile = {
      ...existing,
      ...(edgeTtsVoice!==undefined?{edgeTtsVoice}:{}),
      ...(input.whisperSttEnabled!==undefined?{whisperSttEnabled:input.whisperSttEnabled}:{}),
      name,
      systemPrompt:
        input.systemPrompt !== undefined ? String(input.systemPrompt) : existing.systemPrompt,
      providerType,
      model: input.model !== undefined ? String(input.model).trim() : existing.model,
      voiceName: input.voiceName !== undefined ? String(input.voiceName).trim() : existing.voiceName,
      localServiceUrl: urlCheck.normalized,
      providerConnectionId:providerConnectionId??null,
      availableToMembers:availableToMembers??false,
      updatedAt: new Date().toISOString(),
    };
    this.commit({...this.data,profiles:this.data.profiles.map((p,i)=>i===idx?updated:p)});
    return {profile:stripOwner(updated)};
  }

  deleteProfile(id:string,owner:StoreOwner): { ok: boolean; error?: string } {
    this.admin(owner);this.ensureProfiles(owner);
    const idx=this.data.profiles.findIndex(p=>p.id===id&&p.ownerId===owner.userId);
    if (idx === -1) return { ok: false, error: 'Profile not found.' };
    if (this.data.profiles.filter(p=>p.ownerId===owner.userId).length<=1) {
      return { ok: false, error: 'At least one model profile must remain configured.' };
    }
    this.commit({...this.data,profiles:this.data.profiles.filter((_p,i)=>i!==idx)});
    return { ok: true };
  }

  // MCP Servers
  listMcpServers(): McpServerConfig[] {
    return this.data.mcpServers;
  }

  getMcpServer(id: string): McpServerConfig | undefined {
    return this.data.mcpServers.find((s) => s.id === id);
  }

  createMcpServer(input: Partial<McpServerConfig>): { server?: McpServerConfig; error?: string } {
    const headerError=validateMcpHeaders(input.headers);if(headerError)return {error:headerError};
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) return { error: 'MCP server name is required.' };
    const transport = input.transport === 'http' ? 'http' : 'stdio';

    let normalizedUrl: string | undefined;
    if (transport === 'http') {
      const check = validateServiceUrl(input.url ?? '');
      if (!check.valid || !check.normalized) {
        return { error: check.error || 'A valid http(s) URL is required for HTTP MCP servers.' };
      }
      normalizedUrl = check.normalized;
    } else {
      const cmd = typeof input.command === 'string' ? input.command.trim() : '';
      if (!cmd) return { error: 'Command executable is required for stdio MCP servers.' };
    }

    const now = new Date().toISOString();
    const server: McpServerConfig = {
      id: `mcp-${crypto.randomUUID().slice(0, 8)}`,
      name,
      transport,
      command: transport === 'stdio' ? String(input.command ?? '').trim() : undefined,
      args:
        transport === 'stdio' && Array.isArray(input.args)
          ? input.args.map((a) => String(a))
          : transport === 'stdio'
            ? []
            : undefined,
      envAllowlist:
        transport === 'stdio'
          ? sanitizeEnvAllowlist(Array.isArray(input.envAllowlist) ? input.envAllowlist.map(String) : [])
          : undefined,
      allowNetwork: transport === 'stdio' ? Boolean(input.allowNetwork) : undefined,
      url: normalizedUrl,
      headers:
        transport === 'http' && input.headers && typeof input.headers === 'object'
          ? Object.fromEntries(
              Object.entries(input.headers).map(([k, v]) => [String(k), String(v)])
            )
          : undefined,
      enabled: input.enabled !== false,
      createdAt: now,
      updatedAt: now,
    };
    this.commit({...this.data,mcpServers:[...this.data.mcpServers,server]});
    return { server };
  }

  updateMcpServer(
    id: string,
    input: Partial<McpServerConfig>
  ): { server?: McpServerConfig; error?: string } {
    const idx = this.data.mcpServers.findIndex((s) => s.id === id);
    if (idx === -1) return { error: 'MCP server not found.' };
    const existing = this.data.mcpServers[idx];
    const headerError=validateMcpHeaders(input.headers);if(headerError)return {error:headerError};
    if(existing.headers&&Object.keys(existing.headers).length&&input.headers===undefined&&input.url!==undefined&&input.url!==existing.url)return {error:"Changing an authenticated MCP URL requires explicitly replacing or removing its headers."};
    const transport = input.transport ?? existing.transport;
    const name = input.name !== undefined ? String(input.name).trim() : existing.name;
    if (!name) return { error: 'MCP server name cannot be empty.' };

    let normalizedUrl = existing.url;
    if (transport === 'http') {
      const check = validateServiceUrl(input.url !== undefined ? String(input.url) : existing.url ?? '');
      if (!check.valid || !check.normalized) {
        return { error: check.error || 'A valid http(s) URL is required for HTTP MCP servers.' };
      }
      normalizedUrl = check.normalized;
    }

    const command =
      transport === 'stdio'
        ? (input.command !== undefined ? String(input.command).trim() : existing.command ?? '')
        : undefined;
    if (transport === 'stdio' && !command) {
      return { error: 'Command executable is required for stdio MCP servers.' };
    }

    const updated: McpServerConfig = {
      ...existing,
      name,
      transport,
      command,
      args:
        transport === 'stdio'
          ? input.args !== undefined
            ? input.args.map(String)
            : existing.args ?? []
          : undefined,
      envAllowlist:
        transport === 'stdio'
          ? input.envAllowlist !== undefined
            ? sanitizeEnvAllowlist(input.envAllowlist.map(String))
            : sanitizeEnvAllowlist(existing.envAllowlist ?? [])
          : undefined,
      allowNetwork:
        transport === 'stdio'
          ? input.allowNetwork !== undefined
            ? Boolean(input.allowNetwork)
            : Boolean(existing.allowNetwork)
          : undefined,
      url: transport === 'http' ? normalizedUrl : undefined,
      headers:
        transport === 'http'
          ? input.headers !== undefined
            ? Object.fromEntries(
                Object.entries(input.headers).map(([k, v]) => [String(k), String(v)])
              )
            : existing.headers
          : undefined,
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled,
      updatedAt: new Date().toISOString(),
    };
    this.commit({...this.data,mcpServers:this.data.mcpServers.map((s,i)=>i===idx?updated:s)});
    return { server: updated };
  }

  deleteMcpServer(id: string): { ok: boolean; error?: string } {
    const idx = this.data.mcpServers.findIndex((s) => s.id === id);
    if (idx === -1) return { ok: false, error: 'MCP server not found.' };
    this.commit({...this.data,mcpServers:this.data.mcpServers.filter((_s,i)=>i!==idx)});
    return { ok: true };
  }

  // Per-account durable history. Username is display-only, never an authorization key.
  listConversations(owner:StoreOwner):Conversation[]{this.owner(owner);return this.data.conversations.filter(c=>c.ownerId===owner.userId).sort((a,b)=>Date.parse(b.updatedAt)-Date.parse(a.updatedAt)).map(stripOwner);}
  getConversation(id:string,owner:StoreOwner):Conversation|undefined{this.owner(owner);const c=this.data.conversations.find(x=>x.id===id&&x.ownerId===owner.userId);return c?stripOwner(c):undefined;}
  upsertConversation(conv:Conversation,owner:StoreOwner,expectedRevision?:string|null):{conversation?:Conversation;error?:string;status?:number}{
    this.owner(owner);
    if(!conv||typeof conv!=='object'||typeof conv.profileId!=='string')return {error:'Conversation and profile are required.',status:400};
    const now=new Date().toISOString();const id=conv.id||'conv-'+crypto.randomUUID();
    if(typeof id!=='string'||id.length>180||/[\x00-\x20\x7f]/.test(id))return {error:'Invalid conversation ID.',status:400};
    const idx=this.data.conversations.findIndex(c=>c.id===id),existing=idx>=0?this.data.conversations[idx]:undefined;
    // Existing foreign and quarantined IDs are indistinguishable to the caller and never overwritten.
    if((existing&&existing.ownerId!==owner.userId)||reservedConversationId(this.data,id))return {error:'Conversation unavailable.',status:404};
    if(expectedRevision!==undefined&&(existing?.updatedAt??null)!==expectedRevision)return {error:'Conversation changed in another session. Your unsaved changes were retained in this tab; resolve the conflict before retrying.',status:409};
    const profile=this.getProfile(conv.profileId,owner);if(!profile&&existing?.profileId!==conv.profileId)return {error:'Profile not found.',status:404};
    if(!Array.isArray(conv.messages))return {error:'Messages must be an array.',status:400};
    const messages=conv.messages.map(m=>({...structuredClone(m),attachments:Array.isArray(m.attachments)?m.attachments.map(a=>({...structuredClone(a),name:sanitizeFilename(a.name)})):undefined}));
    const record:OwnedConversation={id,ownerId:owner.userId,ownerUsername:owner.username,title:String(conv.title||'New Chat').slice(0,120),profileId:conv.profileId,messages,createdAt:existing?.createdAt??now,updatedAt:existing&&Date.parse(existing.updatedAt)>=Date.parse(now)?new Date(Date.parse(existing.updatedAt)+1).toISOString():now};
    const conversations=existing?this.data.conversations.map((c,i)=>i===idx?record:c):[record,...this.data.conversations];
    this.commit({...this.data,conversations});return {conversation:stripOwner(record)};
  }
  deleteConversation(id:string,owner:StoreOwner,expectedRevision?:string|null):{ok:boolean;status?:number;error?:string}{this.owner(owner);const existing=this.data.conversations.find(c=>c.id===id&&c.ownerId===owner.userId);if(!existing)return {ok:false,status:404,error:'Conversation not found.'};if(expectedRevision!==undefined&&existing.updatedAt!==expectedRevision)return {ok:false,status:409,error:'Conversation changed in another session; reload before deleting.'};this.commit({...this.data,conversations:this.data.conversations.filter(c=>c.id!==id||c.ownerId!==owner.userId)});return {ok:true};}
  clearAllConversations(owner:StoreOwner):void{this.owner(owner);this.commit({...this.data,conversations:this.data.conversations.filter(c=>c.ownerId!==owner.userId)});}

  // Per-account memories; no automatic cross-account retrieval or resurrection.
  listMemories(owner:StoreOwner,profileId?:string):MemoryRecord[]{this.owner(owner);if(profileId!==undefined&&!this.getProfile(profileId,owner))return [];return this.data.memories.filter(m=>m.ownerId===owner.userId&&(profileId===undefined||m.profileId===undefined||m.profileId===profileId)).map(stripOwner);}
  createMemory(input:{text:unknown;profileId?:unknown},owner:StoreOwner):{memory?:MemoryRecord;error?:string;status?:number}{
    this.owner(owner);const text=typeof input?.text==='string'?input.text.trim():'';
    if(!text||text.length>8192)return {error:'Memory text must be 1–8192 characters.',status:400};
    const profileId=input.profileId;if(profileId!==undefined&&(typeof profileId!=='string'||!this.getProfile(profileId,owner)))return {error:'Profile not found.',status:404};
    const now=new Date().toISOString();const memory:OwnedMemory={id:'mem-'+crypto.randomUUID(),ownerId:owner.userId,text,...(typeof profileId==='string'?{profileId}:{}),createdAt:now,updatedAt:now};
    this.commit({...this.data,memories:[...this.data.memories,memory]});return {memory:stripOwner(memory)};
  }
  updateMemory(id:string,input:{text:unknown},owner:StoreOwner):{memory?:MemoryRecord;error?:string;status?:number}{
    this.owner(owner);const idx=this.data.memories.findIndex(m=>m.id===id&&m.ownerId===owner.userId);if(idx<0)return {error:'Memory not found.',status:404};
    const text=typeof input?.text==='string'?input.text.trim():'';if(!text||text.length>8192)return {error:'Memory text must be 1–8192 characters.',status:400};
    const memory:OwnedMemory={...this.data.memories[idx],text,updatedAt:new Date().toISOString()};this.commit({...this.data,memories:this.data.memories.map((m,i)=>i===idx?memory:m)});return {memory:stripOwner(memory)};
  }
  deleteMemory(id:string,owner:StoreOwner):{ok:boolean;status?:number;error?:string}{this.owner(owner);if(!this.data.memories.some(m=>m.id===id&&m.ownerId===owner.userId))return {ok:false,status:404,error:'Memory not found.'};this.commit({...this.data,memories:this.data.memories.filter(m=>m.id!==id||m.ownerId!==owner.userId)});return {ok:true};}

  // Built-in Tools Policy Config (non-secret allowlists & sandbox root only)
  getBuiltinConfig(): BuiltinToolsConfig {
    return {
      sandboxRoot: this.data.builtinConfig?.sandboxRoot ?? '',
      netAllowlist: [...(this.data.builtinConfig?.netAllowlist ?? [])],
      sshAllowlist: [...(this.data.builtinConfig?.sshAllowlist ?? [])],
    };
  }

  updateBuiltinConfig(input: Partial<BuiltinToolsConfig>): {
    config?: BuiltinToolsConfig;
    error?: string;
  } {
    const current = this.getBuiltinConfig();
    let sandboxRoot = current.sandboxRoot;
    if (input.sandboxRoot !== undefined) {
      const raw = String(input.sandboxRoot).trim();
      if (raw.includes('\0')) {
        return { error: 'sandboxRoot contains invalid null characters.' };
      }
      sandboxRoot = raw;
    }

    let netAllowlist = current.netAllowlist;
    if (input.netAllowlist !== undefined) {
      if (!Array.isArray(input.netAllowlist)) {
        return { error: 'netAllowlist must be an array of hostnames, IPs, or IPv4 CIDRs.' };
      }
      netAllowlist = Array.from(
        new Set(
          input.netAllowlist
            .map((v) => String(v).trim())
            .filter((v) => v.length > 0 && !/[\s\r\n\0]/.test(v))
        )
      ).slice(0, 100);
    }

    let sshAllowlist = current.sshAllowlist;
    if (input.sshAllowlist !== undefined) {
      if (!Array.isArray(input.sshAllowlist)) {
        return { error: 'sshAllowlist must be an array of host aliases or user@host targets.' };
      }
      const cleaned: string[] = [];
      for (const rawItem of input.sshAllowlist) {
        const v = String(rawItem).trim();
        if (!v) continue;
        if (v.startsWith('-') || !/^[a-zA-Z0-9._@-]+$/.test(v)) {
          return {
            error: `Invalid SSH target "${v}". Targets may only contain letters, digits, ".", "_", "-", and "@", and cannot start with "-".`,
          };
        }
        cleaned.push(v);
      }
      sshAllowlist = Array.from(new Set(cleaned)).slice(0, 100);
    }

    this.commit({...this.data,builtinConfig:{sandboxRoot,netAllowlist,sshAllowlist}});
    return { config: this.getBuiltinConfig() };
  }
}

export const store = new LuluStore();

bindSharedProfileAuthorization((p,a,id)=>store.isSharedProviderProfile(p,a,id));
