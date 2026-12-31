export const COMMON_SCAN_PORTS=[21,22,23,25,53,80,110,135,139,143,443,445,465,587,631,993,995,1433,1883,3306,3389,5000,5432,5900,6379,8000,8080,8443,8883,9000,9090,8123];
export function prepareBuiltinArguments(name:string,args:Record<string,unknown>):Record<string,unknown>{
  if(name!=='net_check')return args;
  const host=typeof args.host==='string'?args.host.trim():args.host;
  if(args.mode==='scan'||(args.mode==='tcp'||args.mode===undefined)&&typeof host==='string'&&host&&(args.port===undefined||args.port===null||args.port===''))return {...args,host,mode:'scan',ports:args.ports===undefined?[...COMMON_SCAN_PORTS]:args.ports};
  return args;
}
export function builtinArgumentError(name:string,args:Record<string,unknown>):string|undefined{
  if (name === 'terminal_session') {
    const action=args.action;
    if (!['open','list','write','read','resize','interrupt','close'].includes(String(action))) return 'Choose a valid terminal action.';
    const allowed=['action',...(['read','write','resize','interrupt','close'].includes(String(action))?['sessionId']:[]),...(action==='write'?['input','submit']:[]),...(action==='resize'?['rows','cols']:[])];
    if (Object.keys(args).some(key=>!allowed.includes(key))) return 'Unexpected terminal action arguments.';
    if (['read','write','resize','interrupt','close'].includes(String(action)) && (typeof args.sessionId!=='string'||!/^term-[0-9a-f-]{36}$/.test(args.sessionId))) return 'A valid terminal session ID is required.';
    if(action==='resize'&&(!Number.isInteger(args.rows)||Number(args.rows)<5||Number(args.rows)>100||!Number.isInteger(args.cols)||Number(args.cols)<20||Number(args.cols)>240))return 'Terminal dimensions require 5–100 rows and 20–240 columns.';
    if(action==='write'&&args.submit!==undefined&&typeof args.submit!=='boolean')return 'submit must be a boolean.';
    if (action==='write' && (typeof args.input!=='string'||!args.input.length||Buffer.byteLength(args.input,'utf8')>8192||/[\u0000-\u0008\u000b-\u001f\u007f]/.test(args.input))) return 'Provide 1–8192 bytes of shell input; only newline and tab controls are allowed.';
  }
  if(name!=='net_check')return undefined;
  if(args.mode==='tcp'){
    if(typeof args.host!=='string'||!args.host.trim())return 'TCP host is missing.';
    if(typeof args.port!=='number'||!Number.isInteger(args.port)||args.port<1||args.port>65535)return 'TCP requires an integer port between 1 and 65535.';
  }else if(args.mode==='scan'){
    if(typeof args.host!=='string'||!args.host.trim())return 'Port scan requires one explicit host.';
    if(!Array.isArray(args.ports)||args.ports.length<1||args.ports.length>128||args.ports.some(p=>typeof p!=='number'||!Number.isInteger(p)||p<1||p>65535)||new Set(args.ports).size!==args.ports.length)return 'Use 1–128 distinct integer ports between 1 and 65535.';
  }else if(args.mode==='http'){
    if(typeof args.url!=='string'||!/^https?:\/\//i.test(args.url))return 'HTTP check requires an absolute HTTP(S) URL.';
  }else return 'Choose tcp, http or scan mode for net_check.';
  return undefined;
}

/** Server-owned summary from the built-in's observed result, never model-generated service guesses. */
export function describeVerifiedNetworkResult(name:string,output:unknown):string|undefined{
  if(name!=='net_check'||!output||typeof output!=='object'||Array.isArray(output))return undefined;
  const o=output as Record<string,unknown>;
  const ports=(v:unknown):number[]|undefined=>Array.isArray(v)&&v.length<=128&&v.every(p=>typeof p==='number'&&Number.isInteger(p)&&p>=1&&p<=65535)&&new Set(v).size===v.length?v as number[]:undefined;
  if(o.mode==='scan'){
    const scanned=ports(o.scannedPorts),open=ports(o.openPorts),closed=ports(o.closedPorts),inconclusive=ports(Array.isArray(o.inconclusivePorts)?o.inconclusivePorts.map(x=>x&&typeof x==='object'?(x as Record<string,unknown>).port:undefined):undefined);
    if(!scanned||!open||!closed||!inconclusive||new Set([...open,...closed,...inconclusive]).size!==scanned.length||[...open,...closed,...inconclusive].length!==scanned.length||![...open,...closed,...inconclusive].every(x=>scanned.includes(x)))return undefined;
    const fmt=(p:number[])=>p.length?p.join(', '):'none';
    return `Checked ${scanned.length} TCP ports. Open: ${fmt(open)}. Closed: ${fmt(closed)}. Inconclusive: ${fmt(inconclusive)}. TCP reachability does not identify the service.`;
  }
  if(o.mode==='tcp'&&o.reachable===true&&typeof o.port==='number'&&ports([o.port]))return `TCP port ${o.port} was reachable. This does not identify the service.`;
  if(o.mode==='http'&&o.reachable===true&&typeof o.status==='number'&&Number.isInteger(o.status)&&o.status>=100&&o.status<=599)return `The server returned HTTP ${o.status}.`;
  return undefined;
}
