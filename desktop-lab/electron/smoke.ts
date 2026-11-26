import fs from 'node:fs/promises'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import { delay } from './renderer-ready'
import { click, closeToast, evaluate, key, openLab, panel, send, type, wait, work, worker } from './ui-driver'

export async function runSmoke() {
  const checks: Array<{ name: string; ok: boolean; detail?: string }> = []
  const check = (name: string, ok: boolean, detail?: string) => { checks.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`) }
  const verify = async (win: BrowserWindow, name: string, expression: string) => check(name, !!await evaluate(win, expression))
  const windows: BrowserWindow[] = []
  const open = async (q = '') => { const w = await openLab(q); windows.push(w); return w }
  try {
    const win = await open()
    await verify(win, 'UI-01 default Router, no selected Task', `document.querySelector('.task-heading').innerText==='协调者' && !document.querySelector('.task-row[aria-selected="true"]')`)
    await verify(win, 'UI-01 explicit Router target chip', `document.querySelector('.target-chip').innerText==='交给协调者'`)
    await send(win, '先讨论研究路径，不创建任务。')
    await verify(win, 'UI-01 discussion adds only one message and no Task/Session row', `document.querySelectorAll('.task-row').length===6 && document.querySelectorAll('.lab-message').length===1 && !document.querySelector('.sidebar').innerText.includes('Session')`)
    await verify(win, 'Router receipt echoes target and clientRequestId; simulated only', `document.querySelector('.toast').innerText.includes('协调者') && document.querySelector('.toast').innerText.includes('g02-') && document.querySelector('.toast').innerText.includes('模拟受理')`)
    await closeToast(win)
    await type(win, 'Router 独立草稿')
    await work(win, 101)
    await verify(win, 'UI-03 L1 draft starts empty, explicit about-target', `document.querySelector('#composer-input').value==='' && document.querySelector('.target-chip').innerText.includes('关于：研究方案')`)
    await type(win, '研究方案 L1 草稿')
    await worker(win, 'W-101-source'); await type(win, '来源 A 独立草稿'); await click(win, '[data-mode="next_turn"]')
    await click(win, '#breadcrumb-work'); await worker(win, 'W-101-write')
    await verify(win, 'UI-03 Worker B does not receive A draft', `document.querySelector('#composer-input').value==='' && document.querySelector('.target-chip').innerText.includes('对比撰写 Worker')`)
    await type(win, '撰写 B 独立草稿'); await click(win, '#nav-home')
    await verify(win, 'UI-03 returning home restores Router draft', `document.querySelector('#composer-input').value==='Router 独立草稿' && document.querySelector('.target-chip').innerText==='交给协调者'`)
    await work(win, 101)
    await verify(win, 'UI-03 returning L1 restores its independent draft', `document.querySelector('#composer-input').value==='研究方案 L1 草稿'`)
    await worker(win, 'W-101-source')
    await verify(win, 'UI-03 returning A restores text and mode', `document.querySelector('#composer-input').value==='来源 A 独立草稿' && document.querySelector('[data-mode="next_turn"]').getAttribute('aria-checked')==='true'`)
    await click(win, '#send-button'); await wait(win, `Boolean(document.querySelector('.toast'))`)
    await verify(win, 'UI-03 send receipt is bound to A, not selection', `document.querySelector('.toast').innerText.includes('来源核验 Worker') && document.querySelector('.toast').innerText.includes('asg-W-101-source-1')`)
    await click(win, '#breadcrumb-work'); await worker(win, 'W-101-write')
    await verify(win, 'UI-03 sending A never clears B', `document.querySelector('#composer-input').value==='撰写 B 独立草稿' && document.querySelectorAll('.lab-message').length===0`)
    await click(win, '#nav-home'); await closeToast(win)
    await evaluate(win, `(() => { const e=document.querySelector('#about-work'); e.value='W-101'; e.dispatchEvent(new Event('change',{bubbles:true})) })()`); await delay(140)
    await verify(win, 'L0 about chip preserves attribution and has separate draft from L1', `document.querySelector('.target-chip').innerText.includes('关于：研究方案') && document.querySelector('#composer-input').value===''`)
    await type(win, 'L0 关于研究的草稿'); await click(win, '[aria-label="清除关于事项"]')
    await verify(win, 'removing about chip restores global Router draft', `document.querySelector('#composer-input').value==='Router 独立草稿'`)

    await work(win, 101); await panel(win, 'run'); await click(win, '#demo-advance'); await click(win, '#demo-advance')
    await verify(win, 'UI-02 three execution histories, stable work and requirements', `document.querySelectorAll('.history-entry').length===6 && document.querySelector('.task-heading').innerText==='研究方案' && document.querySelector('.requirement-list').innerText.includes('单写者') && document.querySelectorAll('.task-row').length===6`)
    await verify(win, 'UI-02 Session only in diagnostics', `!document.querySelector('.shell-center').innerText.includes('Session') && !document.querySelector('.sidebar').innerText.includes('Session') && document.querySelector('.shell-right').innerText.includes('Session')`)
    await worker(win, 'W-101-source'); await panel(win, 'run'); await type(win, '旧目标的指导不得转发给新分配'); await click(win, '#demo-replace')
    const originalKey = await evaluate<string>(win, `document.querySelector('.target-chip').dataset.draftKey`)
    await click(win, '#send-button'); await wait(win, `document.body.innerText.includes('E_TARGET_STALE')`)
    await verify(win, 'UI-04 stale target returns conflict, keeps draft and original ref', `document.querySelector('.target-chip').dataset.draftKey===${JSON.stringify(originalKey)} && document.querySelector('#composer-input').value==='旧目标的指导不得转发给新分配' && document.querySelectorAll('.lab-message').length===1`)
    await click(win, '#view-old-readonly')
    await verify(win, 'UI-04 old Worker read-only cannot send', `document.querySelector('#composer-input').disabled && document.querySelector('#send-button').disabled`)
    await click(win, '#refresh-target')
    await verify(win, 'UI-04 explicit refresh opens new target without copying or sending old draft', `document.querySelector('.target-chip').dataset.draftKey!==${JSON.stringify(originalKey)} && document.querySelector('#composer-input').value==='' && document.querySelectorAll('.lab-message').length===0`)

    await work(win, 105); await worker(win, 'W-105-write'); await send(win, '修订：所有来源必须冻结到版本。', 'steer')
    await panel(win, 'run'); await click(win, '#demo-old-candidate')
    await verify(win, 'UI-05 new requirements not adopted; old publication rejected', `document.querySelector('.candidate-gate').innerText.includes('E_CANDIDATE_STALE') && document.querySelector('.timeline-content').innerText.includes('新要求尚未采用')`)
    await click(win, '#breadcrumb-work'); await panel(win, 'review')
    await verify(win, 'UI-05 old review cannot apply to revised requirements', `!document.querySelector('#review-submit') && document.querySelector('.panel-body').innerText.includes('没有可填写')`)

    const states = ['运行中','等待回答','UNKNOWN','候选检查失败','待人工审阅','已采纳']
    for (let i=101; i<=106; i++) {
      const w = await open(`demoTask=T-${i}`)
      await verify(w, `L1 ${i} state visible`, `document.querySelector('.task-heading-line .task-state').innerText.includes(${JSON.stringify(states[i-101])})`)
      await verify(w, `L1 ${i} six items, visible target and IME hint`, `document.querySelectorAll('.task-row').length===6 && document.querySelector('.target-chip').innerText.includes('协调者') && document.querySelector('.composer-hint').getBoundingClientRect().height>0`)
      await verify(w, `L1 ${i} adoption stays disabled`, `[...document.querySelectorAll('button')].filter(b=>b.innerText.includes('采纳此版本')).every(b=>b.disabled)`)
      if (i===103) { await panel(w,'run'); await verify(w,'UNKNOWN has two blockers; resume disabled',`document.querySelectorAll('.blocker-row').length===2 && document.querySelector('[data-task-action="resume"]').disabled`) }
      if (i===104) { await verify(w,'failed candidate keeps two failed checks',`document.querySelectorAll('.check-row[data-state="failed"]').length===2`); await panel(w,'evidence'); await verify(w,'failed evidence locator visible',`document.querySelectorAll('.evidence-row').length===3 && !!document.querySelector('[data-status="missing"]')`) }
      if (i===106) { await panel(w,'run'); await verify(w,'adopted work keeps three closing blockers',`document.querySelectorAll('.blocker-row').length===3`) }
      const workerId = await evaluate<string>(w, `document.querySelector('[data-worker]').dataset.worker`)
      await worker(w, workerId)
      await verify(w, `L2 ${i} keeps state and Worker target`, `document.querySelector('.task-heading-line .task-state').innerText.includes(${JSON.stringify(states[i-101])}) && document.querySelector('.target-chip').dataset.targetKind==='worker'`)
      if(i===102) { await verify(w,'waiting Worker has mandatory question',`document.querySelectorAll('.question-option').length===3 && document.querySelector('#question-submit').disabled`); await click(w,'.question-option'); await click(w,'#question-submit'); await wait(w,`document.querySelector('.task-heading-line .task-state').innerText.includes('运行中')`); await verify(w,'answer is mock, not adoption',`document.querySelector('.toast').innerText.includes('模拟受理') && document.querySelector('.toast').innerText.includes('DEMO_ANSWER_REGISTERED')`) }
      w.destroy()
    }
    const reviewWin = await open('demoTask=T-105&panelTab=review&panelWidth=460')
    await verify(reviewWin,'review requires all three rubric entries',`document.querySelectorAll('.rubric-item').length===3 && document.querySelector('#review-submit').disabled`)
    await evaluate(reviewWin,`document.querySelectorAll('.rubric-item').forEach(e=>e.querySelector('.rubric-choices button').click())`); await delay(100); await click(reviewWin,'#review-submit')
    await verify(reviewWin,'review submission never enables adoption',`document.querySelector('.panel-body').innerText.includes('审阅已提交') && [...document.querySelectorAll('button')].find(b=>b.innerText==='采纳此版本').disabled`)
    reviewWin.destroy()

    await work(win,101); await worker(win,'W-101-source'); await send(win,'暂停来源核验，保留外部 Job 状态未知。','pause_worker')
    await verify(win,'pause Worker receipt distinct and targeted',`document.querySelector('.toast').innerText.includes('暂停该 Worker') && document.querySelector('.toast').innerText.includes('来源核验 Worker')`)
    await click(win,'#breadcrumb-work'); await click(win,'[data-task-action="pause"]')
    await verify(win,'pause Task receipt distinct',`document.querySelector('.toast').innerText.includes('暂停 Task') && document.querySelector('.toast').innerText.includes('Task · 研究方案')`)
    await click(win,'[data-task-action="cancel"]')
    await verify(win,'cancel Task receipt distinct',`document.querySelector('.toast').innerText.includes('取消 Task') && document.querySelector('.toast').innerText.includes('g02-')`)
    await click(win,'#nav-attention'); await verify(win,'mixed attention inbox has answer/review/UNKNOWN/QQ',`document.querySelectorAll('[data-attention]').length===4`)
    await click(win,'[data-attention="qq"]')
    await verify(win,'QQ four capability states and two deduplicated events',`document.querySelectorAll('[data-capability]').length===4 && document.querySelectorAll('[data-event-id]').length===2 && document.querySelector('[data-capability="mention"]').innerText.includes('未观察全群') && document.body.innerText.includes('已去重')`)
    await verify(win,'QQ gaps and output restrictions visible',`document.body.innerText.includes('09:10–09:24') && document.body.innerText.includes('群发禁用') && [...document.querySelectorAll('button')].find(b=>b.innerText.includes('发送群消息')).disabled`)
    await click(win,'#nav-home'); await click(win,'#design-review')
    await verify(win,'advisor independent/compare/findings/Router responses/disagreements',`['independent','compare','未解决分歧','证据不足','不 fork Router','采纳','反驳','待实验','需用户选择'].every(s=>document.querySelector('.consultation-view').innerText.includes(s))`)
    await verify(win,'advisor has no execution/budget/QQ/acceptance permission',`document.querySelectorAll('.advisor-permissions button:disabled').length===6`)
    const cid = await evaluate<string>(win,`document.querySelector('.consultation-view .section-kicker').innerText`)
    await click(win,'#nav-home'); await click(win,'#design-review')
    await verify(win,'advisor second consultation has independent ID',`document.querySelector('.consultation-view .section-kicker').innerText!==${JSON.stringify(cid)}`)
    await click(win,'#nav-home'); await closeToast(win); await type(win,'中文输入组合测试')
    await evaluate(win,`document.querySelector('#composer-input').dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))`)
    await key(win,'Enter',{isComposing:true,keyCode:229})
    await verify(win,'IME Enter does not send',`document.querySelector('#composer-input').value==='中文输入组合测试' && !document.querySelector('.toast')`)
    await evaluate(win,`document.querySelector('#composer-input').dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}))`)
    await key(win,'Enter'); await wait(win,`Boolean(document.querySelector('.toast'))`)
    await verify(win,'Enter after composition sends and clears correct draft',`document.querySelector('#composer-input').value==='' && document.querySelector('.toast').innerText.includes('模拟受理')`)
    await closeToast(win); await type(win,'换行不发送'); await key(win,'Enter',{shiftKey:true})
    await verify(win,'Shift+Enter preserves draft and does not send',`document.querySelector('#composer-input').value==='换行不发送' && !document.querySelector('.toast')`)
    win.focus(); win.webContents.focus()
    await evaluate(win,`document.querySelector('#composer-input').focus()`)
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Enter',modifiers:['shift']})
    win.webContents.sendInputEvent({type:'char',keyCode:'\r',modifiers:['shift']})
    win.webContents.sendInputEvent({type:'keyUp',keyCode:'Enter',modifiers:['shift']})
    await delay(120)
    const nativeInput = await evaluate<{value:string;toast:boolean}>(win,`({value:document.querySelector('#composer-input').value,toast:!!document.querySelector('.toast')})`)
    check('native Electron Shift+Enter inserts newline',nativeInput.value.includes('\n')&&!nativeInput.toast,JSON.stringify(nativeInput))
    await verify(win,'target chip aligns with composer and never overlays scroll viewport',`(() => { const chip=document.querySelector('.target-line').getBoundingClientRect(), box=document.querySelector('.composer-shell').getBoundingClientRect(), view=document.querySelector('.timeline-viewport').getBoundingClientRect(); return Math.abs(chip.left-box.left)<2 && view.bottom<=chip.top+1 })()`)
    await send(win, '长消息换行与标识符_'.repeat(140)); await closeToast(win)
    await verify(win,'long message wraps without horizontal overflow',`document.documentElement.scrollWidth<=innerWidth && [...document.querySelectorAll('.timeline-user-bubble')].every(e=>e.scrollWidth<=e.clientWidth+1)`)
    await click(win,'.chrome-btn[aria-label="切换到深色主题"]')
    await verify(win,'dark theme actual DOM',`document.documentElement.dataset.theme==='dark'`)
    await click(win,'.chrome-btn[aria-label="切换到浅色主题"]'); await panel(win,'sources')
    await verify(win,'L0 panel changes content',`document.querySelector('.panel-body').innerText.includes('未观察全群')`)
    await evaluate(win,`document.querySelector('#panel-resize').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,clientX:1152,clientY:200}))`); await delay(80)
    await evaluate(win,`window.dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:800,clientY:200})); window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}))`); await delay(80)
    await verify(win,'panel drag clamps to 560px',`Math.round(document.querySelector('.shell-right').getBoundingClientRect().width)===560`)
    await click(win,'.chrome-btn[aria-label="收起右侧面板"]')
    await verify(win,'panel collapse is 40px rail',`Math.round(document.querySelector('.panel-rail').getBoundingClientRect().width)===40`)
    await click(win,'.panel-rail-btn'); await verify(win,'rail restores panel tabs',`!!document.querySelector('.panel-tabs')`)
    await evaluate(win,`window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true,cancelable:true}))`)
    await verify(win,'Ctrl+K focuses search',`document.activeElement.getAttribute('aria-label')==='搜索工作事项'`)
    await evaluate(win,`window.dispatchEvent(new KeyboardEvent('keydown',{key:'2',altKey:true,bubbles:true,cancelable:true}))`); await delay(80)
    await verify(win,'Alt+2 focuses current target composer',`document.activeElement.id==='composer-input'`)
    await verify(win,'renderer has no Node or process access',`typeof window.require==='undefined' && typeof window.process==='undefined'`)
  } catch (error) { check('DOM scenario completed',false,error instanceof Error ? error.stack : String(error)) }
  finally { windows.forEach(w=>{ if(!w.isDestroyed())w.destroy() }) }
  const report = { planId:'gui-g0-2', ok:checks.every(c=>c.ok), generatedAt:new Date().toISOString(), electron:process.versions.electron, chrome:process.versions.chrome, note:'Actual Electron renderer DOM interactions. All business data/receipts are in-memory mock.', checks }
  const reportPath = process.env.SAP_LAB_SMOKE_REPORT ?? 'artifacts/smoke-report.json'
  await fs.mkdir(path.dirname(path.resolve(reportPath)), { recursive: true })
  await fs.writeFile(path.resolve(reportPath),JSON.stringify(report,null,2)+'\n')
  console.log(`[smoke] ${checks.filter(c=>c.ok).length}/${checks.length} passed`)
  if(!report.ok)throw new Error(`G0.2 smoke checks failed; see ${reportPath}`)
}
