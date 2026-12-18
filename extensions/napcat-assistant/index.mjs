import { readFile, lstat } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';

const meta = JSON.parse(await readFile(new URL('extension.json', import.meta.url), 'utf8'));
const run = promisify(execFile);
const localOpts = { shell:false, windowsHide:true };
const states = new Set(['idle','starting','qr','scanned','connected','reconnecting','duplicate','mismatch','expired','error','busy','unavailable']);
const sessionId = /^[a-f0-9]{32}$/;
const pictures = Object.freeze({default:'mascot.png',closed:'closed.png'});
const gallerySize = 27;
// The native launcher creates a fresh random GUID on each login attempt.
// Deriving the selection from it keeps the image stable across polls and panel reloads.
function galleryIndex(session) {
  if (typeof session!=='string' || !sessionId.test(session)) return randomInt(gallerySize);
  return createHash('sha256').update(session).digest().readUInt32BE(0) % gallerySize;
}
async function loadArt(kind, file, mime) {
  const bytes = await readFile(new URL('assets/'+file, import.meta.url));
  if (bytes.length>2150000) throw new Error('Image exceeds the console transport limit.');
  if (mime==='image/avif' && bytes.toString('ascii',4,12)!=='ftypavif') throw new Error('Invalid AVIF.');
  if (mime==='image/png' && bytes.toString('hex',0,8)!=='89504e470d0a1a0a') throw new Error('Invalid PNG.');
  return {kind,image:'data:'+mime+';base64,'+bytes.toString('base64')};
}
async function illustration({payload}={}) {
  const kind=payload?.kind;
  // Never consume a filesystem path from the UI. Read exactly one packaged image at a time.
  if (kind==='success') {
    const index=galleryIndex(payload.session);
    for (let i=0;i<gallerySize;i++) {
      const code=String(1+(index+i)%gallerySize).padStart(2,'0');
      try {return await loadArt('success','success/'+code+'.avif','image/avif');} catch {}
    }
  } else if (kind==='closed') {
    try {return await loadArt(kind,pictures[kind],'image/png');} catch {}
  }
  return loadArt('default',pictures.default,'image/png');
}
const unavailable = (detail='请按插件说明安装匹配版本的 Windows 组件，再刷新面板。') =>
  ({ mode:'idle', stage:'unavailable', ready:false, canChoose:false, masked:'', minimized:false, session:'', detail });

// Only the default local data layout is supported. No executable paths from the panel or config.
async function verified(extensionDir) {
  if (process.platform !== 'win32' || !extensionDir || !path.isAbsolute(extensionDir)) return null;
  const profile = path.resolve(extensionDir, '../../../..');
  const expected = path.join(profile,'.gemini','agy-hakimipara','extensions',meta.id);
  if (path.relative(expected,extensionDir) !== '') return null;
  const dir=path.join(profile,'AppData','Local','HakimiNapCat','capsule');
  const exe=path.join(dir,'NapCatPanel-'+meta.version+'.exe');
  if ((await lstat(dir)).isSymbolicLink()) return null;
  const file = await lstat(exe);
  if (!file.isFile() || file.size>256*1024) return null;
  const sha=buffer=>createHash('sha256').update(buffer).digest('hex');
  const receipt=JSON.parse(await readFile(exe+'.build.json','utf8'));
  const source=await readFile(new URL('native/NapCatPanel.cs',import.meta.url),'utf8');
  if(sha(source.replace(/\r\n/g,'\n'))!==receipt.source || sha(await readFile(exe))!==receipt.binary) return null;
  return exe;
}

