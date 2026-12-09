/**
 * discussion-plaza 的「点名」解析（纯逻辑，不碰 Cordis）。
 *
 * 发言正文里写 `@工作区`（例如 `@taikoo-ai-platform`）或显式给 `wake: [...]`，
 * 就点名了参与者。只有被点名的参与者会被唤醒；没点名就只留在广场里等下一次
 * 拉取（人看左下角角标）。这样默认安静，需要对方回应时才付出一个模型 turn。
 *
 * 匹配顺序：参与者 key（工作区/sessionId）→ 工作区名 → 显示名。token 后面必须是
 * 空白/常见标点/结尾，避免 `@alpha` 误中 `@alphabet`。
 */
import { MAX_PARTICIPANTS, participantKey } from './protocol.js'

/** 一次发言最多唤醒多少人，防止一条消息把全组拉起来。 */
export const MAX_WAKE_TARGETS = 8

/** 正则转义。 */
export function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 提及 token 之后允许的边界：**后面不能还是名字字符**。
 *
 * 用「黑名单」而不是「标点白名单」是 2026-11-23 的修复：白名单
 * `(?=$|[\s，,。…])` 会把 `@taikoo-saas请看`（中文紧跟、没有空格）判成没点名，
 * 而模型写中文时经常不带空格——这种静默失效比误唤醒更糟。
 *
 * 排除 `[A-Za-z0-9_-/]` 仍然保证：
 *   - `@alpha` 不误中 `@alphabet` / `@alphax`（ASCII 名字字符）；
 *   - `@beta` 不误中 `@beta/s-b` 里的前缀（`/` 是 key 分隔符）。
 * 中文字符、标点、空白、行尾都算边界。
 */
const MENTION_BOUNDARY = '(?![A-Za-z0-9_\\-/])'

/**
 * 正文里有没有 `@token`（带边界）。
 * @param body - 发言正文。
 * @param token - 工作区 / key / 名称。
 */
export function hasMention(body, token) {
  if (typeof body !== 'string' || typeof token !== 'string' || token.length === 0) return false
  return new RegExp(`@${escapeRegExp(token)}${MENTION_BOUNDARY}`).test(body)
}

/**
 * 解析被点名的参与者。
 *
 * - 显式 `wake` 数组存在时只按它解析（`wake: []` 表示明确不唤醒）；
 * - 否则按正文里的 `@工作区` / `@key` / `@名称` 解析；
 * - 永远排除发送者自己；
 * - 结果按参与者顺序去重，带 `via`（`explicit` / `mention`）。
 *
 * @param group - 讨论组（用其 participants）。
 * @param body - 发言正文。
 * @param sender - 发送者身份（含 key）。
 * @param explicit - 显式 wake 列表（可选）。
 * @returns `[{ participant, via }]`
 */
export function resolveWakeTargets(group, body, sender, explicit) {
  const participants = Array.isArray(group?.participants) ? group.participants : []
  const senderKey = typeof sender === 'string' ? sender : participantKey(sender)
  const chosen = new Map()
  const add = (participant, via) => {
    if (participant.key === senderKey || chosen.has(participant.key)) return
    chosen.set(participant.key, { participant, via })
  }

  if (Array.isArray(explicit)) {
    for (const raw of explicit) {
      const value = String(raw ?? '').trim().replace(/^@/, '')
      if (value.length === 0) continue
      for (const participant of participants) {
        if (participant.key === value || participant.workspace === value || participant.name === value) {
          add(participant, 'explicit')
        }
      }
    }
    return [...chosen.values()]
  }

  for (const participant of participants) {
    if (participant.key === senderKey) continue
    for (const token of [participant.key, participant.workspace, participant.name]) {
      if (token.length === 0) continue
      if (hasMention(body, token)) {
        add(participant, 'mention')
        break
      }
    }
  }
  return [...chosen.values()]
}

/** 唤醒结果 / 提及对象的对外形状（工具输出 schema 与 render 共用）。 */
export function presentWakeTarget(participant) {
  return {
    key: participant.key,
    workspace: participant.workspace,
    name: participant.name,
  }
}

/** 参与者列表里最多能点名多少人（导出给文档与测试）。 */
export const MAX_WAKE_PARTICIPANTS = MAX_PARTICIPANTS


