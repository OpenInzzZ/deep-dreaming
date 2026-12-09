/**
 * todo-board 的存储层。
 *
 * 这个补丁存在的理由：`taikoo-saas` 用仓库根目录的 `TODO.md` / `DONE.md`
 * 维护待办与已办，`zky_doc/功能分支整理.md` 维护三方交付物，形态都很好，
 * 但**清单跟着仓库走**——换一个项目就是另一份清单，跨项目的「我到底还有哪些
 * 事没做」无处可查。
 *
 * 所以权威数据搬到一个用户级数据库 `$DSH_HOME/todo-board/board.db`
 * （SQLite，`node:sqlite`；见 `lib/sqlite.js`）：每条事项带 `project` 字段，
 * 工作区只是它的一个标签，不再是它的容器。旧的 `board.json` 是首次启动的迁移
 * 导入源，之后只在 `workboard_export json:true` 时作为显式导出生成。
 * Markdown 退化成**只读镜像**（`TODO.md` / `DONE.md` / `功能分支整理.md`），
 * 由 `lib/markdown.js` 从库里的清单生成，格式沿用 taikoo-saas 的既有约定，
 * 用户仍然可以直接读、直接 diff、直接贴进任何仓库。
 *
 * 这一层只做纯逻辑 + 存储编排，不碰 Cordis：工具、路由、设置页都调用它，
 * 测试也可以脱离宿主运行时直接驱动（见 `tests/core.test.mjs`）。
 */
import { existsSync } from 'node:fs'
import { link, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  BOARD_DB_FILE,
  backupBoardJson,
  openDatabase,
  readMeta,
  readRows,
  writeBoardJson,
  writeMeta,
  writeRows,
} from './sqlite.js'

/** 原子写文本的实现已挪到 `fs-utils.js`；这里重新导出，保住调用方的导入路径。 */
export { writeTextAtomic } from './fs-utils.js'

/** board.json 的结构版本；将来改结构时靠它做迁移。 */
export const BOARD_VERSION = 1

/** 三种清单种类：待办 / 已办 / 功能分支整理。 */
export const KINDS = ['todo', 'done', 'branch']

/** taikoo-saas `TODO.md` 的固定小节顺序（`**背景**` … `**关联**`）。 */
export const TODO_SECTIONS = ['背景', '现状', '方案', '已实现', '待验证', '待确认', '遗留', '关联']

/** taikoo-saas `DONE.md` 的固定小节顺序。 */
export const DONE_SECTIONS = ['根因', '实现', '验证', '遗留', '关联']

/**
 * `zk_doc/功能分支整理.md` 的固定小节顺序。
 *
 * 该文档顶部的硬性规则要求子标题**只用**这一组且按此顺序，`实现`/`已实现`
 * 之类的同义变体是禁止的——所以渲染时严格按这个数组，未知小节排在最后。
 */
export const BRANCH_SECTIONS = ['背景', '根因', '分支', 'SQL', 'Nacos', '验证', '上线前置', '遗留', '关联']

/** 功能分支条目的三个硬交付物标记（标题后缀 `（有DDL，有SQL，无Nacos）`）。 */
export const BRANCH_FLAGS = ['ddl', 'sql', 'nacos']

/** 每种清单的默认状态标记。 */
export const DEFAULT_STATUS = { todo: 'TODO', done: '✅', branch: '' }

/**
 * 某一种清单的小节渲染顺序。
 * @param kind - `todo` / `done` / `branch`。
 * @returns 有序小节名数组；未知 kind 退化成 TODO 的顺序。
 */
export function sectionOrder(kind) {
  if (kind === 'done') return DONE_SECTIONS
  if (kind === 'branch') return BRANCH_SECTIONS
  return TODO_SECTIONS
}

/**
 * 解析 DSH 用户目录：环境变量优先，其次 `~/.dsh`。
 * 与 `session-cleanup` 的 `resolveSessionsRoot` 同一判据，便于运维统一。
 */
export function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME?.trim()
  return fromEnv !== undefined && fromEnv.length > 0 ? resolve(fromEnv) : join(homedir(), '.dsh')
}

