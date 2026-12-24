// bun scripts/visual-check.ts with puppeteer-core and CHROME_PATH. Render the
// real chat card and sandbox without enrolling a test device.
import assert from "node:assert/strict";
import { VISUAL_FRAME_HTML, WIDGET_FRAME_CSP } from "../server/widgetframe.ts";
import { visual } from "../daemon/bridge/capabilities/visual.ts";
import { code } from "../daemon/bridge/capabilities/code.ts";
import { parseInput } from "../daemon/bridge/input.ts";
import { join } from "node:path";
const puppeteer = (await import("puppeteer-core")).default;
const root = join(import.meta.dir, "..");
const app = await Bun.build({
  entrypoints: ["./visual-check-entry.ts"], target: "browser",
  plugins: [{ name: "test-card", setup(build) {
    build.onResolve({filter: /visual-check-entry\.ts$/}, () => ({path: join(root,"visual-check-entry.ts")}));
    build.onLoad({filter: /visual-check-entry\.ts$/}, () => ({loader: "js", contents: `
      import { h,render } from "preact";
      import { WidgetCard } from "./web/chat/widget.tsx";
      window.show = b => render(h(WidgetCard,{b,devId:"test",threadId:"test"}),document.querySelector("main"));
    `}));
  }}],
});
if (!app.success) throw new Error(app.logs.join("\n"));
const css = await Bun.build({entrypoints:["./web/styles.css"], target:"browser"});
if (!css.success) throw new Error(css.logs.join("\n"));
const server = Bun.serve({ hostname:"127.0.0.1", port:0, fetch(req) {
  const url = new URL(req.url);
  if (url.pathname === "/widget-frame" && url.searchParams.get("visual") === "1") {
    return new Response(VISUAL_FRAME_HTML, {headers: {"Content-Type":"text/html; charset=utf-8","Content-Security-Policy":WIDGET_FRAME_CSP}});
  }
  if (url.pathname === "/") return new Response('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"><main style="padding:12px"></main><script type="module" src="/app.js"></script>', {headers: {"Content-Type":"text/html"}});
  const file = url.pathname === "/app.css" ? css.outputs[0] : url.pathname === "/app.js" ? app.outputs[0] : null;
  return file ? new Response(file) : new Response(null,{status:404});
}});
const cards: any[] = [];
const session = { used:new Map(), hooks:{ widget:(b:any) => cards.push(b) } };
const show = visual.actions[0]!;
const slider = {key:"gamma", label:"Exponent γ", min:1,max:3,value:2,step:.1};
for (const input of [
  visual.example!.input,
  { title:"Brightness transfer · y = xᵞ", timeline:false, controls:[slider], data:{gain:1},
    draw:'plot(x=>x,[0,1],[0,1],1,"Input"); plot(x=>data.gain*x**v.gamma,[0,1],[0,1],2,"Output")' },
  { title:"Power curve on a synthetic ramp", timeline:false, height:180, controls:[slider,{key:"split",label:"Split",min:0,max:1,value:.5,step:.01}],
    steps:[{title:"Before and after",caption:"Move the split or tap a pixel. The exponent darkens midtones."}],
    draw:'pixels(x=>x**v.gamma,{before:x=>x,cols:64,rows:32,split:v.split})' },
  { title:"One pass of bubble sort", steps:[
    {title:"Compare",cells:[3,1,2],active:[0,1]}, {title:"Swap",cells:[1,3,2],active:[0,1]}, {title:"Largest reaches the end",cells:[1,2,3],active:[2]}] },
  { title:"Cost", unit:"ms", steps:[{title:"Start",bars:{A:-2,B:3}},{title:"End",bars:{A:4,B:1}}] },
  { title:"Pipeline", steps:[{title:"Read"},{title:"Write"}] },
]) await show.run(session as any,parseInput(show.input,input));

const guides = {
  patch: {
    title:"Clamp the final texel", summary:"A coordinate of 1 used to read past the right edge.",
    diff:"diff --git a/src/sample.ts b/src/sample.ts\n@@ -7,2 +7,2 @@ sample\n-  const x = Math.floor(u * w);\n+  const x = Math.min(w - 1, Math.floor(u * w));\n   return row[x];\n@@ -16 +16 @@\n-sample(0);\n+sample(1);\n",
    notes:[{title:"Keep x inside the row",why:"At u = 1 and width 8, x now lands on 7 instead of 8."},{title:"Test the boundary",why:"Exercise the last texel."}],
  },
  struct: {
    title:"ImageView", ref:"src/image.rs:24", summary:"A borrowed view into a padded image.",
    fields:[{name:"pixels",type:"&'a [u8]",why:"Borrows the buffer."},{name:"stride",type:"usize",why:"Bytes between consecutive row starts, including padding.",example:"2048 bytes",usedBy:"pixel_at(x, y)"},{name:"width",type:"u32",why:"Visible pixels per row."}],
  },
  function: {
    title:"How does scale() handle overflow?",ref:"src/levels.ts",startLine:10042,summary:"Trace a bright pixel with a gain of 2.",
    source:"function scale(x, gain) {\n  const y = x * gain;\n  return Math.min(1, y);\n}\n// </script><script>throw Error('source executed')</script>",
    steps:[{line:1,end:2,title:"Apply gain",why:"Multiply the input by the gain.",state:"0.8 × 2 = 1.6"},{line:3,title:"Limit the output",why:"The pixel saturates because the product exceeds 1.",state:"min(1, 1.6) → 1"}],
  },
  flow: code.example!.input,
};
for (const action of code.actions) await action.run(session as any,parseInput(action.input,guides[action.name]));