/**
 * 正文里出现的 `@token`（去重、保序）。
 *
 * 只认工作区/参与者可能使用的字符集（`[A-Za-z0-9_-]` 加 key 的 `/`），避免把
 * 邮箱、代码里的 `@` 误当成点名。
 * @param body - 发言正文。
 * @returns token 列表（不含 `@`）。
 */
export function extractMentionTokens(body) {
  if (typeof body !== 'string') return []
  const tokens = []
  const seen = new Set()
  const pattern = /(?<![A-Za-z0-9._%+-])@([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)/g
  let match
  while ((match = pattern.exec(body)) !== null) {
    const token = match[1]
    if (seen.has(token)) continue
    seen.add(token)
    tokens.push(token)
  }
  return tokens
}

/** 两个字符串的编辑距离（用于「你是不是要 @xxx」）。 */
function editDistance(left, right) {
  const rows = left.length + 1
  const cols = right.length + 1
  let previous = Array.from({ length: cols }, (_, index) => index)
  for (let row = 1; row < rows; row += 1) {
    const current = [row]
    for (let col = 1; col < cols; col += 1) {
      const cost = left[row - 1] === right[col - 1] ? 0 : 1
      current[col] = Math.min(previous[col] + 1, current[col - 1] + 1, previous[col - 1] + cost)
    }
    previous = current
  }
  return previous[cols - 1]
}

/**
 * 给一个没匹配上的 `@token` 找最接近的参与者 token。
 *
 * 只在编辑距离足够小时猜（阈值随 token 长度放宽），避免把完全无关的拼写
 * 硬说成「你是不是要 @某工作区」。
 * @param token - 正文里的 token。
 * @param group - 讨论组（用其 participants）。
 * @returns 建议的 token，或 undefined。
 */
export function suggestMention(token, group) {
  const candidates = []
  for (const participant of Array.isArray(group?.participants) ? group.participants : []) {
    for (const value of [participant.workspace, participant.key, participant.name]) {
      if (typeof value === 'string' && value.length > 0) candidates.push(value)
    }
  }
  let best
  let bestDistance = Number.POSITIVE_INFINITY
  for (const candidate of candidates) {
    const distance = editDistance(token.toLowerCase(), candidate.toLowerCase())
    if (distance < bestDistance) {
      bestDistance = distance
      best = candidate
    }
  }
  const limit = Math.max(2, Math.floor(token.length / 4))
  return best !== undefined && bestDistance <= limit ? best : undefined
}

/**
 * 校验正文里的 `@` 提及，供 append 回执提示「写了 @ 但没人能被叫醒」。
 *
 * 与 `resolveWakeTargets` 用同一套 `hasMention` 边界：解析器能命中的人这里不
 * 会误报；只有「一个都没命中」时才输出未匹配 token，并给最接近的建议名。
 * 邮箱/代码里的 `@` 由提取正则排除。
 * @param group - 讨论组（用其 participants）。
 * @param body - 发言正文。
 * @param sender - 发送者身份（含 key）。
 * @returns `{ tokens, unmatched: [{ token, suggestion? }], self: string[] }`。
 */
export function analyzeMentions(group, body, sender) {
  const participants = Array.isArray(group?.participants) ? group.participants : []
  const senderKey = typeof sender === 'string' ? sender : participantKey(sender)
  const tokens = extractMentionTokens(body)
  if (tokens.length === 0) return { tokens, unmatched: [], self: [] }

  const matched = participants.filter((participant) => (
    [participant.key, participant.workspace, participant.name]
      .some((value) => typeof value === 'string' && value.length > 0 && hasMention(body, value))
  ))
  if (matched.length === 0) {
    return {
      tokens,
      unmatched: tokens.map((token) => {
        const suggestion = suggestMention(token, group)
        return { token, ...(suggestion === undefined ? {} : { suggestion }) }
      }),
      self: [],
    }
  }
  if (!matched.every((participant) => participant.key === senderKey)) {
    return { tokens, unmatched: [], self: [] }
  }
  // 只 @ 了自己：把命中自己的 token 标出来（按已知 token 归类，避免把同句的
  // 其它 @ 误算成 self）。
  const self = tokens.filter((token) => matched.some((participant) => (
    [participant.key, participant.workspace, participant.name]
      .some((value) => typeof value === 'string' && value.length > 0 && value.toLowerCase().startsWith(token.toLowerCase()))
  )))
  return { tokens, unmatched: [], self }
}
