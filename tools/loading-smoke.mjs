// Production-bundle recovery checks against a loopback server. Run npm run build first.
// node tools/loading-smoke.mjs [home|mobile|webgl|startup|style|gpu-retry|cap4096|optional|trickle|stall|range-stall|map-retry|cancel|all]
// Requires the Windows Chrome/Edge installation used by tools/shot.mjs.
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const dist = path.resolve(repo, process.env.ROTOR_QA_DIST || 'dist');
if (!existsSync(path.join(dist, 'index.html'))) throw Error('Run npm run build first');
const modes = ['home', 'mobile', 'webgl', 'startup', 'style', 'gpu-retry', 'cap4096', 'optional', 'trickle', 'stall', 'range-stall', 'map-retry', 'cancel'];
const selected = process.argv[2] || 'all';
if (selected !== 'all' && !modes.includes(selected)) throw Error('Unknown scenario: ' + selected);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
// These functions are serialized into the isolated test page; keep them standalone.
function seedSettings(quality) {
  if (!localStorage.getItem('rotorTrails.save')) {
    const settings = { quality, autoQuality: false, flightFrameRate: 'auto', rayTracing: false, renderScale: 1 };
    localStorage.setItem('rotorTrails.save', JSON.stringify({ version: 5, settings }));
  }
  performance.setResourceTimingBufferSize(2500);
}
function failFirstGpuQueue() {
  let app;
  Object.defineProperty(window, '__app', {
    configurable: true,
    get: () => app,
    set(instance) {
      app = instance;
      const idle = app.view.gpuIdle.bind(app.view);
      app.view.gpuIdle = () => {
        app.view.gpuIdle = idle;
        window.__queueFault = true;
        return Promise.reject(Error('QA: injected GPU queue rejection'));
      };
    },
  });
}
const flight = `window.__app?.state==='playing'`;
async function sampleFlight() {
  const app = window.__app;
  const frame = app.view.frames, sim = app.session.t, start = performance.now();
  await new Promise(resolve => setTimeout(resolve, 1500));
  const elapsed = performance.now() - start, frameDelta = app.view.frames - frame;
  const requests = performance.getEntriesByType('resource');
  return window.__flightQA = {
    state: app.state, gpu: app.view.gpuInfo(), quality: app.settings.quality,
    canvas: [app.canvas.width, app.canvas.height],
    width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth,
    ms: Math.round(start), observedFps: Math.round(frameDelta * 1000 / elapsed),
    frameDelta, simDelta: app.session.t - sim,
    resourceBytes: requests.reduce((n, request) => n + request.encodedBodySize, 0), resourceCount: requests.length,
  };
}
const measure = `(${sampleFlight.toString()})()`;
const until = (expr, timeout = 90000) => ({ until:expr, timeout });
// Use a real GL context and shader compiler, but advertise and enforce a lower
// texture size at its boundary. This exercises the fallback, not old hardware.
function emulateTextureLimit() {
  const gl = WebGL2RenderingContext.prototype;
  const get = gl.getParameter;
  window.__textureQA = { uploads: 0, oversize: 0, max: 0 };
  gl.getParameter = function(parameter) {
    const value = get.call(this, parameter);
    return parameter === this.MAX_TEXTURE_SIZE ? Math.min(value, 4096) : value;
  };
  for (const name of ['texStorage2D', 'texImage2D']) {
    const upload = gl[name];
    gl[name] = function(...args) {
      const source = args.at(-1);
      const size = name === 'texStorage2D' || args.length >= 9
        ? Math.max(args[3], args[4]) : Math.max(source?.width ?? 0, source?.height ?? 0);
      window.__textureQA.uploads++;
      if (Number.isFinite(size)) window.__textureQA.max = Math.max(size, window.__textureQA.max);
      if (size > 4096) { window.__textureQA.oversize++; throw Error('Texture exceeds emulated 4096 limit: ' + size); }
      return upload.apply(this, args);
    };
  }
}
async function run(mode) {
  const faultTerrain = ['trickle','stall','range-stall','map-retry','cancel'].includes(mode);
  const real = faultTerrain || mode==='cap4096';
  let faultHits=0, firstStall=0, retriedAfter=0, slowDuration=0, navigations=0;
  const files=new Map();
  const srv=createServer((req,res)=>{
    let route;
    try { route=decodeURIComponent(new URL(req.url,'http://localhost/').pathname); } catch { res.writeHead(400).end(); return; }
    const file=path.resolve(dist,'.'+(route==='/'?'/index.html':route));
    if (!file.startsWith(dist+path.sep) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end();return; }
    files.set(route,(files.get(route)??0)+1);
    if(route==='/')navigations++;
    const watched = (mode==='startup' && /^\/assets\/index-[^/]+\.js$/.test(route)) || (mode==='style' && /^\/assets\/boot-[^/]+\.css$/.test(route)) || (faultTerrain && route.endsWith('/core.dem')) || (mode==='optional' && route.endsWith('/cockpit_ao.jpg'));
    if(watched) {
      faultHits++;
      if (mode === 'range-stall') {
        const size = statSync(file).size, offset = 262144, etag = '"qa-v1"';
        const headers = { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes', ETag: etag };
        if (faultHits === 1) {
          firstStall = Date.now();
          res.writeHead(200, { ...headers, 'Content-Length': size });
          const prefix = createReadStream(file, { start: 0, end: offset - 1 });
          res.once('close', () => prefix.destroy());
          prefix.pipe(res, { end: false });
        } else {
          if (req.headers.range !== `bytes=${offset}-` || req.headers['if-range'] !== etag) { res.writeHead(412).end(); return; }
          retriedAfter = Date.now() - firstStall;
          res.writeHead(206, { ...headers, 'Content-Length': size - offset, 'Content-Range': `bytes ${offset}-${size - 1}/${size}` });
          const rest = createReadStream(file, { start: offset });
          res.once('close', () => rest.destroy());
          rest.pipe(res);
        }
        return;
      }
      if(mode==='trickle') {
        const start=Date.now(), size=statSync(file).size;
        res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':size,'Cache-Control':'no-store'});
        const source=createReadStream(file,{highWaterMark:Math.ceil(size/25)});
        res.once('close',()=>source.destroy());
        void (async()=>{
          try {
            for await(const chunk of source) {
              if(res.destroyed)return;
              res.write(chunk);
              if(source.bytesRead<size)await new Promise(r=>setTimeout(r,1000));
            }
            slowDuration=Date.now()-start;res.end();
          }catch(e){res.destroy(e);}
        })();
        return;
      }
      if(faultHits===1 || (mode==='style' && navigations===1)) {
        if(mode==='startup' || mode==='style' || mode==='map-retry') { res.writeHead(mode==='map-retry'?404:503,{'Cache-Control':'no-store'}).end('Deliberate test failure');return; }
        firstStall=Date.now();
        // Stay connected after a valid first chunk. Aborting/retrying this request
        // must not require a TCP error or a page reload.
        res.writeHead(200,{'Content-Type':types[path.extname(file)] || 'application/octet-stream','Content-Length':statSync(file).size,'Cache-Control':'no-store'});
        createReadStream(file,{start:0,end:63}).pipe(res,{end:false});
        return;
      }
      if(faultHits===2 && firstStall) retriedAfter=Date.now()-firstStall;
    }
    res.writeHead(200,{'Content-Type':types[path.extname(file)]??'application/octet-stream','Content-Length':statSync(file).size,'Cache-Control':'no-store'});
    const stream=createReadStream(file);
    res.once('close',()=>stream.destroy());stream.once('error',e=>res.destroy(e));stream.pipe(res);
  });
  const port=await new Promise((r,j)=>{srv.once('error',j);srv.listen(0,'127.0.0.1',()=>r(srv.address().port));});
  const url='http://127.0.0.1:'+port+'/?lang=en&touch=1'+(mode==='home'?'&backend=webgl':'&free=1&autostart=1&map='+(real?'grandcanyon':'training')+(['webgl','cap4096'].includes(mode)?'&backend=webgl':''));
  const out=path.join(repo,'tmp','loading-smoke',mode);await mkdir(out,{recursive:true});
  const steps=[];
  if(mode==='startup' || mode==='style') steps.push(until(`document.querySelector('#boot-retry')?.offsetWidth>0`,10000),{eval:`document.querySelector('#boot-retry').click()`, label:'retry entry'});
  if (mode === 'map-retry') steps.push(
    until(`!!document.querySelector('[data-a=load-details]')`, 12000),
    { eval: `document.querySelector('[data-a=load-details]').click()`, label: 'open local diagnosis' },
    until(`document.querySelector('.load-diagnostic')?.value.includes('grandcanyon') && document.querySelector('.load-diagnostic')?.value.includes('HTTP 404')`, 2000),
    { key: ['Escape', 75] }, until(`!document.querySelector('.load-diagnostic')`, 2000),
  );
  if(mode==='map-retry' || mode==='gpu-retry') {
    const selector=mode==='gpu-retry'?'[data-a=retry-low]':'[data-a=retry]';
    steps.push(until(`window.__app?.state==='menu' && !!document.querySelector('${selector}')`),{eval:`document.querySelector('${selector}').click()`,label:'retry same map'},until(`window.__app?.state==='ready' && !document.querySelector('.screen.loading')`),{eval:`window.__app.beginFlight()`});
  }
  if(mode==='cancel') steps.push(until(`window.__app?.state==='loading' && performance.getEntriesByType('resource').some(r=>r.name.endsWith('/mid.dem'))`),{key:['Escape',90]},until(`window.__app?.state==='menu' && !document.querySelector('[data-a=retry]')`,5000),{wait:600},{eval:`({state:window.__app.state,visible:!!document.querySelector('[data-a=settings]')})`,label:'cancelled'},until(`window.__app?.state==='menu' && !!document.querySelector('[data-a=settings]')`,2000));
  else if(mode==='home')steps.push(until(`window.__app?.state==='menu' && document.querySelector('[data-a=settings]')?.offsetWidth>0`),{wait:1000},{eval:`({gpu:window.__app.view.gpuInfo().backend, ready:!!document.querySelector('[data-a=play]'), bytes:performance.getEntriesByType('resource').reduce((n,e)=>n+e.encodedBodySize,0)})`,label:'cold home'});
  else {
    steps.push(until(flight,150000),{eval:measure,label:'flight sample'},until(`window.__flightQA?.state==='playing' && window.__flightQA.frameDelta>0 && window.__flightQA.simDelta>0 && window.__flightQA.width===window.__flightQA.scroll`,2000));
    if(mode==='mobile') steps.push(until(`window.__flightQA.observedFps<=33`,1000),{key:['KeyP',100]},until(`window.__app?.state==='paused'`,2000),{key:['KeyP',100]},until(flight,2500));
  }
  const quality = ['gpu-retry', 'cap4096'].includes(mode) ? 'medium' : 'low';
  let preload = `(${seedSettings.toString()})(${JSON.stringify(quality)});`;
  if (mode === 'gpu-retry') preload += `(${failFirstGpuQueue.toString()})();`;
  if(mode==='cap4096') {
    preload += `(${emulateTextureLimit.toString()})();`;
    steps.push({eval:`window.__textureQA`,label:'texture allocations'},until(`window.__textureQA.uploads>0 && !window.__textureQA.oversize && window.__app.view.maxTextureDimension===4096 && window.__app.view.gpuInfo().backend==='WebGL2'`,1000));
  }
  if(mode==='gpu-retry')steps.push(until(`window.__queueFault && window.__flightQA?.quality==='low'`,1000));
  if(mode==='optional')steps.push(until(`window.__app?.view.cockpit.loaded`,5000));
  const plan = path.join(out, 'steps.json');
  const expectedErrors = {
    startup: ['503 .*assets/index-'], style: ['503 .*assets/boot-', 'Unable to preload CSS'],
    'gpu-retry': ['injected GPU queue rejection'], 'map-retry': ['404 .*core\\.dem', 'core\\.dem: HTTP 404'],
  };
  await writeFile(plan, JSON.stringify({
    url, width: 844, height: 390, mobile: true, commandTimeout: 30000,
    allowConsoleErrors: expectedErrors[mode] || [], preload, steps,
  }, null, 2));
  try {
    const status=await new Promise((r,j)=>{const proc=spawn(process.execPath,[path.join(repo,'tools','shot.mjs'),plan,out],{cwd:repo,stdio:'inherit',windowsHide:true});proc.once('error',j);proc.once('exit',r);});
    const compact=[...files.keys()].filter(k=>k.includes('/grandcanyon/compact/')).length;
    const props=[...files.keys()].filter(k=>k.includes('/props_')&&k.endsWith('.glb'));
    const aircraft = [...files.keys()].filter(k=>/\/models\/(?:cockpit|heli_)/.test(k));
    console.log(mode,JSON.stringify({faultHits,retriedAfterMs:retriedAfter,slowDownloadMs:slowDuration,compactFiles:compact,props,aircraft,navigations}));
    const startup=mode==='startup'||mode==='style';
    const expectedFault=['cancel','trickle','optional'].includes(mode)?faultHits===1:faultTerrain?faultHits===2:startup?faultHits>=2:true;
    const homeBuiltTraining=mode==='home' && (props.some(k=>k.endsWith('/props_training.glb')) || aircraft.length>0);
    if(status!==0 || !expectedFault || homeBuiltTraining || navigations!==(startup?2:1) || (['stall','range-stall'].includes(mode) && (retriedAfter<19000||!compact)) || (mode==='trickle' && slowDuration<=20000) || (mode==='cap4096' && !compact))throw Error('Scenario did not meet recovery criteria: '+mode);
  } finally {srv.closeAllConnections();await new Promise(r=>srv.close(r));}
}
for(const mode of (selected==='all'?modes:[selected]))await run(mode);