const browser = await puppeteer.launch({executablePath:process.env.CHROME_PATH,headless:true});
const errors: string[] = [];
try {
  for (const width of [340,900]) {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    page.on("pageerror",e=>errors.push(String(e)));
    await page.setViewport({width,height:800,hasTouch:width<400,isMobile:width<400});
    await page.emulateMediaFeatures([{name:"prefers-color-scheme",value:width<400?"dark":"light"}]);
    await page.goto(server.url.href);
    for (const [j,card] of cards.entries()) {
      await page.evaluate(b=>window.show(b),card);
      const frame = await (await page.waitForSelector("iframe")).contentFrame();
      await frame.waitForSelector("#doroko-visual .stage, .guide-detail strong");
      await frame.waitForFunction(()=>innerHeight >= document.body.offsetHeight);
      assert.ok(await frame.evaluate((w)=>Math.abs(innerWidth - (w-26)) < 10,width));
      assert.equal(await frame.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true);
      assert.equal(await frame.evaluate(()=>window.origin),"null");
      const read = (sel:string) => frame.$eval(sel,el=>el.textContent);
      const change = (name:string,x:number) => frame.$eval('input[aria-label="'+name+'"]',(el,value)=>{
        el.value=String(value); el.dispatchEvent(new Event("input"));
      },x);
      if (j===0) {
        await change("Timeline",.75);
        assert.equal(await read(".chapter strong"),"Trough");
        await change("Amplitude",2);
        assert.equal(await frame.$eval("svg>circle",el=>+el.getAttribute("cy")),250);
        await frame.click(".primary");
        await frame.waitForFunction(()=>document.querySelector(".transport input").valueAsNumber>.75);
        await frame.click(".primary");
      } else if (j===1) {
        assert.match(await read(".readout"),/Output 0\.25$/);
        await change("Exponent γ",3);
        assert.match(await read(".readout"),/Output 0\.125$/);
        await page.evaluate(b=>window.show({...b,data:'{"gain":2}'}),card);
        await frame.waitForFunction(()=>document.querySelector(".readout").textContent.endsWith("Output 0.25"));
        await frame.focus(".stage");
        await page.keyboard.press("ArrowRight");
        assert.match(await read(".readout"),/x 0\.51/);
        assert.equal(await frame.$(".transport"),null);
      } else if (j===2) {
        const value = () => frame.$eval("canvas",el=>el.getContext("2d").getImageData(47,0,1,1).data[0]);
        assert.equal(await value(),140);
        await change("Split",1);
        assert.equal(await value(),189);
        await change("Split",.5);
        const box = await (await frame.$(".stage")).boundingBox();
        const x=box.x+box.width*.26, y=box.y+box.height*.26;
        if(width<400) await page.touchscreen.tap(x,y); else await page.mouse.move(x,y);
        assert.match(await read(".readout"),/\[16, 8\]/);
      } else if(j===3) {
        await frame.click('[aria-label="Next step"]');
        assert.equal(await read(".chapter strong"),"Swap");
        await change("Timeline",1);
        assert.equal(await read(".cells [aria-current]"),"32");
      } else if(j===4) {
        await change("Timeline",1);
        assert.equal(await read(".bar output"),"4 ms");
      } else if (j===5) {
        await frame.click(".flow button:last-child");
        assert.equal(await read(".chapter strong"),"Write");
      } else if (j===6) {
        assert.equal(await read(".del code"),"  const x = Math.floor(u * w);");
        await frame.click(".patch-modes button:nth-child(2)");
        assert.equal(await frame.$(".add"),null);
        await frame.click(".patch-modes button:last-child");
        assert.equal(await frame.$(".del"),null);
        await frame.click('[aria-label="Next step"]');
        assert.equal(await read(".add code"),"sample(1);");
        await frame.click('[aria-label="Previous step"]');
        await frame.click(".patch-modes button:first-child");
      } else if (j===7) {
        const selector=".field-list button:nth-child(2)";
        if (width<400) await frame.tap(selector); else await frame.click(selector);
        assert.equal(await read(".guide-detail strong"),"stride");
        assert.equal(await read(".guide-value code"),"2048 bytes");
      } else if (j===8) {
        assert.equal(await frame.$$eval(".line[aria-current]", els=>els.length),2);
        await frame.focus('[aria-label="Next step"]');
        await page.keyboard.press("Enter");
        assert.equal(await read(".line[aria-current] small"),"10044");
        assert.equal(await frame.$eval(".line small", el=>el.offsetHeight <= parseFloat(getComputedStyle(el).lineHeight)+1),true);
        assert.match(await read(".line:last-child code"),/<\/script><script>/);
        assert.equal(await read(".guide-value code"),"min(1, 1.6) → 1");
        await frame.click(".line:nth-child(2)");
        assert.equal(await read(".guide-detail strong"),"Apply gain");
        await frame.click(".line:nth-child(3)");
      } else if (j===9) {
        await frame.click(".guide-choices button:last-child");
        assert.equal(await read(".guide-detail strong"),"Decode");
        await frame.click(".jump");
        assert.equal(await read(".guide-detail strong"),"Render");
        await frame.click('[aria-label="Back"]');
        assert.equal(await read(".guide-detail strong"),"Decode");
        await frame.click(".guide-nav button:last-child");
        assert.equal(await read(".guide-detail strong"),"Cache hit?");
      }
      await frame.waitForFunction(()=>innerHeight >= document.body.offsetHeight);
      assert.equal(await page.$(".widget-status"),null);
      if(process.env.SHOTS) await (await page.$("main")).screenshot({path:join(process.env.SHOTS,width+"-"+j+".png")});
      console.log("PASS",width,card.title);
    }
    await page.close();
  }
  assert.deepEqual(errors,[]);
} catch(err) {
  console.error(errors); throw err;
} finally { await browser.close(); server.stop(true); }
