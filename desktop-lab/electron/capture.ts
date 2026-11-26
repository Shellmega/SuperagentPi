import type { BrowserWindow, NativeImage } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { delay } from './renderer-ready'
import { click, closeToast, evaluate, openLab, panel, scrollMain, send, type, work, worker } from './ui-driver'

interface AnalyzedImage {
  width: number
  height: number
  sampledUniqueColors: number
  luminanceStdDev: number
  averageLuminance: number
}

function analyze(image: NativeImage): AnalyzedImage {
  const size = image.getSize()
  const bitmap = image.toBitmap()
  const unique = new Set<number>()
  let count = 0
  let sum = 0
  let sumSq = 0
  const stride = 4 * 13
  for (let offset = 0; offset + 2 < bitmap.length; offset += stride) {
    const blue = bitmap[offset]
    const green = bitmap[offset + 1]
    const red = bitmap[offset + 2]
    const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue
    sum += luminance
    sumSq += luminance * luminance
    count += 1
    unique.add((red << 16) | (green << 8) | blue)
  }
  const mean = count > 0 ? sum / count : 0
  const variance = count > 0 ? Math.max(0, sumSq / count - mean * mean) : 0
  return {
    width: size.width,
    height: size.height,
    sampledUniqueColors: unique.size,
    luminanceStdDev: Number(Math.sqrt(variance).toFixed(3)),
    averageLuminance: Number(mean.toFixed(2)),
  }
}