/**
 * 清单根目录：配置里给了就用它（相对路径按 cwd 解析），否则 `$DSH_HOME/todo-board`。
 * @param configured - 设置页/entry config 里的 `rootDir`。
 */
export function resolveBoardRoot(configured) {
  const explicit = typeof configured === 'string' ? configured.trim() : ''
  if (explicit.length > 0) return resolve(explicit)
  return join(resolveDshHome(), 'todo-board')
}

/** 当前时间戳（ISO 8601，带毫秒）。 */
export function nowIso(now) {
  const date = now instanceof Date ? now : new Date(now ?? Date.now())
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

/**
 * 本地日历日期 `YYYY-MM-DD`。
 *
 * 清单里所有日期都是**人读的本地日期**（taikoo-saas 的条目写 2026-11-18 就是
 * 那天），所以这里刻意不走 `toISOString()`——那是 UTC，东八区晚上会差一天。
 * @param now - 可选时间点，默认当前。
 */
export function isoDate(now) {
  const date = now instanceof Date ? now : new Date(now ?? Date.now())
  if (Number.isNaN(date.getTime())) return isoDate(new Date())
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 存储布局：一个 SQLite 权威库 + 三份 Markdown 镜像；`board.json` 只是迁移来源
 * 与显式导出目标（`workboard_export json:true`）。
 * @param root - 清单根目录（`resolveBoardRoot` 的结果）。
 */
export function boardPaths(root) {
  return {
    root,
    db: join(root, BOARD_DB_FILE),
    board: join(root, 'board.json'),
    todo: join(root, 'TODO.md'),
    done: join(root, 'DONE.md'),
    branch: join(root, '功能分支整理.md'),
  }
}

/** 空清单。 */
export function emptyBoard() {
  return { version: BOARD_VERSION, updatedAt: nowIso(), seq: { todo: 0, done: 0, branch: 0 }, items: [] }
}

/**
 * 把任意读入值收敛成合法清单：坏字段丢掉、序号补齐、kind 非法的事项丢弃。
 *
 * 刻意宽容：board.json 是用户也可能手改的文件，一个空字符串或 null 不值得让
 * 整个清单打不开。真正无法修复的情况（JSON 语法错误）由 `loadBoard` 报出来。
 * @param value - 解析自 board.json 的任意值。
 */
export function normalizeBoard(value) {
  const source = value !== null && typeof value === 'object' ? value : {}
  const items = []
  const seen = new Set()
  for (const raw of Array.isArray(source.items) ? source.items : []) {
    const item = normalizeItem(raw)
    if (item === undefined) continue
    // id 是工具与路由的唯一寻址键：重复 id 会让「更新」命中错的那条。
    if (seen.has(item.id)) item.id = createId(item.kind, seen)
    seen.add(item.id)
    items.push(item)
  }
  // 序号是**稳定编号**：已有合法编号原样保留，不按位置重排；只给缺失/重复的
  // 条目补一个高于历史水位的新号。`source.seq` 作为水位下限，硬删除过一个号后
  // 也不会被新条目复用（引用过 #N 的人不会被指到另一条）。
  const seq = assignStableNumbers(items, source.seq)
  return {
    version: BOARD_VERSION,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : nowIso(),
    seq,
    items,
  }
}

/**
 * 收敛单条事项；无法修复时返回 undefined。
 * @param raw - board.json 里的一项。
 */
export function normalizeItem(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const kind = KINDS.includes(raw.kind) ? raw.kind : undefined
  if (kind === undefined) return undefined
  const title = cleanText(raw.title)
  if (title.length === 0) return undefined
  const item = {
    id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : undefined,
    kind,
    number: Number.isInteger(raw.number) && raw.number > 0 ? raw.number : undefined,
    project: cleanText(raw.project) || '未归类',
    title,
    status: cleanText(raw.status) || DEFAULT_STATUS[kind],
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(raw.date ?? '')) ? String(raw.date) : isoDate(),
    sections: normalizeSections(raw.sections),
    tags: Array.isArray(raw.tags) ? raw.tags.map(cleanText).filter((tag) => tag.length > 0) : [],
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : nowIso(),
  }
  if (kind === 'branch') {
    item.module = cleanText(raw.module) || '未分组'
    item.flags = normalizeFlags(raw.flags)
  }
  if (typeof raw.completedAt === 'string') item.completedAt = raw.completedAt
  // 归档/溯源字段必须原样保留：它们是「已完成」与「已删除」的唯一区分，
  // 丢掉会让归档项在下次加载时复活（`filterItems` 只看 `archived`）。
  if (raw.archived === true) item.archived = true
  if (typeof raw.completedId === 'string' && raw.completedId.length > 0) item.completedId = raw.completedId
  if (typeof raw.fromId === 'string' && raw.fromId.length > 0) item.fromId = raw.fromId
  if (item.id === undefined) item.id = createId(kind, new Set())
  return item
}

/**
 * 小节对象：值统一成字符串，键去空白，空值丢掉（空小节不渲染，与既有文档一致）。
 * @param raw - 任意小节对象。
 */
export function normalizeSections(raw) {
  const sections = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return sections
  for (const [key, value] of Object.entries(raw)) {
    const name = cleanText(key)
    if (name.length === 0) continue
    const body = typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : cleanText(value)
    if (body.length > 0) sections[name] = body
  }
  return sections
}

/**
 * 功能分支的三个交付物标记；缺省一律 false（渲染成 `无DDL` 等）。
 * @param raw - 任意 flags 值。
 */
export function normalizeFlags(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const flags = {}
  for (const name of BRANCH_FLAGS) flags[name] = source[name] === true
  return flags
}

/**
 * 单行文本清洗：去换行、去首尾空白。
 * 标题/项目名/状态都会进 Markdown 标题行与目录，换行会直接把文档结构弄坏。
 * @param value - 任意值。
 */
export function cleanText(value) {
  if (typeof value !== 'string') return value === undefined || value === null ? '' : String(value).trim()
  return value.replace(/\r\n/g, '\n').split('\n').map((line) => line.trim()).join(' ').trim()
}

/**
 * 生成稳定且不可猜的条目 id。
 *
 * 用 `tb_<kind首字母>_<时间戳36>_<随机>`：时间戳部分让同一毫秒内的顺序可读，
 * 随机后缀让两个工作区同时新建不会撞；纯自增数字则会在手改 board.json 时重复。
 * @param kind - 事项种类。
 * @param taken - 已被占用的 id 集合（可选）。
 */
export function createId(kind, taken) {
  const prefix = kind === 'done' ? 'd' : kind === 'branch' ? 'b' : 't'
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const id = `tb_${prefix}_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`
    if (taken === undefined || !taken.has(id)) return id
  }
  // 极不可能走到：加一段更长的随机兜底，也不抛错（宁可 id 丑，不可写不进去）。
  return `tb_${prefix}_${randomBytes(9).toString('hex')}`
}

