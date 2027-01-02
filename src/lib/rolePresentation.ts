import type {AuthStatus,UserRole} from '../shared/types';
// Product branding is deployment metadata only. It MUST NOT grant any role or capability.
const buildEnv=(import.meta as ImportMeta&{env?:Record<string,unknown>}).env;
export function deploymentProductName(variant:unknown):'Lulu Chat'|'Lulu Chat Dev'{return variant==='dev'?'Lulu Chat Dev':'Lulu Chat';}
export const PRODUCT_NAME=deploymentProductName(buildEnv?.VITE_LULU_DEPLOYMENT_VARIANT);
export function hasAdminRole(status:Pick<AuthStatus,'authenticated'|'role'>|null|undefined):boolean{return status?.authenticated===true&&status.role==='admin';}
export function roleLabel(role:UserRole|undefined):string{return role==='admin'?'Administrator':role==='member'?'Member':'Account';}
type SettingsTab='profiles'|'providers'|'mcp'|'shield'|'appearance';
export function permittedSettingsTab(tab:unknown,role:UserRole|undefined):SettingsTab{
 if(tab==='profiles'||tab==='appearance')return tab;
 return role==='admin'&&(tab==='providers'||tab==='mcp'||tab==='shield')?tab:'profiles';
}
