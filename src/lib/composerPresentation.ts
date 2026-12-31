import type {ModelProfile,ShieldTier} from '../shared/types';
import type {LiveConnectionState} from './liveClient';
export const shieldPresentation:Record<ShieldTier,{label:string;className:string}>={
 ask:{label:'Ask for approval',className:'text-emerald-600 dark:text-emerald-400 border-emerald-500/35 bg-emerald-500/10'},
 approve_for_me:{label:'Approve for me',className:'text-amber-700 dark:text-amber-300 border-amber-500/35 bg-amber-500/10'},
 full_access:{label:'Full access',className:'text-red-700 dark:text-red-300 border-red-500/35 bg-red-500/10'}
};
export function composerPlaceholder(profileName:string|undefined):string{
 const name=(profileName??'').trim().replace(/\s+Chat$/i,'').trim();
 return 'Message '+(name||'Lulu');
}
export function hasComposerPayload(text:string,attachments:number,screen:boolean):boolean{return Boolean(text.trim()||attachments||screen);}
export function liveProfileUnavailableReason(active:ModelProfile|null,speechReady=false):string|null{
 if(!active)return 'Select a model profile first.';
 if(!active.model.trim())return 'Select a model in this profile.';
 if(active.providerType==='gemini_live')return null;
 if(!active.whisperSttEnabled)return 'Enable the selected profile’s speech-to-text (Whisper) in Settings. Your model will not change.';
 if(!active.edgeTtsVoice)return 'Select an Edge text-to-speech voice for this profile. Your model will not change.';
 if(!speechReady)return 'The selected profile’s speech-to-text or text-to-speech service is unavailable. Your model will not change.';
 return null;
}
export function liveProfileAvailable(active:ModelProfile|null,speechReady=false):boolean{
 return liveProfileUnavailableReason(active,speechReady)===null;
}
export type ComposerAction='stop'|'send'|'go-live'|'end-live'|'unavailable';
export function composerAction(input:{streaming:boolean;submitting:boolean;hasPayload:boolean;liveState:LiveConnectionState;canLive:boolean}):ComposerAction{
 if(input.streaming)return 'stop';
 if(input.submitting||input.hasPayload)return 'send';
 if(input.liveState==='connected'||input.liveState==='connecting')return 'end-live';
 return input.canLive?'go-live':'unavailable';
}