/**
 * 读清单。
 *
 * 库不存在不是错误——第一次用插件时它本来就不存在，返回空清单并标记
 * `created: true`，让上层决定要不要立刻落盘。首次打开时会尝试把同目录的
 * `board.json` 迁移进来（迁移后留一份 `.migrated-*.bak`）：JSON 语法错误才是
 * 真错误，静默当成空清单会覆盖掉用户手里的全部记录，所以抛 `board-corrupt`。
 *
 * 读路径也会创建空库与 schema：这样「第一次打开面板」不依赖任何一次写操作，
 * 也让 `created` 标记的语义与旧的 JSON 文件一致。
 * @param paths - `boardPaths()` 的结果。
 */
export async function loadBoard(paths) {
  const existed = existsSync(paths.db)
  const db = await openDatabase(paths.db)
  try {
    await migrateJsonToDatabase(paths, db)
    const rows = readRows(db)
    const board = normalizeBoard({
      version: rows.meta.version,
      updatedAt: rows.meta.updated_at,
      seq: rows.seq,
      items: rows.items,
    })
    return !existed && board.items.length === 0 ? { ...board, created: true } : board
  } finally {
    db.close()
  }
}

/**
 * 首次打开时把旧的 `board.json` 导入 SQLite。
 *
 * `meta.storage === 'sqlite'` 是迁移完成标记：写过一次就不再读 JSON，所以
 * 迁移后即使 JSON 还留在原地（改名失败的情况）也不会重复导入、不会出现
 * 「改 JSON 反而生效」的歧义。整个导入只有一个事务（`writeRows`），标记在
 * 事务之后写；进程在两者之间崩溃时下次重跑即可，最坏重复导入一次。
 * @param paths - `boardPaths()` 的结果。
 * @param db - 已打开的库。
 */
