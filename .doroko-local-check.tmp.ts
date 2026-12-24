import { launch } from "./.doroko-cdp.tmp.ts";
import { probe } from "./daemon/native.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
const dir = mkdtempSync(join(tmpdir(),"doroko-local-check-"));
process.env.LOCALAPPDATA = process.env.DOROKO_DATA = dir;
const {SEC_HEADERS}=await import("./server/http.ts");
const cert = Bun.spawnSync(["openssl","req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=localhost","-keyout","key.pem","-out","cert.pem"],{cwd:dir,windowsHide:true});
assert.equal(cert.exitCode,0);
import { X509Certificate, createHash } from "node:crypto";
process.env.TEST_PIN=createHash("sha256").update(new X509Certificate(await Bun.file(join(dir,"cert.pem")).text()).publicKey.export({type:"spki",format:"der"})).digest("base64");
const b=await Bun.build({entrypoints:["./testlocal.tsx"],target:"browser",plugins:[{name:"fixture",setup(build){
 build.onResolve({filter:/testlocal.tsx$/},()=>({path:join(process.cwd(),"testlocal.tsx")}));
 build.onLoad({filter:/testlocal.tsx$/},()=>({loader:"tsx",contents:`/** @jsxImportSource preact */
 import {render} from "preact";
 import {LocalBar,LocalBadge,Preview} from "./web/local.tsx";
 render(<><LocalBar dev="test" ws="x" path="" line={0}/><LocalBadge dev="test"/><Preview dev="test" url="http://localhost:3000"/></>,document.getElementById("app"));`}));
 build.onLoad({filter:/web[\\/]api.ts$/},()=>({loader:"js",contents:'export const rpc=()=>fetch("/probe").then(r=>r.json()), toast=()=>{};'}));
 build.onLoad({filter:/web[\\/]lang.ts$/},()=>({loader:"js",contents:'export const saveWorkspaceFile=()=>{};'}));
}}]}); if(!b.success) throw new Error(b.logs.join("\n"));
let a,callback=false;
const app=Bun.serve({hostname:"127.0.0.1",port:0,tls:{key:Bun.file(join(dir,"key.pem")),cert:Bun.file(join(dir,"cert.pem"))},fetch(req){
 const path=new URL(req.url).pathname;
 if(path==="/app")return new Response('<div id="app"></div><script src="/fixture.js"></script>',{headers:{...SEC_HEADERS,"Content-Type":"text/html"}});
 if(path==="/fixture.js")return new Response(b.outputs[0],{headers:{...SEC_HEADERS,"Content-Type":"text/javascript"}});
 if(path==="/probe"){a=probe(app.url.origin.replace("127.0.0.1","localhost"));return Response.json(a);}
 if(path==="/favicon.ico")return new Response(null,{status:204}); if(path==="/")callback=true;
 if(!/^\/[a-zA-Z0-9._-]*$/.test(path))return new Response("",{status:404});
 return new Response(Bun.file("dist/web/"+(path==="/"?"index.html":path.slice(1))),{headers:SEC_HEADERS});
}});
let viewer;
try {
 viewer=await launch({width:1050,height:700,browser:"chrome"});
 const c=viewer.cdp;
 
 const {targetId}=await c.send("Target.createTarget",{url:"about:blank"});
 const {sessionId:s}=await c.send("Target.attachToTarget",{targetId,flatten:true});
 const send=(m,p={})=>c.send(m,p,s);
 await send("Network.enable");await send("Page.enable");await send("Runtime.enable");
 c.on((m,p)=>{if(m==="Network.loadingFailed")console.log(p.errorText);if(m==="Runtime.exceptionThrown")console.log(p.exceptionDetails.text);});
 const ev=async(expression)=>{const r=await send("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.text);return r.result.value;};
 const until=async(expr)=>{for(let i=0;i<22;i++){if(await ev(expr))return;await Bun.sleep(100);}throw new Error("failed "+expr+" "+await ev("document.body.innerText")+" callback="+callback+" "+JSON.stringify((await c.send("Target.getTargets")).targetInfos.map(t=>[t.type,t.title.slice(0,24)])));};
 await send("Page.navigate",{url:app.url.origin.replace("127.0.0.1","localhost")+"/app"});
 await until("document.querySelectorAll('.local-badge').length===2 && document.body.innerText.includes('Open locally')");
 console.log("Automatic local detection passed");
 c.on((m,p)=>{if(m==="Fetch.requestPaused") void send("Fetch.failRequest",{requestId:p.requestId,errorReason:"BlockedByClient"})});
 await send("Fetch.enable",{patterns:[{urlPattern:"http://127.0.0.1:*",resourceType:"Fetch"}]});
 await send("Page.reload");
 await until("!!document.querySelector('a[target=_blank]') && document.body.innerText.includes('Verify this machine')");
 await ev(`new BroadcastChannel("doroko-local-${a.id}").postMessage("f".repeat(64))`);
 await Bun.sleep(100);
 assert(!await ev("document.querySelector('.local-badge')"));
 const point=await ev("(()=>{const r=document.querySelector('a[target=_blank]').getBoundingClientRect();return {x:r.x+3,y:r.y+3}})()");
 for(const type of ["mousePressed","mouseReleased"])await send("Input.dispatchMouseEvent",{type,button:"left",clickCount:1,...point});
 await Bun.sleep(1500);
 for(const target of (await c.send("Target.getTargets")).targetInfos.filter(t=>t.type==="page"&&t.targetId!==targetId&&t.url!=="about:blank")){
  const ss=await c.send("Target.attachToTarget",{targetId:target.targetId,flatten:true});
  c.on((m,p)=>{if(m==="Log.entryAdded")console.log(p.entry.text.slice(0,150));if(m==="Runtime.exceptionThrown")console.log(p.exceptionDetails.exception?.description?.slice(0,200));}); await c.send("Log.enable",{},ss.sessionId);await c.send("Runtime.enable",{},ss.sessionId);console.log((await c.send("Runtime.evaluate",{expression:"[location.hash.length,document.body.innerText.slice(0,150),document.scripts.length,document.readyState,document.title]",returnByValue:true},ss.sessionId)).result.value);
 }
 console.log("state", await ev("document.visibilityState"));
 await until("document.querySelectorAll('.local-badge').length===2 && document.body.innerText.includes('Open locally') && document.body.innerText.includes('Native terminal')");
 assert(callback);
 console.log("Blocked request, manual verification and shared UI passed");
}finally{viewer?.stop();app.stop(true);rmSync(dir,{recursive:true,force:true});}
process.exit(0);