interface Scenario { file: string; label: string; level: string; theme?: string; task?: number; state?: string; panel?: string; width?: number; feature?: string; action?: (w: BrowserWindow) => Promise<void> }
const normalWorker = async (w: BrowserWindow) => { await work(w,101); await worker(w,'W-101-source') }
async function draftTour(w: BrowserWindow, final: 'home' | 'a' | 'b') {
  await type(w,'Router 草稿：先讨论边界，不创建执行事项。')
  await work(w,101); await type(w,'事项草稿：关于研究方案的补充。')
  await worker(w,'W-101-source'); await type(w,'Worker A 草稿：请核对固定版本来源。')
  await click(w,'#breadcrumb-work'); await worker(w,'W-101-write'); await type(w,'Worker B 草稿：对比两种方案，保留未知项。')
  if(final==='home')await click(w,'#nav-home')
  if(final==='a'){await click(w,'#breadcrumb-work');await worker(w,'W-101-source')}
}
const scenarios: Scenario[] = [
  {file:'01-router-light.png',label:'L0 协调者默认首页 · 无选中 Task',level:'L0'},
  {file:'02-router-dark.png',label:'L0 深色 · 延续 G0.1 纸面与比例',level:'L0',theme:'dark'},
  ...['running','waiting_answer','unknown','candidate_check_failed','pending_review','adopted_finalizing'].map((state,i)=>({file:`${String(i+3).padStart(2,'0')}-work-${state}.png`,label:`L1 工作事项 · ${state}`,level:'L1',task:101+i,state,panel:i===2||i===5?'run':'candidate'})),
  {file:'09-worker-normal.png',label:'L2 来源核验 Worker · 职责/要求/工具',level:'L2',state:'running',action:normalWorker},
  {file:'10-worker-question.png',label:'L2 等待回答 · 必答问题',level:'L2',state:'waiting_answer',action:async w=>{await work(w,102);await worker(w,'W-102-source');await evaluate(w,`document.querySelector('.question-card').scrollIntoView({block:'center'})`)}},
  {file:'11-worker-conflict.png',label:'L2 旧 assignment 冲突 · 草稿保留',level:'L2',feature:'stale',action:async w=>{await normalWorker(w);await panel(w,'run');await type(w,'这条指导仅发给原来源核验分配。');await click(w,'#demo-replace');await click(w,'#send-button');await closeToast(w)}},
  {file:'12-draft-router.png',label:'草稿隔离 · 返回 Router',level:'L0',feature:'draft-home',action:w=>draftTour(w,'home')},
  {file:'13-draft-worker-a.png',label:'草稿隔离 · 返回 Worker A',level:'L2',feature:'draft-a',action:w=>draftTour(w,'a')},
  {file:'14-draft-worker-b.png',label:'草稿隔离 · Worker B',level:'L2',feature:'draft-b',theme:'dark',action:w=>draftTour(w,'b')},
  {file:'15-qq-coverage.png',label:'QQ 来源 · 仅 @ 与全量样本、去重',level:'source',feature:'qq',action:async w=>{await click(w,'#nav-connections');await panel(w,'sources')}},
  {file:'16-qq-gaps.png',label:'QQ 来源 · 未验证/断开、缺口与群发禁用',level:'source',feature:'qq-gaps',action:async w=>{await click(w,'#nav-connections');await scrollMain(w)}},
  {file:'17-advisor-independent.png',label:'设计复核 · 独立意见与 Router 回应',level:'advisor',feature:'advisor',action:async w=>{await click(w,'#design-review')}},
  {file:'18-advisor-compare.png',label:'设计复核 · 对照、分歧与无执行权限',level:'advisor',feature:'advisor-permissions',action:async w=>{await click(w,'#design-review');await scrollMain(w)}},
  {file:'19-long-collapsed.png',label:'长消息换行 · 40px 收起栏 · 模拟回执',level:'L0',feature:'long-collapsed',action:async w=>{await send(w,'这是一段用于验证中文长消息换行的内容。请保留来源、版本和不确定性，不把模拟回执当成执行结果。'.repeat(12));await closeToast(w);await click(w,'.chrome-btn[aria-label="收起右侧面板"]');await scrollMain(w)}},
  {file:'20-revised-candidate.png',label:'立即修订后旧候选发布拒绝；要求未采用',level:'L2',feature:'revision',action:async w=>{await work(w,105);await worker(w,'W-105-write');await send(w,'修订：引用必须绑定不可变版本。','steer');await closeToast(w);await panel(w,'run');await click(w,'#demo-old-candidate');await scrollMain(w,false)}},
  {file:'21-evidence.png',label:'L1 候选失败与证据定位',level:'L1',task:104,state:'candidate_check_failed',panel:'evidence'},
  {file:'22-review-wide.png',label:'L1 人工审阅 · 460px 右栏',level:'L1',task:105,state:'pending_review',panel:'review',width:460},
  {file:'23-old-worker-readonly.png',label:'旧 Worker 只读详情 · 禁止发送',level:'L2',feature:'readonly',action:async w=>{await normalWorker(w);await panel(w,'run');await click(w,'#demo-replace');await click(w,'#view-old-readonly')}},
  {file:'24-continuity.png',label:'事项连续 · 多次 compact / 恢复仅在诊断出现',level:'L1',task:101,panel:'run',feature:'continuity',action:async w=>{await click(w,'#demo-advance');await click(w,'#demo-advance')}},
  {file:'25-attention.png',label:'混合待处理 · 回答/审阅/UNKNOWN/QQ',level:'L0',feature:'attention',action:async w=>{await click(w,'#nav-attention');await panel(w,'decisions')}},
  {file:'26-about-target.png',label:'L0 关于事项 · 明确归属标签',level:'L0',feature:'about',action:async w=>{await evaluate(w,`(() => {const e=document.querySelector('#about-work');e.value='W-101';e.dispatchEvent(new Event('change',{bubbles:true}))})()`);await delay(180);await type(w,'只讨论研究方案的证据范围，先不执行。')}},
]
export async function runCapture() {
  const outDir=path.resolve('artifacts/screenshots-g0.2');await fs.mkdir(outDir,{recursive:true})
  const results: Array<Record<string,unknown>>=[]
  for(const s of scenarios){
    const params=new URLSearchParams({theme:s.theme??'light'})
    if(s.task)params.set('demoTask',`T-${s.task}`)
    if(s.panel)params.set('panelTab',s.panel)
    if(s.width)params.set('panelWidth',String(s.width))
    const w=await openLab(params.toString())
    try{
      if(s.action)await s.action(w)
      await evaluate(w,'document.fonts.ready.then(()=>true)');await delay(250)
      const dom=await evaluate(w,`(() => ({title:document.querySelector('.task-heading')?.innerText,target:document.querySelector('.target-chip')?.innerText,level:document.querySelector('.app-viewport')?.dataset.level,panelTab:document.querySelector('[role="tab"][aria-selected="true"]')?.dataset.panelTab??'collapsed',panelWidth:document.querySelector('.shell-right-column').getBoundingClientRect().width,overflow:document.documentElement.scrollWidth>innerWidth}))()`)
      const image=await w.webContents.capturePage();const analysis=analyze(image);const png=image.toPNG()
      if(analysis.luminanceStdDev<2)throw new Error('Blank screenshot')
      await fs.writeFile(path.join(outDir,s.file),png)
      results.push({file:s.file,label:s.label,level:s.level,theme:s.theme??'light',state:s.state??null,feature:s.feature??null,dom,...analysis,bytes:png.length,sha256:crypto.createHash('sha256').update(png).digest('hex')})
      console.log(`[capture] ${s.file} ${analysis.width}x${analysis.height}`)
    }finally{if(!w.isDestroyed())w.destroy()}
  }
  await fs.writeFile(path.join(outDir,'manifest.json'),JSON.stringify({planId:'gui-g0-2',generatedAt:new Date().toISOString(),capturedBy:'electron webContents.capturePage (real renderer)',electron:process.versions.electron,chrome:process.versions.chrome,contentSize:'1440x900 DIP',screenshots:results},null,2)+'\n')
  console.log(`[capture] ${results.length} screenshots saved`)
}