async function migrateJsonToDatabase(paths, db) {
  if (readMeta(db, 'storage') !== undefined) return
  let raw
  try {
    raw = await readFile(paths.board, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    writeMeta(db, 'storage', 'sqlite')
    return
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const failure = new Error(`board.json 不是合法 JSON（${paths.board}）：${error.message}`)
    failure.code = 'board-corrupt'
    throw failure
  }
  writeRows(db, normalizeBoard(parsed))
  writeMeta(db, 'storage', 'sqlite')
  writeMeta(db, 'json_migrated_at', nowIso())
  // 备份失败不能阻断迁移：数据已经进库，原件留在原处也只是冗余。
  await backupBoardJson(paths.board).catch(() => undefined)
}

/**
 * 给缺失/重复编号的条目补号，并返回每个 kind 的历史水位。
 *
 * **不重排已有编号**：编号是创建时分配的稳定引用（界面 `#N`、镜像标题、
 * `done #N` 都读它）。删除/完成中间一条后，后面的编号保持原样，允许出现空洞；
 * 新条目从水位 +1 开始。`seqFloor` 是库里的历史水位，用作下限，这样硬删除过的
 * 号不会被新条目复用。
 *
 * 水位只统计**未归档**条目：归档项已经不在清单/镜像/工具返回值里出现，让它们
 * 继续占号只会让整理（renumber）压掉空洞后，下一条新增跳过一整段。归档项保留
 * 自己的历史编号（允许与活条目重号，库里的唯一索引只约束未归档行）。
 *
 * 缺失或重复的编号（手改 JSON、旧数据）会拿到高于水位的号；重复时先出现的那条
 * 保留原号，后面那条补新号。
 * @param items - 事项数组（会被就地改写 `number`）。
 * @param seqFloor - 历史水位 `{ todo, done, branch }`（可选）。
 * @returns 新的 `seq`（各 kind 未归档条目的最大编号）。
 */
export function assignStableNumbers(items, seqFloor = {}) {
  const seq = { todo: 0, done: 0, branch: 0 }
  const used = { todo: new Set(), done: new Set(), branch: new Set() }
  for (const kind of KINDS) {
    const floor = Number.isInteger(seqFloor?.[kind]) && seqFloor[kind] > 0 ? seqFloor[kind] : 0
    seq[kind] = floor
  }
  // 未归档条目：编号必须唯一，并抬升水位。
  for (const item of items) {
    if (!KINDS.includes(item.kind) || item.archived === true) continue
    if (Number.isInteger(item.number) && item.number > 0 && !used[item.kind].has(item.number)) {
      used[item.kind].add(item.number)
      if (item.number > seq[item.kind]) seq[item.kind] = item.number
    } else {
      item.number = undefined
    }
  }
  // 补号一定高于水位，避免复用删除过的编号。
  for (const item of items) {
    if (item.number !== undefined) continue
    if (!KINDS.includes(item.kind) || item.archived === true) continue
    seq[item.kind] += 1
    item.number = seq[item.kind]
    used[item.kind].add(item.number)
  }
  // 归档条目只留历史痕迹：保留原号（重号无妨），缺号时补一个不抬升水位的号。
  const spare = { todo: 0, done: 0, branch: 0 }
  for (const item of items) {
    if (!KINDS.includes(item.kind) || item.archived !== true) continue
    if (Number.isInteger(item.number) && item.number > 0) {
      spare[item.kind] = Math.max(spare[item.kind], item.number)
      continue
    }
    spare[item.kind] = Math.max(spare[item.kind], seq[item.kind]) + 1
    item.number = spare[item.kind]
  }
  return seq
}

/**
 * 落盘清单。
 *
 * 落盘前只给缺失/重复的编号补号，**不按位置重排**：`number` 是创建时分配的
 * 稳定引用（界面 `#N`、镜像标题、`done #N` 都读它），删除/完成中间一条后
 * 后面的编号保持不动，允许空洞。`board.seq` 是历史水位，保证删除过的号不被复用。
 * @param paths - `boardPaths()` 的结果。
 * @param board - 已规范化的清单。
 * @returns 写回后的清单（`updatedAt` 已刷新）。
 */
export async function saveBoard(paths, board) {
  const items = board.items
  const seq = assignStableNumbers(items, board.seq)
  const next = { ...board, version: BOARD_VERSION, updatedAt: nowIso(), seq, items }
  const db = await openDatabase(paths.db)
  try {
    writeRows(db, next)
    writeMeta(db, 'storage', 'sqlite')
  } finally {
    db.close()
  }
  return next
}

/**
 * 导出 `board.json` 快照。
 *
 * 这是**显式**动作（`workboard_export json:true`），不是运行时写入路径：权威
 * 数据仍在 SQLite，导出文件只用于人工排障、备份、以及把清单交给别的工具。
 * 与镜像不同，它不随每次写操作刷新——否则又回到「每次改一条就重写整份 JSON」。
 * @param paths - `boardPaths()` 的结果。
 * @param board - 当前清单。
 * @returns 导出的文件路径。
 */
export async function exportBoardJson(paths, board) {
  const snapshot = normalizeBoard({
    version: board.version,
    updatedAt: board.updatedAt,
    seq: board.seq,
    items: board.items,
  })
  await writeBoardJson(paths.board, snapshot)
  return paths.board
}

/**
 * 按根目录串行化「读-改-写」。
 *
 * 工具调用与浏览器面板会同时改同一份清单：两次并发的 read→modify→write 会让
 * 后写的那次把前一次的新增整条覆盖掉（典型的丢失更新）。这里用一条按 root
 * 分组的 Promise 链把同一目录的变更排队，不同目录仍可并行。
 */
const boardLocks = new Map()

/**
 * 预览一次「手动整理编号」：每个 kind 内把**未归档**条目按编号重排成 1..N。
 *
 * 这是唯一会主动改变已有编号的入口，必须由用户显式确认：自动重排会让用户
 * 刚才引用的 `#N` 指向另一条，正是稳定编号要避免的问题。整理后旧引用失效，
 * 以新编号为准。
 *
 * 归档项不参与重排、也不占新号水位：它们不再出现在清单与镜像里，保留历史号
 * 即可。这样整理后下一条新增从压缩后的末尾继续（`seq = N`），而不是跳过所有
 * 归档项占过的号。
 * @param items - 事项数组（不改写，只计算）。
 * @returns `{ seq, changes: [{ item, from, to }] }`。
 */
export function planCompactNumbers(items) {
  const changes = []
  const seq = { todo: 0, done: 0, branch: 0 }
  for (const kind of KINDS) {
    const group = items
      .filter((item) => item.kind === kind && item.archived !== true)
      .slice()
      .sort((left, right) => {
        const byNumber = (left.number ?? Number.MAX_SAFE_INTEGER) - (right.number ?? Number.MAX_SAFE_INTEGER)
        if (byNumber !== 0) return byNumber
        return left.id.localeCompare(right.id)
      })
    let next = 0
    for (const item of group) {
      next += 1
      if (item.number !== next) changes.push({ item, from: item.number, to: next })
    }
    seq[kind] = next
  }
  return { seq, changes }
}

/** 应用 `planCompactNumbers` 的结果（会改写 `item.number`）。 */
export function compactNumbers(items) {
  const plan = planCompactNumbers(items)
  for (const { item, to } of plan.changes) item.number = to
  return plan
}

/**
 * 在清单锁内执行一次读改写。
 *
 * 两层锁：
 * 1. `boardLocks`：同一宿主进程内的 Promise 链，避免同进程并发；
 * 2. `board.lock` 文件：不同宿主进程共用同一个 user-level board.json 时，
 *    用 link 原子创建 + 租约回收串行化。只有第一层时，两个进程会各自
 *    read→modify→write，后 rename 的覆盖先写的，新增整条丢失（编号也会错）。
 *
 * 文件锁的租约 15 秒、最多等 10 秒；抢不到抛 `board-busy`，不静默丢更新。
 * @param root - 清单根目录，作为锁的键。
 * @param operation - 收到（可能新建的）清单，返回 `{ board, result }`。
 */
export function withBoardLock(root, operation) {
  const previous = boardLocks.get(root) ?? Promise.resolve()
  const runLocked = async () => {
    const lock = await acquireBoardLock(root)
    try {
      return await operation()
    } finally {
      await releaseBoardLock(lock)
    }
  }
  // 链上只保留「跑完」这个事实：失败不能毒化后续变更，错误交给调用方。
  const run = previous.then(runLocked, runLocked)
  boardLocks.set(root, run.then(() => undefined, () => undefined))
  return run
}

/** 跨进程锁的租约（毫秒）。板级写操作是毫秒级，15 秒足够覆盖读改写+镜像。 */
const BOARD_LOCK_TTL_MS = 15_000
/** 抢锁最多等多久；超过就明确报 board-busy，而不是静默覆盖。 */
const BOARD_LOCK_WAIT_MS = 10_000
/** 抢锁重试间隔。 */
const BOARD_LOCK_RETRY_MS = 25
/** Windows 上锁文件被并发 link/unlink 时的瞬时共享冲突，按可重试处理。 */
const BOARD_LOCK_TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES'])

/** 等待。 */
const delay = (ms) => new Promise((done) => { setTimeout(done, ms) })

/** 读文件；不存在返回 undefined（其它错误照抛）。 */
async function readTextIfExists(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/** 从锁内容解析 token；坏内容返回 undefined。 */
function lockToken(raw) {
  try {
    const parsed = JSON.parse(raw)
    return typeof parsed?.token === 'string' ? parsed.token : undefined
  } catch {
    return undefined
  }
}

/**
 * 抢跨进程锁文件。
 *
 * 用「写临时文件 + link」让锁文件原子出现；已存在时看 mtime 租约，过期就
 * 双重 stat 确认后回收。Windows 上 link/stat/unlink 偶发共享冲突，按可重试
 * 错误处理，不把瞬时错误当成抢锁失败。
 * @param root - 清单根目录。
 * @returns `{ path, token }`，交给 releaseBoardLock。
 */
async function acquireBoardLock(root) {
  await mkdir(root, { recursive: true })
  const path = join(root, 'board.lock')
  const deadline = Date.now() + BOARD_LOCK_WAIT_MS
  for (;;) {
    const token = randomBytes(8).toString('hex')
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(temporary, `${JSON.stringify({ token, pid: process.pid, at: new Date().toISOString() })}\n`, 'utf8')
    try {
      await link(temporary, path)
      return { path, token }
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        const transient = error?.code === 'EPERM' || error?.code === 'EBUSY' || error?.code === 'EACCES'
        if (!transient) throw error
      }
    } finally {
      await unlink(temporary).catch(() => undefined)
    }

    let info
    try {
      info = await stat(path)
    } catch (error) {
      if (error?.code === 'ENOENT' || BOARD_LOCK_TRANSIENT.has(error?.code)) {
        await delay(BOARD_LOCK_RETRY_MS)
        continue
      }
      throw error
    }
    if (Date.now() - info.mtimeMs > BOARD_LOCK_TTL_MS) {
      // 双重确认：读 token + 再 stat；若 mtime 变了，说明已被别人换手，不能删。
      const before = info.mtimeMs
      await readTextIfExists(path)
      const after = await stat(path).catch(() => undefined)
      if (after !== undefined && after.mtimeMs === before) {
        await unlink(path).catch(() => undefined)
        continue
      }
    }
    if (Date.now() >= deadline) {
      const failure = new Error(`board 正在被另一个进程写入（锁：${path}），等待 ${BOARD_LOCK_WAIT_MS}ms 超时`)
      failure.code = 'board-busy'
      throw failure
    }
    await delay(BOARD_LOCK_RETRY_MS)
  }
}

/** 释放自己持有的跨进程锁；token 不匹配说明锁已被回收/换手，不能删别人的。 */
async function releaseBoardLock(lock) {
  try {
    const raw = await readTextIfExists(lock.path)
    if (raw === undefined) return
    if (lockToken(raw) !== lock.token) return
    await unlink(lock.path).catch(() => undefined)
  } catch {
    // 释放失败不能掩盖业务结果：锁文件会在租约到期后被下一个写者回收。
  }
}

/**
 * 过滤清单。
 * @param items - 全部事项。
 * @param options - `{ kind, project, status, module, number, query, includeArchived }`。
 */
export function filterItems(items, options = {}) {
  const { kind, project, status, module, number, query, includeArchived } = options
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  return items.filter((item) => {
    if (item.archived === true && includeArchived !== true) return false
    if (kind !== undefined && item.kind !== kind) return false
    if (project !== undefined && item.project !== project) return false
    if (status !== undefined && item.status !== status) return false
    if (module !== undefined && item.module !== module) return false
    // 序号：给「功能分支 #17」这类引用一个精确过滤面。序号只在同一 kind 内唯一，
    // 所以精确定位时应当同时给 kind；不给就返回所有 kind 里同号的那几条。
    if (number !== undefined && item.number !== number) return false
    if (needle.length > 0) {
      const haystack = [item.title, item.project, item.module, item.status, ...item.tags, ...Object.values(item.sections)]
        .filter((part) => typeof part === 'string')
        .join('\n')
        .toLowerCase()
      if (!haystack.includes(needle)) return false
    }
    return true
  })
}

/**
 * 清单排序：先 kind（在混合视图里待办在前、已办随后、分支最后），再条目编号。
 *
 * 不按 project 排：`number` 是每个 kind 内稳定、可能带空洞的编号（删除/完成后
 * 不回填），界面直接把 `#N` 印在行首。曾按 project 排（分组时代的遗留），跨项目
 * 时会出现 `#2 / #1 / #3` 这种倒序，看起来就像编号丢了。同序号的（手改过的数据）
 * 用 id 兜底，保证稳定。
 * @param items - 待排序事项（原地排序并返回）。
 */
export function sortItems(items) {
  const kindRank = { todo: 0, branch: 1, done: 2 }
  return items.sort((left, right) => {
    const byKind = (kindRank[left.kind] ?? 9) - (kindRank[right.kind] ?? 9)
    if (byKind !== 0) return byKind
    const byNumber = (left.number ?? 0) - (right.number ?? 0)
    if (byNumber !== 0) return byNumber
    return left.id.localeCompare(right.id)
  })
}

/**
 * 计数与项目列表：给工具返回值与面板头部用。
 * @param items - 全部事项。
 */
export function summarize(items) {
  const counts = { todo: 0, done: 0, branch: 0 }
  const projects = new Set()
  const statuses = new Set()
  for (const item of items) {
    if (item.archived === true) continue
    if (counts[item.kind] !== undefined) counts[item.kind] += 1
    projects.add(item.project)
    if (item.kind === 'todo') statuses.add(item.status)
  }
  return {
    counts,
    total: counts.todo + counts.done + counts.branch,
    projects: [...projects].sort((left, right) => left.localeCompare(right, 'zh-CN')),
    statuses: [...statuses].sort((left, right) => left.localeCompare(right, 'zh-CN')),
  }
}

/**
 * 新建一条事项（纯函数，不落盘）。
 * @param input - 工具/面板传入的字段。
 * @param board - 当前清单（用于取下一个序号）。
 * @returns 新事项。
 */
export function createItem(input, board) {
  const kind = KINDS.includes(input.kind) ? input.kind : 'todo'
  const number = (board.seq[kind] ?? 0) + 1
  const stamp = nowIso()
  const item = {
    id: createId(kind, new Set(board.items.map((existing) => existing.id))),
    kind,
    number,
    project: cleanText(input.project) || '未归类',
    title: cleanText(input.title),
    status: cleanText(input.status) || DEFAULT_STATUS[kind],
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(input.date ?? '')) ? String(input.date) : isoDate(),
    sections: normalizeSections(input.sections),
    tags: Array.isArray(input.tags) ? input.tags.map(cleanText).filter((tag) => tag.length > 0) : [],
    createdAt: stamp,
    updatedAt: stamp,
  }
  if (kind === 'branch') {
    item.module = cleanText(input.module) || '未分组'
    item.flags = normalizeFlags(input.flags)
  }
  return item
}

