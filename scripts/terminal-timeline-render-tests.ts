import assert from 'node:assert/strict';
import React from 'react';import {renderToStaticMarkup} from 'react-dom/server';import {createServer} from 'vite';
const vite=await createServer({server:{middlewareMode:true},appType:'custom'});
try{
 const {ToolTimeline}=await vite.ssrLoadModule('/src/components/ToolTimeline.tsx');
 const sessionId='term-00000000-0000-4000-8000-000000000000';
 const item=(args:Record<string,unknown>)=>({callId:'call-'+String(args.action),tool_name:'terminal_session',server:'Built-in Tools',status:'awaiting_approval',args,riskLevel:'mutating',securityTier:3,shieldTier:'full_access',approvalId:'approval-'+String(args.action),startedAt:new Date().toISOString()});
 const render=(args:Record<string,unknown>)=>renderToStaticMarkup(React.createElement(ToolTimeline,{items:[item(args)],onApprove:async()=>{}}));
 const write=render({action:'write',sessionId,input:'printf proof',submit:false});assert.match(write,/terminal_session/);assert.match(write,/input \(no Enter\): printf proof/);assert.match(write,/printf proof/);assert.match(write,/submit/);assert.match(write,/Execution paused by Shield tier/);
 const resize=render({action:'resize',sessionId,rows:41,cols:99});assert.match(resize,/resize · 41 × 99/);assert.match(resize,/rows/);assert.match(resize,/cols/);
 const interrupt=render({action:'interrupt',sessionId});assert.match(interrupt,/interrupt/);assert.match(interrupt,/Execution paused by Shield tier/);assert.match(interrupt,/Arguments/);
 console.log('PASS actual React ToolTimeline rendered exact PTY write, no-Enter, resize dimensions, interrupt and expanded approval arguments.');
}finally{await vite.close();}
