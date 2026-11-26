import type { ConnectionView, ConsultationView } from './types'
import { SPACE_ID } from './types'

export const WORK_NAMES = ['研究方案', '来源版本确认', '历史执行对账', '证据修补', '方案人工复核', '成果收尾']
export const ROLES = [
  { key: 'source', name: '来源核验 Worker', responsibility: '核对固定版本来源与证据定位，保留不确定项。' },
  { key: 'write', name: '对比撰写 Worker', responsibility: '对照必需需求撰写方案，不把推断表述为已验证。' },
  { key: 'finish', name: '收尾检查 Worker', responsibility: '核对在途 Job、未采用输入与关闭阻塞。' },
]
const inbound = [
  { eventId: 'qq-event-01', connectionId: 'qq-mention', kind: 'mention' as const, text: '@协调者 请确认方案延期是否影响当前交付。', suggestion: '工作建议：确认期限变化；尚未修改事项', workId: 'W-101' },
  { eventId: 'qq-event-02', connectionId: 'qq-full', kind: 'full' as const, text: '来源表还有一处版本待确认，先保留未知。', suggestion: '建议关联：来源版本确认；等待负责人确认', workId: 'W-102' },
  { eventId: 'qq-event-01', connectionId: 'qq-mention', kind: 'mention' as const, text: '@协调者 请确认方案延期是否影响当前交付。', suggestion: '工作建议：确认期限变化；尚未修改事项', workId: 'W-101' },
]
export function connectionFixtures(): ConnectionView[] {
  return [
    { id: 'qq-mention', name: '项目讨论群', capability: 'mention' as const, label: '仅 @', coverage: '仅收到 @ 与绑定私聊；未观察全群', gap: '09:10–09:24 断线；历史补拉未知，存在缺口' },
    { id: 'qq-full', name: '资料协作群', capability: 'full_verified' as const, label: '全量群消息已验证', coverage: '仅此 mock 样本窗口 09:30–10:00；不代表完整群史', gap: '09:00 以前未采集；历史补拉未知' },
    { id: 'qq-claimed', name: '候选连接', capability: 'claimed' as const, label: '配置声称支持但未验证', coverage: '尚无接收样本；覆盖未知', gap: '未验证，不能估算缺失范围' },
    { id: 'qq-off', name: '离线连接', capability: 'disconnected' as const, label: '未知/断开', coverage: '未连接；接收能力未知', gap: '最后在线时间未知' },
  ].map((c, i) => {
    const events: ConnectionView['events'] = []
    for (const event of inbound.filter(e => e.connectionId === c.id)) {
      const previous = events.find(e => e.eventId === event.eventId)
      if (previous) previous.duplicates++
      else events.push({ ...event, duplicates: 0 })
    }
    return { ...c, botId: `mock-bot-00${i + 1}`, spaceId: SPACE_ID,
      bindings: [`mock-group-${i + 1}`, ...(i === 0 ? ['mock-private-owner'] : [])],
      lastEvent: events.at(-1)?.eventId ?? '未知 / 无成功事件', speechRule: '仅桌面展示；群发禁用，未授予执行权', budget: '模拟发布预算 0；未预约模型费用', events }
  })
}
export function consultationFixture(id: string, decisionRef: string): ConsultationView {
  return {
    consultationId: id, decisionRef, sessionLabel: `新 Session / 不 fork Router · mock-session-${id}`, simulated: true,
    independent: [
      { id: 'F1', finding: '证据不足/待验证：两模型一致不能证明来源完整或减少幻觉。', evidence: '没有独立实验结果；参考仅为手写夹具', response: '待实验', reason: '冻结样本与预算，再比较错误检出率；本轮未运行模型。' },
      { id: 'F2', finding: 'Worker 替换时应锁定原发送目标并拒绝陈旧输入。', evidence: '交互方案 UI-04', response: '采纳', reason: '以 assignmentRef + version 校验；刷新后由用户重发。' },
      { id: 'F3', finding: '建议把暂停 Worker 等同于取消整个事项。', evidence: '意见提案，无执行授权', response: '反驳', reason: '暂停 Worker、暂停 Task、取消 Task 作用范围不同，必须分开。' },
      { id: 'F4', finding: '是否扩大来源采集范围尚无用户决定。', evidence: 'QQ 仅 @ 样本不能代表全群', response: '需用户选择', reason: '保留来源覆盖提示；顾问意见不能扩大权限。' },
    ],
    compare: 'Router 摘要：保留持续工作台和逐层探索；接受目标锁定；暂缓全量来源与有效性结论。对照不覆盖 independent 阶段意见。',
    unresolved: ['来源范围是否扩大，仍待用户决定。', '顾问能否降低错误率，证据不足，待实验。'],
    prohibited: ['执行 Job', '修改 Task', '调整预算', '更改验收', '发送 QQ', '签署 Acceptance'],
  }
}