/**
 * 合并更新一条事项（纯函数）。
 *
 * 只覆盖调用方**明确给出**的字段：`sections` 是浅合并（给 `{ 现状: 'x' }` 只改
 * 这一节，不抹掉其它节），`null` 值表示删除该小节。这一点很重要——工具调用的
 * 常见形态是"补一段进展"，如果整对象替换，模型漏写的一节就被静默清空了。
 * @param item - 原事项。
 * @param patch - 变更。
 * @param stamp - 更新时间（默认现在）。
 */
export function mergeItem(item, patch, stamp) {
  const next = { ...item, updatedAt: stamp ?? nowIso() }
  if (patch.title !== undefined) {
    const title = cleanText(patch.title)
    if (title.length > 0) next.title = title
  }
  if (patch.project !== undefined) {
    const project = cleanText(patch.project)
    if (project.length > 0) next.project = project
  }
  if (patch.status !== undefined) next.status = cleanText(patch.status)
  if (patch.date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(String(patch.date))) next.date = String(patch.date)
  if (patch.module !== undefined) next.module = cleanText(patch.module) || next.module
  if (patch.flags !== undefined) next.flags = { ...normalizeFlags(next.flags), ...normalizeFlags({ ...normalizeFlags(next.flags), ...patch.flags }) }
  if (Array.isArray(patch.tags)) next.tags = patch.tags.map(cleanText).filter((tag) => tag.length > 0)
  if (patch.sections !== undefined && patch.sections !== null && typeof patch.sections === 'object') {
    const sections = { ...next.sections }
    for (const [key, value] of Object.entries(patch.sections)) {
      const name = cleanText(key)
      if (name.length === 0) continue
      if (value === null || value === undefined) { delete sections[name]; continue }
      const body = typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : cleanText(value)
      if (body.length === 0) delete sections[name]
      else sections[name] = body
    }
    next.sections = sections
  }
  return next
}

