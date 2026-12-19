// Real Electron/decoded-frame regression using the actual custom page and media protocol.
// Usage: node scripts/verify-custom-playback.mjs [source] [--baseline | --zoom-only | --razor-only | --original-media] [--preview-only | --export-preview-only]
// Omit source to generate a test video. --original-media requires a source and uses it untouched.
// --reuse-preview=<file> can reuse a previously validated full preview for UI retries.
import { mkdtemp, realpath, writeFile, readFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { builtinModules } from 'node:module';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import ts from 'typescript';
import { _electron as electron, expect } from '@playwright/test';
const root = path.resolve(import.meta.dirname, '..');
const baseline = process.argv.includes('--baseline');
const zoomOnly = process.argv.includes('--zoom-only');
const razorOnly = process.argv.includes('--razor-only');
const originalMedia = process.argv.includes('--original-media');
const previewOnly = process.argv.includes('--preview-only');
const exportPreviewOnly = process.argv.includes('--export-preview-only');
if (exportPreviewOnly && !originalMedia) throw new Error('--export-preview-only requires --original-media');
const reusePreview = process.argv.find(arg => arg.startsWith('--reuse-preview='))?.slice('--reuse-preview='.length);
if (reusePreview && !originalMedia) throw new Error('--reuse-preview requires --original-media');
const sourceArgument = process.argv.slice(2).find(arg => !arg.startsWith('--'));
if (originalMedia && !sourceArgument) throw new Error('--original-media requires a source video path');
const source = sourceArgument ? path.resolve(sourceArgument) : null;
const run = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ttcut-playback-')));
await symlink(path.join(root, 'node_modules'), path.join(run, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
const media = originalMedia ? source : path.join(run, '测试素材 预览.mp4');
if (!originalMedia) {
 const input = source ? ['-i', source] : ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30'];
 execFileSync(process.env.FFMPEG_PATH ?? 'ffmpeg', [
  '-v', 'error', ...input, '-t', '30', '-an', '-vf', 'scale=640:-2',
  '-c:v', 'libx264', '-preset', 'ultrafast', media,
 ]);
}
if (originalMedia) {
 // Only component discovery is substituted: probe, FFmpeg execution, duration
 // validation, cache publication and media registration use production code.
 await writeFile(path.join(run, 'backend.ts'), `export * from ${JSON.stringify(path.join(root, 'src/main/preview-media.ts'))};export * from ${JSON.stringify(path.join(root, 'src/main/probe.ts'))};export * from ${JSON.stringify(path.join(root, 'src/main/media-protocol.ts'))};`);
 await build({ root: run, configFile: false, logLevel: 'error', define: { 'process.platform': JSON.stringify('win32') }, plugins: [{ name: 'test-media-components', enforce: 'pre', load(id) {
  if (id.replaceAll('\\', '/').endsWith('/src/main/components.ts')) return `export async function resolveUsableMediaComponents(){return {ffmpeg:process.env.FFMPEG_PATH||'ffmpeg',ffprobe:process.env.FFPROBE_PATH||'ffprobe',mediaEncoder:'libx264'}}`;
  if (id.replaceAll('\\', '/').endsWith('/src/main/macos/client.ts')) return `export function probeMacVideo(){throw new Error('Windows verification only')}`;
 } }], build: { outDir: path.join(run, 'backend'), lib: { entry: path.join(run, 'backend.ts'), formats: ['cjs'], fileName: () => 'index.cjs' }, rollupOptions: { external: ['electron', ...builtinModules, ...builtinModules.map(name => 'node:' + name)] } } });
}
const original = baseline ? new Map(['src/renderer/CustomCutPage.tsx', 'src/renderer/use-compatible-preview.ts'].map(file => [path.join(root, file), execFileSync('git', ['show', `HEAD:${file}`], { cwd: root, encoding: 'utf8' })])) : new Map();
await writeFile(path.join(run, 'index.html'), '<html lang="en"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/entry.tsx"></script></body></html>');
await writeFile(path.join(run, 'entry.tsx'), `
import React, {useState} from 'react'; import {createRoot} from 'react-dom/client';
import {CustomCutPage} from ${JSON.stringify(path.join(root, 'src/renderer/CustomCutPage.tsx'))};
import {ExportVideoPreview} from ${JSON.stringify(path.join(root, 'src/renderer/ExportVideoPreview.tsx'))};
import {messages} from ${JSON.stringify(path.join(root, 'src/renderer/i18n.ts'))};
import {useCustomClipHistory} from ${JSON.stringify(path.join(root, 'src/renderer/use-custom-clip-history.ts'))};
import ${JSON.stringify(path.join(root, 'src/renderer/styles.css'))};
const video = window.fixture;
const metadata=video.metadata??{path:video.path,duration_seconds:30,width:640,height:360,fps:30,variable_frame_rate:false,video_codec:'h264',audio_codec:null,container:'mp4'};
const analysis={schema_version:1,video:metadata,rallies:[],bounce_times_seconds:[5.2,6,6.8,7.5]};
function Harness(){const [output,setOutput]=useState(false);window.showOutput=()=>setOutput(true);
const history=useCustomClipHistory([5,15,25].map((start,index)=>({clipId:'clip'+index,source:'manual',sourceRallyId:null,rallyIndex:index+1,bounceCount:0,defaultStart:start,defaultEnd:start+3,start,end:start+3,selected:true,...(${JSON.stringify(razorOnly)}&&index===0?{score:{left:2,right:1},winner:'left'}:{})})));
const clips=history.clips;const setClips=history.edit;window.getDraft=()=>clips;
const [scoreboard,setScoreboard]=useState({enabled:${JSON.stringify(razorOnly)},x:0.7,y:0.1});
const [outputs,setOutputs]=useState({combined_video:true,rally_videos:false,premiere_xml:false});
const [mode,setMode]=useState('source');const [language,setLanguage]=useState('en');window.setDraft=setClips;window.setLanguage=setLanguage;
return output?<ExportVideoPreview hdr={Boolean(metadata.media_fidelity && metadata.media_fidelity.hdr !== 'sdr')} className="output-preview" src={video.mediaUrl} controls preload="metadata"/>:<CustomCutPage video={video} analysis={analysis} clips={clips} playbackMode={mode} onPlaybackModeChange={setMode} translations={messages(language)} mediaAvailable onClipsChange={setClips} onToggleAll={selected=>setClips(current=>current.map(clip=>({...clip,selected})))} outputs={outputs} onOutputsChange={setOutputs} onExport={()=>{}} scoreboard={scoreboard} onScoreboardChange={setScoreboard} canUndo={history.canUndo} canRedo={history.canRedo} onUndo={history.undo} onRedo={history.redo} onEditStart={history.begin} onEditEnd={history.commit}/>;}
createRoot(document.getElementById('root')).render(<Harness/>);
`);
await build({ root: run, configFile: false, base: './', plugins: [{ name: 'baseline-source', enforce: 'pre', load(id) { return original.get(id); } }, react()], logLevel: 'error', build: { outDir: path.join(run, 'renderer'), emptyOutDir: true } });
const protocolSource = await readFile(path.join(root, 'src/main/media-protocol.ts'), 'utf8');
await writeFile(path.join(run, 'media-protocol.cjs'), ts.transpileModule(protocolSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true, target: ts.ScriptTarget.ES2022 } }).outputText);
await writeFile(path.join(run, 'preload.cjs'), `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('fixture',JSON.parse(process.argv.find(a=>a.startsWith('--fixture=')).slice(10)));contextBridge.exposeInMainWorld('ttcut',{platform:${JSON.stringify(originalMedia ? 'win32' : process.platform)},prepareVideoPreview:()=>ipcRenderer.invoke('proxy')});`);
await writeFile(path.join(run, 'main.cjs'), `
const {app,BrowserWindow,Menu,protocol,ipcMain}=require('electron');const path=require('node:path');
const originalMedia=${originalMedia};
app.setPath('userData',path.join(__dirname,'user-data'));app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([{scheme:'ttcut-media',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true}}]);
app.whenReady().then(async()=>{
 if(process.platform==='darwin')Menu.setApplicationMenu(Menu.buildFromTemplate([{role:'appMenu'},{role:'editMenu'},{role:'viewMenu'},{role:'windowMenu'}]));
 const backend=originalMedia?require('./backend/index.cjs'):require('./media-protocol.cjs');
 const {installMediaProtocol,registerMediaPath}=backend;
 const handle=protocol.handle.bind(protocol);let first=true;
 protocol.handle=(scheme,handler)=>handle(scheme,async request=>{if(first){first=false;await new Promise(resolve=>setTimeout(resolve,1800));}return handler(request)});
 installMediaProtocol();
 const metadata=originalMedia?await backend.probeVideo(${JSON.stringify(media)}):undefined;
 const url=registerMediaPath(${JSON.stringify(media)},metadata?.container==='mov'?'video/quicktime':'video/mp4');
 ipcMain.handle('proxy',async()=>{
  if(!originalMedia)return url;
  console.log('Preparing full original media:',${JSON.stringify(media)});
  const output=${JSON.stringify(reusePreview ?? null)}??await backend.preparePreviewMedia(${JSON.stringify(media)});
  const preview=await backend.probeVideo(output);
  // Production preparation owns truncation validation; a container-duration
  // comparison here would reintroduce the false rejection fixed in that service.
  if(preview.video_codec!=='h264'||!['yuv420p','yuvj420p'].includes(preview.pixel_format))throw new Error('Invalid full preview format');
  console.log('Validated compatible media:',output);
  console.log('Preview metadata:',JSON.stringify({codec:preview.video_codec,pixelFormat:preview.pixel_format,colorRange:preview.color_range,videoDuration:preview.video_duration_seconds,containerDuration:preview.duration_seconds}));
  return registerMediaPath(output);
 });
 const fixture={path:${JSON.stringify(media)},name:path.basename(${JSON.stringify(media)}),size:1,mediaUrl:url,metadata};
 const win=new BrowserWindow({show:true,width:1180,height:760,webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,sandbox:true,additionalArguments:['--fixture='+JSON.stringify(fixture)]}});
 await win.loadFile(path.join(__dirname,'renderer/index.html'));
});app.on('window-all-closed',()=>app.quit());
`);
const instance = await electron.launch({ args: [path.join(run, 'main.cjs')] });
instance.process().stderr?.on('data', chunk => process.stderr.write(chunk));
instance.process().stdout?.on('data', chunk => process.stdout.write(chunk));
const page = await instance.firstWindow().catch(async error => { await instance.close(); throw error; });
const errors = []; page.on('pageerror', error => errors.push(error.message));
const checks = [];
let passed = false;
page.setDefaultTimeout(10000);
async function frameState(selector = '.custom-monitor video') { return page.locator(selector).evaluate(video => ({ time: video.currentTime, paused: video.paused, frames: video.getVideoPlaybackQuality().totalVideoFrames, ready: video.readyState, error: video.error?.message })); }
async function advancing(name, minimum, maximum, selector = '.custom-monitor video') {
 await expect.poll(async () => (await frameState(selector)).time, { timeout: 10000 }).toBeGreaterThan(minimum);
 const before = await frameState(selector);
 if (before.time >= maximum) throw new Error(name + ': wrong selected time ' + before.time);
 await expect.poll(async () => (await frameState(selector)).frames).toBeGreaterThan(before.frames);
 checks.push({ name, before, after: await frameState(selector) });
}
try {
 if (!baseline) {
  const guide = page.getByRole('dialog', { name: 'Custom editing guide', exact: true });
  await expect(guide).toBeVisible();
  await guide.getByRole('button', { name: 'Got it', exact: true }).click();
 }
 if (exportPreviewOnly) {
  await page.evaluate(() => window.showOutput());
  await expect(page.locator('.output-preview')).toBeVisible();
  await expect(page.locator('.compatibility-preview-status[role="status"]')).toHaveCount(0, { timeout: 180000 });
  await expect.poll(async () => (await frameState('.output-preview')).ready, { timeout: 180000 }).toBeGreaterThanOrEqual(2);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.locator('.output-preview').evaluate(video => video.play());
  await advancing('export playback advances decoded proxy frames', 0, 5, '.output-preview');
  const duration = await page.locator('.output-preview').evaluate(video => video.duration);
  await page.locator('.output-preview').evaluate(video => { video.currentTime = video.duration - 3; });
  await advancing('export playback seeks and decodes its final frames', duration - 3, duration, '.output-preview');
  await page.screenshot({ path: path.join(run, 'export-preview.png') });
 } else if (razorOnly) {
  const monitor = page.locator('.custom-monitor video');
  await expect.poll(async() => (await frameState()).ready).toBeGreaterThanOrEqual(2);
  const position = async time => {
   await monitor.evaluate((video,time) => { video.pause(); video.currentTime=time; }, time);
   await expect.poll(async() => monitor.evaluate(video => !video.seeking)).toBe(true);
   await expect.poll(async() => (await frameState()).time).toBeCloseTo(time, 2);
  };
  const draft = () => page.evaluate(() => window.getDraft());
  const initial = await draft();
  await expect(page.locator('.clip-score-annotation')).toHaveCount(1);
  await position(6.5);
  await page.getByRole('button',{name:'Razor tool',exact:true}).click();
  const trackBox = await page.locator('.timeline-track').boundingBox();
  const first = await page.locator('[data-clip-id="clip0"]').boundingBox();
  const pointer = {x:first.x+1.5*trackBox.width/30+6,y:first.y+first.height/2};
  await page.mouse.move(pointer.x,pointer.y);
  await expect(page.locator('.razor-cut-line')).toHaveAttribute('data-cut-time','6.5');
  await expect(page.locator('.razor-cut-line')).toHaveClass(/is-snapped/);
  await page.screenshot({path:path.join(run,'razor-snap-annotated.png'),animations:'disabled'});
  await page.mouse.click(pointer.x,pointer.y);
  await expect(page.locator('.timeline-clip')).toHaveCount(4);
  await expect(page.locator('.clip-score-annotation')).toHaveCount(0);
  const split = await draft();
  expect(split.slice(0,2).map(clip=>[clip.start,clip.end,clip.bounceCount])).toEqual([[5,6.5,2],[6.5,8,2]]);
  expect(split.slice(0,2).every(clip=>clip.score===undefined&&clip.winner===undefined)).toBe(true);
  expect((await frameState()).paused).toBe(true);expect((await frameState()).time).toBeCloseTo(6.5,2);
  checks.push({name:'razor preview and cut snap to playhead without moving paused transport; counts partition and annotations clear',passed:true});
  const modifier=process.platform==='darwin'?'Meta':'Control';
  await page.keyboard.press(modifier+'+z');
  await expect(page.locator('.timeline-clip')).toHaveCount(3);
  await expect(page.locator('.clip-score-annotation')).toHaveCount(1);
  expect(await draft()).toEqual(initial);
  await page.keyboard.press(modifier+'+Shift+z');
  await expect(page.locator('.timeline-clip')).toHaveCount(4);expect(await draft()).toEqual(split);
  checks.push({name:'native platform undo and redo restore annotations and the exact split IDs',passed:true});
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button',{name:'Razor tool',exact:true})).toHaveAttribute('aria-pressed','false');
  const ruler = page.locator('.timeline-ruler');const rulerBox = await ruler.boundingBox();
  await page.mouse.move(rulerBox.x+rulerBox.width/2,rulerBox.y+15);
  await page.keyboard.down('Control');await page.mouse.wheel(0,-300);await page.keyboard.up('Control');
  const viewport = page.locator('.timeline-viewport');
  await expect.poll(async()=>Number(await viewport.getAttribute('data-zoom'))).toBeGreaterThan(1);
  await viewport.evaluate(element=>{element.scrollLeft=150});
  await page.evaluate(()=>new Promise(requestAnimationFrame));
  await position(7.85);
  await page.getByRole('button',{name:'Razor tool',exact:true}).click();
  const right=await page.locator(`[data-clip-id="${split[1].clipId}"]`).boundingBox();
  const zoomTrack=await page.locator('.timeline-track').boundingBox();
  const cutX=right.x+0.7*zoomTrack.width/30;
  await page.mouse.move(cutX,right.y+20);
  const displayedCut=Number(await page.locator('.razor-cut-line').getAttribute('data-cut-time'));
  await page.mouse.click(cutX,right.y+20);
  const repeated=await draft();expect(repeated).toHaveLength(5);
  expect(repeated[1].end).toBe(displayedCut);expect(repeated[2].start).toBe(displayedCut);
  expect(displayedCut).toBeCloseTo(7.2,1);
  await page.locator('.timeline-track-window').click({button:'right'});
  await expect(page.getByRole('button',{name:'Razor tool',exact:true})).toHaveAttribute('aria-pressed','false');
  checks.push({name:'zoomed and scrolled timeline uses the displayed cut position for repeated splits',passed:true});
  await page.getByRole('button',{name:'Sequential playback',exact:true}).click();
  await position(5.2);await monitor.evaluate(video=>video.play());
  await advancing('rally playback advances decoded frames across adjacent split clips',5.3,8);
  await expect.poll(async() => (await frameState()).time).toBeGreaterThan(repeated[1].start);
  await page.screenshot({path:path.join(run,'razor-split-playback.png'),animations:'disabled'});
  await position(7.6);
  await page.getByRole('button',{name:'Rally playback',exact:true}).click();
  await page.getByRole('button',{name:'Razor tool',exact:true}).click();
  const loopClip = await page.locator(`[data-clip-id="${repeated[2].clipId}"]`).boundingBox();
  const loopX=loopClip.x+(7.45-repeated[2].start)*zoomTrack.width/30;
  await page.mouse.click(loopX,loopClip.y+20);
  await expect(page.locator('.timeline-clip')).toHaveCount(6);
  const loopDraft=await draft();
  const expectedLoopIndex=loopDraft.findIndex(clip=>7.6>=clip.start&&7.6<clip.end);
  expect(await page.locator('tr[data-loop-target="true"]').evaluate(row=>[...row.parentElement.children].indexOf(row))).toBe(expectedLoopIndex);
  expect((await frameState()).time).toBeCloseTo(7.6,2);
  await page.keyboard.press(modifier+'+z');
  await expect(page.locator('.timeline-clip')).toHaveCount(5);
  await page.keyboard.press(modifier+'+Shift+z');
  await expect(page.locator('.timeline-clip')).toHaveCount(6);
  expect(await page.locator('tr[data-loop-target="true"]').evaluate(row=>[...row.parentElement.children].indexOf(row))).toBe(expectedLoopIndex);
  expect((await frameState()).time).toBeCloseTo(7.6,2);
  await page.keyboard.press('Escape');await monitor.evaluate(video=>video.play());
  await advancing('split loop target continues decoding in the child at the playhead',7.6,8);
  checks.push({name:'splitting and redoing the active loop target preserve time and follow the child containing the playhead',passed:true});
  await page.locator('[data-clip-id="clip1"]').click({position:{x:15,y:20}});
  await advancing('another source clip starts decoding in loop mode',15,18);
  await page.getByRole('button',{name:'Razor tool',exact:true}).click();
  const playingClip=await page.locator('[data-clip-id="clip1"]').boundingBox();
  const playingTrack=await page.locator('.timeline-track').boundingBox();
  const playingCutX=playingClip.x+2*playingTrack.width/30;
  const beforePlayingCut=await frameState();
  await page.mouse.click(playingCutX,playingClip.y+20);
  await expect(page.locator('.timeline-clip')).toHaveCount(7);
  const afterPlayingCut=await frameState();
  expect(afterPlayingCut.paused).toBe(false);
  expect(afterPlayingCut.time).toBeGreaterThanOrEqual(beforePlayingCut.time-0.03);
  await advancing('cutting during playback preserves intent and decoded-frame advancement',afterPlayingCut.time,17);
  await page.locator('.custom-scoreboard-winner').first().click();
  await expect(page.locator('[data-clip-id="clip1"] .clip-score-annotation')).toHaveCount(1);
  await position(17.3);
  const annotatedClip=await page.locator('[data-clip-id="clip1"]').boundingBox();
  await page.mouse.click(annotatedClip.x+playingTrack.width/30,annotatedClip.y+20);
  await expect(page.locator('.timeline-clip')).toHaveCount(8);
  await expect(page.locator('.clip-score-annotation')).toHaveCount(0);
  checks.push({name:'a real scoreboard winner click creates the red dot; splitting that annotated clip clears it',passed:true});
  await page.evaluate(()=>window.setLanguage('zh-CN'));
  await expect(page.getByRole('button',{name:'剃刀工具',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'撤销片段编辑',exact:true})).toBeVisible();
  await page.screenshot({path:path.join(run,'razor-tools-zh.png'),animations:'disabled'});
 } else if (previewOnly) {
  const monitor = page.locator('.custom-monitor video');
  await expect.poll(async () => {
   const alert = page.locator('.custom-preview-status[role="alert"]');
   const failure = await alert.count() ? await alert.textContent() : null;
   if (failure) return failure;
   return (await frameState()).ready >= 2 && await page.locator('.custom-preview-status').count() === 0 ? 'ready' : 'preparing';
  }, { timeout: 180000 }).not.toBe('preparing');
  await expect(page.locator('.custom-preview-status[role="alert"]')).toHaveCount(0);
  await expect(page.locator('.custom-preview-status')).toHaveCount(0);
  await monitor.evaluate(video => video.play());
  await advancing('compatible preview decodes the first frames', 0, 5);
  const duration = await monitor.evaluate(video => video.duration);
  await monitor.evaluate(video => { video.currentTime = video.duration - 3; });
  await advancing('compatible preview decodes the final frames after seeking', duration - 3, duration);
  await page.screenshot({ path: path.join(run, 'preview-regression.png') });
 } else if (zoomOnly) {
  const viewport = page.locator('.timeline-viewport');
  const track = page.locator('.timeline-track-window');
  const button = page.getByRole('button',{name:'Zoom timeline',exact:true});
  await expect(button).toBeVisible();
  await expect.poll(async()=> (await frameState()).ready).toBeGreaterThanOrEqual(2);
  const monitorBefore = await page.locator('.custom-monitor').boundingBox();
  expect(await button.evaluate(element=>element.nextElementSibling?.classList.contains('scoreboard-tool'))).toBe(true);
  await button.click();
  const bounds = await track.boundingBox();
  await page.mouse.move(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
  await page.mouse.wheel(0,-120);
  await expect.poll(async()=>Number(await viewport.getAttribute('data-zoom'))).toBeGreaterThan(1);
  const enlarged = Number(await viewport.getAttribute('data-zoom'));
  await page.mouse.wheel(0,120);
  await expect.poll(async()=>Number(await viewport.getAttribute('data-zoom'))).toBeLessThan(enlarged);
  expect(await page.locator('.custom-monitor').boundingBox()).toEqual(monitorBefore);
  expect(await instance.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())).toBe(1);
  checks.push({name:'ordinary wheel zoom changes the timeline without resizing the monitor or page',passed:true});
  await page.mouse.wheel(0,-120);
  await expect.poll(async()=>Number(await viewport.getAttribute('data-zoom'))).toBeGreaterThan(1);
  await track.click({button:'right'});
  await expect(button).toHaveAttribute('aria-pressed','false');
  const zoomAfterCancel = Number(await viewport.getAttribute('data-zoom'));
  await page.evaluate(()=>new Promise(requestAnimationFrame));
  const scrollBefore = await viewport.evaluate(element=>element.scrollLeft);
  await page.mouse.wheel(0,120);
  await expect.poll(async()=>await viewport.evaluate(element=>element.scrollLeft)).toBeGreaterThan(scrollBefore);
  expect(Number(await viewport.getAttribute('data-zoom'))).toBe(zoomAfterCancel);
  expect((await frameState()).paused).toBe(true);
  checks.push({name:'right-click cancels zoom and restores horizontal wheel scrolling',passed:true});
  await page.keyboard.down('Control');
  await page.mouse.wheel(0,-120);
  await page.keyboard.up('Control');
  await expect.poll(async()=>Number(await viewport.getAttribute('data-zoom'))).toBeGreaterThan(zoomAfterCancel);
  await button.focus();await page.keyboard.press('Space');
  await expect(button).toHaveAttribute('aria-pressed','false');
  await expect.poll(async()=> (await frameState()).paused).toBe(false);
  await page.keyboard.press('Space');
  await expect.poll(async()=> (await frameState()).paused).toBe(true);
  await page.keyboard.press('Enter');
  await expect(button).toHaveAttribute('aria-pressed','true');
  await page.keyboard.press('Enter');
  await expect(button).toHaveAttribute('aria-pressed','false');
  checks.push({name:'modifier shortcut and keyboard toggling remain available',passed:true});
  await page.getByRole('button',{name:'Add rally',exact:true}).click();await button.click();
  await expect(page.getByRole('button',{name:'Add rally',exact:true})).toHaveAttribute('aria-pressed','false');
  await page.getByRole('button',{name:'Delete rally',exact:true}).click();
  await expect(button).toHaveAttribute('aria-pressed','false');
  await button.click();
  await page.screenshot({path:path.join(run,'zoom-tool-en.png'),animations:'disabled'});
  await page.evaluate(()=>window.setLanguage('zh-CN'));
  await expect(page.getByRole('button',{name:'缩放视频轨',exact:true})).toHaveAttribute('aria-pressed','true');
  await page.screenshot({path:path.join(run,'zoom-tool-zh.png'),animations:'disabled'});
  checks.push({name:'exclusive editing tools and Chinese/English button placement',passed:true});
 } else {
 await page.locator('.custom-rally-table tbody tr').nth(1).click();
 if(originalMedia) {
  // Let full-length software transcoding finish; clicks during preparation
  // must be remembered without starting the source's HEVC decoder.
  if(!reusePreview) await expect(page.locator('.custom-preview-status')).toBeVisible();
  await expect(page.locator('.custom-preview-status')).toHaveCount(0,{timeout:900000});
 }
 await advancing('list click before metadata', 15, 18);
 const focusedRow=page.locator('.custom-rally-table tbody tr').nth(1);
 await focusedRow.focus();
 const beforeSpace=await frameState();
 await page.keyboard.press('Space');
 await expect.poll(async()=>(await frameState()).paused).toBe(true);
 const afterSpace=await frameState();
 expect(afterSpace.time).toBeGreaterThanOrEqual(beforeSpace.time);
 await page.keyboard.press('Space');
 await advancing('Space on a focused rally resumes without replaying its start',afterSpace.time,afterSpace.time+2);
 const checkbox=focusedRow.getByRole('checkbox');
 await checkbox.focus();await page.keyboard.press('Space');
 await expect.poll(async()=>(await frameState()).paused).toBe(true);
 await expect(checkbox).toBeChecked();
 await page.keyboard.press('Space');
 await expect.poll(async()=>(await frameState()).paused).toBe(false);
 await expect(checkbox).toBeChecked();
 checks.push({name:'Space on a focused checkbox only toggles playback',passed:true});
 if(originalMedia) {
  const monitor=page.locator('.custom-monitor video');
  await monitor.focus();await page.keyboard.press('Space');
  await expect.poll(async()=>(await frameState()).paused).toBe(true);
  const paused=await frameState();
  await page.keyboard.press('Space');
  await advancing('Space resumes the selected rally',paused.time,paused.time+3);
  const duration=await monitor.evaluate(video=>video.duration);
  await page.evaluate(duration=>window.setDraft(current=>[...current,{...current[0],clipId:'late',rallyIndex:4,start:duration-12,end:duration-9,defaultStart:duration-12,defaultEnd:duration-9}]),duration);
  await page.locator('.custom-rally-table tbody tr').nth(3).click();
  await advancing('seek near the end of the full original video',duration-12,duration-9);
  await page.evaluate(()=>window.setDraft(current=>current.filter(clip=>clip.clipId!=='late')));
 }
 if(originalMedia) await page.locator('.custom-rally-table tbody tr').nth(0).click();
 else await page.locator('.timeline-clip[data-clip-id="clip0"]').click({ position: { x: 15, y: 15 } });
 await advancing(originalMedia?'list click jumps backwards and plays':'timeline click jumps backwards and plays', 5, 8);
 for (const index of [2,0,2,1]) await page.locator('.custom-rally-table tbody tr').nth(index).click();
 await advancing('rapid clicks preserve latest target', 15, 18);
 await page.screenshot({ path: path.join(run, 'custom.png') });
 if (!baseline) {
  const monitor = page.locator('.custom-monitor video');
  const position = async (time, playing = true) => monitor.evaluate(async (video, {time,playing}) => {
   video.currentTime = time; if (playing) await video.play(); else video.pause();
  }, {time,playing});
  await page.locator('.playback-mode-toggle').screenshot({path:path.join(run,'sequential-mode-icon.png')});
  await position(12);
  await page.getByRole('button', {name:'Sequential playback',exact:true}).click();
  await page.locator('.playback-mode-toggle').screenshot({path:path.join(run,'rally-mode-icon.png')});
  await advancing('live switch skips the current gap', 15, 18);
  await page.getByRole('button', {name:'Rally playback',exact:true}).click();
  await page.getByRole('button', {name:'Loop playback',exact:true}).click();
  await position(12);
  await advancing('source mode plays gaps',12,14);
  await page.getByRole('button', {name:'Sequential playback',exact:true}).click();
  await position(17.8);
  await advancing('rally end automatically jumps to the next decoded clip',25,28);
  await page.screenshot({path:path.join(run,'rally-playback-en.png'),animations:'disabled'});
  await position(27.8);
  await expect.poll(async()=> (await frameState()).paused).toBe(true);
  const stopped = await frameState();
  expect(stopped.time).toBeCloseTo(28,2);
  await monitor.click();
  await advancing('explicit play restarts after the last rally',5,8);
  checks.push({name:'last rally pauses without looping',stopped});
  await position(12,false);
  await page.getByRole('button', {name:'Rally playback',exact:true}).click();
  await page.getByRole('button', {name:'Loop playback',exact:true}).click();
  await page.getByRole('button', {name:'Sequential playback',exact:true}).click();
  expect((await frameState()).time).toBeCloseTo(12,2);
  expect((await frameState()).paused).toBe(true);
  await monitor.click();
  await advancing('play from a paused gap enters the next rally',15,18);
  await page.evaluate(()=>window.setDraft(current=>current.map(clip=>({...clip,selected:clip.clipId!=='clip1'}))));
  await page.locator('.custom-rally-table tbody tr').nth(1).click();
  await advancing('unselected list clip plays as a temporary preview',15,18);
  await position(17.8);
  await advancing('temporary preview rejoins the selected track',25,28);
  await page.evaluate(()=>window.setDraft(current=>current.map(clip=>({...clip,selected:false}))));
  await position(12);
  await advancing('empty track falls back to source playback',12,14);
  await page.evaluate(()=>window.setDraft(current=>current.map(clip=>({...clip,selected:true}))));
  await advancing('restored clips immediately resume rally playback',15,18);
  await page.getByRole('button',{name:'Rally playback',exact:true}).click();
  const loopButton=page.getByRole('button',{name:'Loop playback',exact:true});
  await loopButton.screenshot({path:path.join(run,'loop-mode.png')});
  await expect(loopButton).toHaveText('Loop playback');
  await expect(page.locator('.playback-choice select')).toHaveValue('loop');
  expect(await loopButton.evaluate(button=>button.scrollWidth<=button.clientWidth && !button.hasAttribute('aria-pressed'))).toBe(true);
  await expect(page.locator('.custom-rally-table tbody tr[data-loop-target="true"]')).toHaveCount(1);
  await expect(page.locator('.timeline-clip[data-loop-target="true"]')).toHaveCount(0);
  const loopHighlight=await page.locator('.custom-rally-table tbody tr[data-loop-target="true"] .custom-rally-row-content').evaluate(row=>({border:getComputedStyle(row,'::after').borderColor,opacity:getComputedStyle(row,'::after').opacity,background:getComputedStyle(row).backgroundColor}));
  expect(loopHighlight.border).toBe('rgb(58, 131, 247)');
  expect(loopHighlight.opacity).toBe('1');
  expect(loopHighlight.background).not.toBe('rgb(255, 241, 223)');
  await page.screenshot({path:path.join(run,'loop-target.png'),animations:'disabled'});
  await position(17.8);
  await expect.poll(async()=>(await frameState()).time).toBeLessThan(16);
  const wrapped=await frameState();
  expect(wrapped.paused).toBe(false);
  await advancing('loop repeats the same decoded clip',wrapped.time,18);
  await page.locator('.custom-rally-table tbody tr').nth(0).click();
  expect(await page.locator('.custom-rally-table tbody tr[data-loop-target="true"]').evaluate(row=>[...row.parentElement.children].indexOf(row))).toBe(0);
  await advancing('list click changes loop target',5,8);
  await page.locator('.timeline-clip[data-clip-id="clip2"]').click({position:{x:15,y:15}});
  expect(await page.locator('.custom-rally-table tbody tr[data-loop-target="true"]').evaluate(row=>[...row.parentElement.children].indexOf(row))).toBe(2);
  await expect(page.locator('.timeline-clip[data-loop-target="true"]')).toHaveCount(0);
  await advancing('timeline click changes loop target',25,28);
  await page.evaluate(()=>window.setDraft(current=>current.map(clip=>clip.clipId==='clip1'?{...clip,selected:false}:clip)));
  await page.locator('.custom-rally-table tbody tr').nth(1).click();
  await expect(page.locator('.custom-rally-table tbody tr').nth(1).getByRole('checkbox')).not.toBeChecked();
  await position(17.8);
  await expect.poll(async()=>(await frameState()).time).toBeLessThan(16);
  const unselectedWrapped=await frameState();
  await advancing('unselected clip loops without changing export selection',unselectedWrapped.time,18);
  await page.evaluate(()=>window.setDraft(current=>current.map(clip=>clip.clipId==='clip1'?{...clip,selected:true}:clip)));
  const mediaDuration=await monitor.evaluate(video=>video.duration);
  await page.evaluate(duration=>window.setDraft(current=>[...current,{...current[0],clipId:'media-end',rallyIndex:4,start:duration-1,end:duration,defaultStart:duration-1,defaultEnd:duration}]),mediaDuration);
  await page.locator('.custom-rally-table tbody tr').nth(3).click();
  await position(mediaDuration-0.2);
  await expect.poll(async()=>(await frameState()).time).toBeLessThan(mediaDuration-0.5);
  expect((await frameState()).paused).toBe(false);
  checks.push({name:'loop restarts at source media end',passed:true});
  await page.evaluate(()=>window.setDraft(current=>current.filter(clip=>clip.clipId!=='media-end')));
  await page.getByRole('button',{name:'Loop playback',exact:true}).click();
  await page.getByRole('button',{name:'Sequential playback',exact:true}).click();
  await position(15.5);
  for (let index=0; index<6; index++) await page.locator('.playback-mode-toggle').click();
  await advancing('rapid mode switches preserve playback',15,18);
  await position(15.5,false);
  await page.evaluate(()=>window.setLanguage('zh-CN'));
  await expect(page.getByRole('button',{name:'回合播放',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'回合播放',exact:true}).focus();
  await page.keyboard.press('Space');
  await expect(page.getByRole('button',{name:'回合播放',exact:true})).toBeVisible();
  await expect.poll(async()=>(await frameState()).paused).toBe(false);
  await page.keyboard.press('Space');
  await expect.poll(async()=>(await frameState()).paused).toBe(true);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button',{name:'循环播放',exact:true})).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button',{name:'顺序播放',exact:true})).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button',{name:'回合播放',exact:true})).toBeVisible();
  expect((await frameState()).paused).toBe(true);
  await page.screenshot({path:path.join(run,'rally-playback-zh.png'),animations:'disabled'});
  checks.push({name:'Chinese and English button layout and keyboard switching',passed:true});
 }
 if(!originalMedia) {
 await page.evaluate(() => window.showOutput());
 await expect.poll(async () => (await frameState('.output-preview')).ready).toBeGreaterThanOrEqual(2);
 await page.locator('.output-preview').evaluate(video => video.play());
 await advancing('result preview loads and advances', 0, 5, '.output-preview');
 }
 }
 if (errors.length) throw new Error(errors.join('\n'));
 passed = true;
 console.log(JSON.stringify({ passed: true, host: process.platform, baseline, zoomOnly, razorOnly, originalMedia, reusePreview, source, checks, run }, null, 2));
} catch (error) {
 errors.push(String(error));
 throw error;
} finally {
 await writeFile(path.join(run, 'report.json'), JSON.stringify({ passed, host: process.platform, baseline, zoomOnly, razorOnly, originalMedia, reusePreview, source, checks, errors }, null, 2));
 await instance.close();
 console.log('Evidence:', run);
}
