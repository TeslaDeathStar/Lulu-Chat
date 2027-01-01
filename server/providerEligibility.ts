import type {AuthenticatedSessionContext} from './auth.ts';
import type {ModelProfile} from '../src/shared/types.ts';

export const GEMINI_ELIGIBILITY_ERROR='Gemini is unavailable for this account. An eligible adult professional/business deployment must explicitly authorize the provider.';
type ProfileDestination=Pick<ModelProfile,'providerType'|'localServiceUrl'>;
// This is an operator eligibility boundary, not an age-verification service.
// A mixed/child-accessible deployment must leave the flag disabled.
export function isGeminiEligible(actor:AuthenticatedSessionContext|undefined):boolean{
 if(!actor?.userId||process.env.LULU_GEMINI_ADULT_PROFESSIONAL_ENABLED?.trim()!=='true')return false;
 if(actor.role==='admin')return true;
 if(actor.role!=='member')return false;
 return (process.env.LULU_GEMINI_ELIGIBLE_MEMBER_IDS??'').split(',').map(s=>s.trim()).filter(Boolean).includes(actor.userId);
}
export function requiresGeminiEligibility(profile:Partial<ProfileDestination>):boolean{
 if(profile.providerType==='gemini_api'||profile.providerType==='gemini_live')return true;
 // Recognize official Google Gemini API/Vertex endpoints even when configured
 // as OpenAI-compatible. An operator remains responsible for any custom proxy.
 try{
  const host=new URL(profile.localServiceUrl??'').hostname.toLowerCase();
  return host==='generativelanguage.googleapis.com'||host==='aiplatform.googleapis.com'||host.endsWith('-aiplatform.googleapis.com')||host==='ai.google.dev'||host==='aistudio.google.com';
 }catch{return false;}
}
export function profileEligible(profile:Partial<ProfileDestination>,actor:AuthenticatedSessionContext|undefined):boolean{
 return !!actor?.userId&&(!requiresGeminiEligibility(profile)||isGeminiEligible(actor));
}
export function eligibleProfiles(profiles:ModelProfile[],actor:AuthenticatedSessionContext|undefined):ModelProfile[]{
 return profiles.filter(profile=>profileEligible(profile,actor)&&(actor?.role!=='member'||profile.availableToMembers===true));
}