/**
 * 把一条待办标记为已办（纯函数）。
 *
 * 生成一条新的 `done` 事项，而不是原地改 kind：已办文档与待办文档是两份
 * 独立的归档（taikoo-saas 就是这么用的），保留一条"从待办转来"的溯源更符合
 * 直觉——原待办被归档在 `archived`，`done` 条目记 `fromId`。
 * @param source - 原待办事项。
 * @param board - 当前清单。
 * @param patch - 完成信息（`根因`/`实现`/`验证` 等小节）。
 */
export function completeItem(source, board, patch = {}) {
  const number = (board.seq.done ?? 0) + 1
  const stamp = nowIso()
  const sections = normalizeSections(patch.sections)
  if (Object.keys(sections).length === 0) {
    // 没给任何小节时把待办正文搬过去：宁可少写，也不要生成一条空壳已办。
    for (const [name, body] of Object.entries(source.sections)) {
      if (name === '关联') sections[name] = body
      else if (sections['实现'] === undefined) sections['实现'] = body
      else sections['实现'] += `\n\n${body}`
    }
  }
  return {
    id: createId('done', new Set(board.items.map((existing) => existing.id))),
    kind: 'done',
    number,
    project: source.project,
    title: source.title,
    status: DEFAULT_STATUS.done,
    date: patch.date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(String(patch.date)) ? String(patch.date) : isoDate(),
    sections,
    tags: Array.isArray(patch.tags) ? patch.tags.map(cleanText).filter((tag) => tag.length > 0) : source.tags,
    createdAt: stamp,
    updatedAt: stamp,
    completedAt: stamp,
    fromId: source.id,
  }
}