// Only fixed verbs and a stop nonce are passed on the command line.
async function snapshot(exe, verb='status', session='') {
  const args = [verb];
  if (verb === 'stop') args.push(session);
  const { stdout } = await run(exe, args, { ...localOpts, cwd:path.dirname(exe), timeout:5000, maxBuffer:200*1024, encoding:'utf8' });
  const s=JSON.parse(stdout);
  if (!['idle','legacy','panel'].includes(s.mode) || !states.has(s.stage)) return unavailable();
  const result = { mode:s.mode, stage:s.stage, ready:s.ready===true, canChoose:s.canChoose!==false, minimized:s.minimized===true,
    session:s.mode==='panel' && sessionId.test(s.session) ? s.session : '',
    masked:/^•••• \d{4}$/.test(s.masked) ? s.masked : '',
    detail: typeof s.detail==='string' && s.detail.length<=120 ? s.detail : '' };
  if (verb==='scan' && s.mode==='panel' && s.stage==='qr' && result.session && typeof s.qr==='string' &&
      /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(s.qr)) result.qr=s.qr;
  return result;
}
let starting;
async function begin(exe, payload) {
  const before = await snapshot(exe);
  if (before.mode!=='idle' || before.stage!=='idle' || !before.canChoose) return before;
  const manual=Object.hasOwn(payload||{},'account');
  const account=manual ? payload.account : '';
  if (manual && (typeof account!=='string' || !/^[1-9][0-9]{4,11}$/.test(account))) {
    return { ...before, stage:'error', detail:'请填写首位非零的 5 至 12 位 QQ 号。' };
  }
  if (!manual && !before.ready) return { ...before, detail:'首次使用请先填写 QQ 号。' };
  // The explicit button starts one independent local worker. Reloading the console never launches QQ.
  const p=spawn(exe,['begin'],{...localOpts, cwd:path.dirname(exe), detached:true, stdio:['pipe','ignore','ignore']});
  p.stdin.on('error',()=>{});
  await new Promise((resolve,reject) => { p.once('spawn',resolve); p.once('error',reject); });
  p.stdin.end(account+'\n','ascii');
  p.unref();
  for(let i=0;i<12;i++) {
    await delay(220);
    const s=await snapshot(exe);
    if (s.mode!=='idle') return s;
  }
  return unavailable('连接助手未能完成启动，请刷新后检查状态。');
}
async function end(exe,payload) {
  if(payload?.confirm!==true || typeof payload.session!=='string' || !sessionId.test(payload.session))
    throw new Error('请在连接助手中确认停止。');
  const before=await snapshot(exe);
  if(before.mode!=='panel' || before.session!==payload.session) return before;
  await snapshot(exe,'stop',before.session);
  for(let i=0;i<16;i++) {
    await delay(260);
    const s=await snapshot(exe);
    if(s.mode!=='panel'||s.session!==before.session) return s;
  }
  return { ...before, detail:'正在关闭连接，稍后请刷新。' };
}
function action(label, fn) {
  return { label, hidden:true, timeoutMs:18000, run:async ({payload,extensionDir}={}) => {
    const exe=await verified(extensionDir).catch(()=>null);
    if (!exe) return unavailable();
    try {
      return await fn(exe,payload);
    } catch {
      // Do not forward process exceptions, file names, streams or QR data into host logs.
      return unavailable('本机助手未能完成操作，请刷新检查连接。');
    }
  }};
}
export default {
  ...meta,
  setupGuide: async()=>({title:'本机登录', panelAction:'panel',panelTitle:'NapCat连接助手',panelHeight:340}),
  actions:{
    panel:{label:'连接面板',hidden:true,run:async()=>({ok:true,html:await readFile(new URL('panel.html',import.meta.url),'utf8')})},
    art:{label:'内置状态插图',hidden:true,run:illustration},
    status:action('读取状态',exe=>snapshot(exe)),
    scan:action('显示本次登录码',exe=>snapshot(exe,'scan')),
    start:action('启动并扫码',(exe,payload)=>starting??=(begin(exe,payload).finally(()=>{starting=undefined;}))),
    stop:action('确认停止',end),
    show:action('显示原窗口',exe=>snapshot(exe,'show')),
    minimize:action('最小化原窗口',exe=>snapshot(exe,'minimize'))
  }
};
