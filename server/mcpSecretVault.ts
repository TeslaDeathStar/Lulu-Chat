import crypto from 'node:crypto';
import type {McpServerConfig} from '../src/shared/types.ts';

type SealedHeaders={version:1;iv:string;tag:string;ciphertext:string};
export type PersistedMcpConfig=Omit<McpServerConfig,'headers'>&{headers?:Record<string,string>;sealedHeaders?:SealedHeaders};

function key():Buffer{
  const value=process.env.LULU_MCP_HEADER_KEY??'';
  if(!/^[0-9a-fA-F]{64}$/.test(value))throw new Error('MCP credential storage requires a 32-byte LULU_MCP_HEADER_KEY.');
  return Buffer.from(value,'hex');
}
function aad(server:McpServerConfig|PersistedMcpConfig):Buffer{
  return Buffer.from(JSON.stringify(['lulu-mcp-header-v1',server.id,server.transport,server.url??'']));
}
export function sealMcpHeaders(server:McpServerConfig):PersistedMcpConfig{
  const {headers,...rest}=server;
  if(!headers||Object.keys(headers).length===0)return rest;
  const iv=crypto.randomBytes(12);
  const cipher=crypto.createCipheriv('aes-256-gcm',key(),iv);cipher.setAAD(aad(server));
  const ciphertext=Buffer.concat([cipher.update(JSON.stringify(headers),'utf8'),cipher.final()]);
  return {...rest,sealedHeaders:{version:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')}};
}
export function openMcpHeaders(server:PersistedMcpConfig):McpServerConfig{
  const {sealedHeaders,headers,...rest}=server;
  if(sealedHeaders){
    if(headers!==undefined||sealedHeaders.version!==1)throw Error('Invalid encrypted MCP credential record.');
    const decipher=crypto.createDecipheriv('aes-256-gcm',key(),Buffer.from(sealedHeaders.iv,'base64'));
    decipher.setAAD(aad(server));decipher.setAuthTag(Buffer.from(sealedHeaders.tag,'base64'));
    const value:unknown=JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealedHeaders.ciphertext,'base64')),decipher.final()]).toString('utf8'));
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.values(value).some(v=>typeof v!=='string'))throw Error('Invalid decrypted MCP credential record.');
    return {...rest,headers:value as Record<string,string>};
  }
  if(headers&&Object.keys(headers).length)key(); // legacy migration cannot run without a protected key
  return {...rest,headers};
}
export function validateMcpHeaders(headers:unknown):string|undefined{
  if(headers===undefined)return;
  if(!headers||typeof headers!=='object'||Array.isArray(headers)||Object.entries(headers).some(([k,v])=>!/^[!#$%&'*+.^_`|~0-9a-zA-Z-]+$/.test(k)||typeof v!=='string'||/[\r\n\0]/.test(v)))return 'Invalid MCP HTTP headers.';
  if(Object.keys(headers).length){try{key();}catch{return 'MCP credential encryption key is not configured.';}}
}
export function publicMcpConfig(server:McpServerConfig):McpServerConfig{
  const {headers:_,...safe}=server;return safe;
}

export function redactMcpError(server:McpServerConfig,message:string|undefined):string|undefined{if(!message)return message;for(const value of Object.values(server.headers??{})){if(value)message=message.split(value).join('[REDACTED]');}return message;}
