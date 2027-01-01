import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';
import {composerAction,composerPlaceholder,hasComposerPayload,liveProfileAvailable,shieldPresentation} from '../src/lib/composerPresentation.ts';
import type {ModelProfile} from '../src/shared/types.ts';
import fs from 'node:fs';
const prof={id:'fixture-pro',name:'Example Chat',providerType:'gemini_api',model:'fixture-text',voiceName:'',localServiceUrl:'',systemPrompt:'',createdAt:'',updatedAt:''} as ModelProfile;
const live={...prof,id:'fixture-live',name:'Example Live',providerType:'gemini_live',model:'fixture-live'} as ModelProfile;
assert.equal(composerPlaceholder(prof.name),'Message Example');
assert.equal(composerPlaceholder('Chat'),'Message Chat');
assert.equal(composerPlaceholder(undefined),'Message Lulu');
assert.equal(liveProfileAvailable(prof),false);
assert.equal(liveProfileAvailable(live),true);
const local={...prof,providerType:'ollama' as const,model:'fixture-llama',edgeTtsVoice:'en-US-AvaNeural',whisperSttEnabled:true};
assert.equal(liveProfileAvailable(local,false),false);assert.equal(liveProfileAvailable(local,true),true);
assert.equal(liveProfileAvailable({...live,model:''}),false);
const base={streaming:false,submitting:false,hasPayload:false,liveState:'idle' as const,canLive:true};
assert.equal(composerAction(base),'go-live');
assert.equal(composerAction({...base,canLive:false}),'unavailable');
for(const input of ['yep','no problem','a long draft that wraps','hello\nworld']){
 assert.ok(hasComposerPayload(input,0,false));assert.equal(composerAction({...base,hasPayload:true}),'send');
}
assert.equal(hasComposerPayload(' ',0,false),false);
assert.equal(hasComposerPayload('',1,false),true);
assert.equal(hasComposerPayload('',0,true),true);
assert.equal(composerAction({...base,hasPayload:true,liveState:'connected'}),'send');
assert.equal(composerAction({...base,liveState:'connected'}),'end-live');
assert.equal(composerAction({...base,liveState:'connecting'}),'end-live');
assert.equal(composerAction({...base,streaming:true,liveState:'connected'}),'stop');
assert.equal(composerAction({...base,submitting:true}),'send');
assert.match(shieldPresentation.ask.className,/emerald/);assert.match(shieldPresentation.approve_for_me.className,/amber/);assert.match(shieldPresentation.full_access.className,/red/);
const vite=await createServer({server:{middlewareMode:true},appType:'custom'});
try{
 const {Composer}=await vite.ssrLoadModule('/src/components/Composer.tsx');
 const {AppSwitcher}=await vite.ssrLoadModule('/src/components/AppSwitcher.tsx');
 const {ChatView}=await vite.ssrLoadModule('/src/components/ChatView.tsx');
 const noop=()=>{};
 const props={canManageTools:true,profiles:[prof,live],activeProfile:prof,onSelectProfile:noop,onOpenSettings:noop,webSearch:false,onToggleWebSearch:noop,shieldTier:'approve_for_me',onChangeShieldTier:noop,isStreaming:false,onSend:async()=>true,onStop:noop,screenStream:null,screenError:null,onStartScreenShare:async()=>{},onStopScreenShare:noop,onDismissScreenError:noop,liveState:'idle',micMuted:false,onToggleLive:noop,onToggleMicMute:noop};
 const render=(patch:Record<string,unknown>={})=>renderToStaticMarkup(React.createElement(Composer,{...props,...patch}));
 const empty=render({activeProfile:live});assert.match(empty,/max-w-\[620px\]/);
 assert.ok(empty.indexOf('Attach files')<empty.indexOf('Toggle web search')&&empty.indexOf('Toggle web search')<empty.indexOf('Share screen')&&empty.indexOf('Share screen')<empty.indexOf('Shield security policy')&&empty.indexOf('Shield security policy')<empty.indexOf('placeholder="Message Example Live"')&&empty.indexOf('placeholder="Message Example Live"')<empty.indexOf('Select model profile')&&empty.indexOf('Select model profile')<empty.indexOf('aria-label="Go Live"'));
 assert.doesNotMatch(empty,/>Approve for me</);assert.doesNotMatch(render({canManageTools:false,activeProfile:live}),/Shield security policy/);assert.doesNotMatch(empty,/fixture-text/);assert.doesNotMatch(empty,/aria-label="Send message"/);
 assert.match(render({activeProfile:local,localVoiceReady:true}),/aria-label="Go Live"/);
 assert.match(render({activeProfile:local,localVoiceReady:true,localVoicePhase:'recording',liveState:'connected',micMuted:false}),/Finish recording and send/);
 assert.match(render({profiles:[prof]}),/disabled=""[^>]*aria-label="Live unavailable for this profile"/);
 assert.match(render({liveState:'connected'}),/aria-label="End Live"/);
 assert.match(render({liveState:'connected'}),/aria-label="Mute microphone"/);
 assert.match(render({liveState:'connecting'}),/aria-label="Cancel Live connection"/);
 assert.match(render({isStreaming:true}),/aria-label="Stop streaming"/);
 const gate=renderToStaticMarkup(React.createElement(ChatView,{canManageTools:true,sidebarCollapsed:true,onOpenSidebar:noop,messages:[],activeProfile:prof,shieldTier:'approve_for_me',connectedToolCount:9,builtinToolCount:5,pendingApprovalCount:2,liveState:'idle',liveMeta:null,liveError:null,onApproveTool:async()=>{},onOpenMcpSettings:noop,composer:React.createElement(Composer,props)}));
 assert.doesNotMatch(gate,/One user\. One place\.|MCP tools active|Shield: Approve for me<\/span>/);
 assert.match(gate,/14 tools.*2 pending/);
 assert.match(gate,/src="\/lulu-original\.png" alt="Lulu standing portrait"/);
 const branding=(patch:Record<string,unknown>={})=>renderToStaticMarkup(React.createElement(ChatView,{canManageTools:false,onOpenSidebar:noop,messages:[],activeProfile:prof,shieldTier:'ask',connectedToolCount:null,builtinToolCount:null,pendingApprovalCount:null,liveState:'idle',liveMeta:null,liveError:null,onApproveTool:async()=>{},onOpenMcpSettings:noop,composer:null,...patch}));
 for(const active of [{liveState:'connecting'},{liveState:'connected'},{localVoiceActive:true}]){
   const markup=branding(active);assert.match(markup,/src="\/lulu-face\.png" alt="Lulu face portrait"/);assert.doesNotMatch(markup,/Lulu standing portrait/);
 }
 assert.match(branding({liveState:'failed'}),/Lulu standing portrait/);
 const full=fs.readFileSync('public/lulu-original.png'),face=fs.readFileSync('public/lulu-face.png');
 const {default:sharp}=await import('sharp');
 const originalPixels=await sharp(full).extract({left:431,top:0,width:360,height:360}).raw().toBuffer();
 assert.deepEqual(await sharp(face).raw().toBuffer(),originalPixels,'face view uses exact pixels, no generated alteration');
 const fullMeta=await sharp(full).metadata();assert.equal(fullMeta.width,1205);assert.equal(fullMeta.height,1305);
 assert.equal((await sharp(face).metadata()).width,360);
 const manifest=JSON.parse(fs.readFileSync('public/manifest.webmanifest','utf8'));
 assert.equal(manifest.icons[0].src,'/lulu-face.png');assert.equal(manifest.icons[0].sizes,'360x360');

 const unknown=renderToStaticMarkup(React.createElement(ChatView,{canManageTools:true,sidebarCollapsed:true,onOpenSidebar:noop,messages:[],activeProfile:prof,shieldTier:'ask',connectedToolCount:null,builtinToolCount:null,pendingApprovalCount:null,liveState:'idle',liveMeta:null,liveError:null,onApproveTool:async()=>{},onOpenMcpSettings:noop,composer:null}));
 assert.match(unknown,/Tools unavailable.*Approvals unknown/);
 const switcher=renderToStaticMarkup(React.createElement(AppSwitcher,{activeId:'lulu',brand:React.createElement('span'),label:'Lulu Chat'}));assert.match(switcher,/aria-label="Switch app"/);
 const css=fs.readFileSync('src/index.css','utf8'),source=fs.readFileSync('src/components/Composer.tsx','utf8');
 const appSource=fs.readFileSync('src/App.tsx','utf8');
 const toggle=appSource.slice(appSource.indexOf('const toggleLiveSession'),appSource.indexOf('const handleToggleMicMute'));
 assert.doesNotMatch(toggle,/setActiveProfileId|profiles\.find/);
 assert.match(toggle,/liveProfileUnavailableReason\(prof,localVoiceReady\)/);
 const send=appSource.slice(appSource.indexOf('const handleSend = async'),appSource.indexOf('const handleApproveTool'));
 assert.ok(send.indexOf('await persistConv(initial,scope)')>=0&&send.indexOf('await persistConv(initial,scope)')<send.indexOf('await streamChat('));
 assert.ok(send.lastIndexOf('await persistConv(latest,scope)')>0&&send.lastIndexOf('await persistConv(latest,scope)')<send.indexOf('voiceSession.speakReply(reply.content)'));
 assert.match(send,/localVoiceTarget\.current\?\.session!==voiceSession/);
 assert.match(css,/\.lulu-composer-input \{ overflow-wrap: anywhere; white-space: pre-wrap;/);
 assert.match(css,/@container \(max-width: 519px\)/);assert.match(css,/@container \(max-width: 309px\)/);
 assert.match(source,/Math\.max\(32,Math\.min\(el\.scrollHeight,180\)\)/);
 assert.match(source,/const container=el\.parentElement/);assert.match(source,/setText\(current=>current===draft\?'':current\)/);
 console.log('PASS actual React SSR empty/active/failed/streaming controls; icon-only three policies; compact profile name; live availability; helper typed/attachments states; header counts/unknown; responsive autosize contracts. No physical browser keyboard measurement.');
}finally{await vite.close();}

