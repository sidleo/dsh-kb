/**
 * dsh-kb — 通用知识库（渐进式披露）插件。
 *
 * 与 dsh-sqlkb 同构的通用知识存储：分类 = 目录树（多级、可启用/停用），
 * 每个知识点 = 一个带 front-matter 的 markdown 文件（name/summary/tags +
 * 可选 related/status/updated），支持多标签与关键词检索（含正文与分类描述）。
 *
 * 核心编码行为（由代码控制，不依赖模型判断）：
 * 1. 会话每轮 prompt 组装时（system-prompt/assemble 瀑布内）注入紧凑「描述层」
 *    section：数据源路径 + 分类树索引（title(path)：description ｜ 条目数），
 *    绝不铺条目明细。
 * 2. 提供工具：kb_categories（分类管理，含 enabled 生效开关/重命名移动子树）、
 *    kb_list（按需列出全部类别或某分类子树条目）、kb_search（检索，含子树过滤与
 *    标签过滤，未命中自动留痕待补池并附分类树索引）、kb_get（读单个条目完整明细，
 *    自动附 related 条目）、kb_validate、kb_pending、kb_create、kb_update。
 * 3. 目录即分类：磁盘目录树是分类的唯一事实来源；categories.yml 仅为可选元数据叠加层
 *    （title/description/order/enabled），缺失时 title 用目录名、enabled 默认 true。
 *    停用分类（enabled: false，含整棵子树）：描述层/检索/列表默认忽略，kb_categories
 *    list 始终可见并标注「已停用」，停用分类拒绝写入；恢复 enabled=true 后自动生效。
 * 4. 数据源默认目录 ~/.agents/kb，可在安装配置中通过 dataDir 覆盖（见项目 README）。
 *
 * 注：监听器注册发生在 apply 的同步阶段；异步读盘与任何异常都包在 try/catch 内，
 * 组装阶段不会抛错中断 prompt。section 每次组装按缓存 TTL 刷新。
 */
import { readdir, readFile, mkdir, writeFile, stat, rename, unlink, rmdir } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'

/** Cordis 插件名（loader 诊断用）。 */
export const name = 'kb-registry'

/** 依赖 services：systemPrompt（事件、section）、tools（工具注册）。本插件不 publish 任何 service。 */
export const inject = ['systemPrompt', 'tools']

const DEFAULTS = {
  dataDir: join(homedir(), '.agents', 'kb'),
  sectionName: 'kb-registry',
  sectionOrder: 61,
  maxSectionChars: 6000,
  maxGetChars: 40000,
  cacheTtlMs: 30000,
  autoApproveCategories: '',
}

/** 知识目录种子说明（目录不存在时自动写入，仅创建骨架，不含任何业务数据）。 */
const SEED_README = `# 通用知识库数据目录

本目录由 dsh-kb 插件按需读取：**目录即分类**，每个知识点 = 一个 \`.md\` 文件（front-matter + 正文）。

## 目录结构
- <分类路径>/<条目名>.md   多级目录树 = 多级分类；子目录一律视为子分类；条目分类 = 文件所在目录
- categories.yml           可选元数据叠加层：path → {title, description, order, enabled}
- README.md                本说明（根目录，不作为条目）

## 使用方式（DSH 会话）
- 插件注入精简描述层：声明知识库存在、分类树索引与工具用法（不铺条目明细）
- **硬要求**：涉及知识检索/写入第一步先 kb_categories list / kb_list（分类树 + 条目索引），
  再用 kb_search（含正文字段匹配、子树/标签过滤）缩小范围 → kb_get 读单个条目明细
- kb_search 未命中会**自动留痕到待补池**（进程内存、重启即清空）并附分类树索引，方便继续挑选
- 命中条目会自动附上 related 相关条目摘要（若 front-matter 声明了 related）

## 分类生效开关（启用/停用）
- categories.yml 中某分类 \`enabled: false\` 时，该分类**及其整棵子树**停用：
  描述层、kb_list、kb_search、kb_get 默认忽略；kb_categories list 仍可见并标注「已停用」；
  恢复 \`enabled: true\`（或删除该行）后自动生效。停用分类拒绝写入新条目。
- 示例：离职某公司后把该公司相关分类 enabled: false，即可让相关知识整体失效、不影响检索。

## 条目 front-matter（必填 3 项）
\`\`\`yaml
---
name: <条目名>            # 与文件名一致，全库唯一
summary: <一句话摘要>      # 列表/检索展示
tags: <标签1>, <标签2>    # 多标签，逗号分隔
related: <相关条目名>      # 可选：逗号分隔
status: <草稿/已审核/已废弃>  # 可选
updated: <YYYY-MM-DD>    # 可选
---
正文
\`\`\`

## categories.yml 格式（可选）
\`\`\`yaml
categories:
  data/biz-caliber:
    title: 业务口径
    description: 指标定义、计算口径、数据来源
    order: 11
    enabled: true
\`\`\`

## 编写规范（kb_validate 会校验）
- 新建条目：在任意分类目录下建 <条目名>.md（front-matter 三要素 + 正文）即可，描述层下个缓存窗口自动收录
- 新建分类：直接建目录即可；title/description 可在 categories.yml 中自定义（缺省 title=目录名）
- 人工拖拽移动 .md 文件 = 改变分类，无需改任何 front-matter 字段
- 正文细节只进各自文件；描述层只含分类树索引与 front-matter 元数据
`

function listVal(v) {
  if (v === undefined || v === null || v === '') return []
  return String(v).split(/\s*,\s*/).filter(Boolean)
}

function parseFM(text) {
  const lines = text.split('\n')
  if (lines[0].trim() !== '---') return { meta: {}, body: text }
  const end = lines.indexOf('---', 1)
  if (end < 0) return { meta: {}, body: text }
  const meta = {}
  for (let i = 1; i < end; i++) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(lines[i])
    if (m) meta[m[1]] = m[2].trim()
  }
  return { meta, body: lines.slice(end + 1).join('\n') }
}

/** 按 front-matter 元数据对象序列化为 markdown 文件文本（name/summary 固定在前）。 */
function serializeFM(meta, body) {
  const norm = (v) => String(v).replace(/\s*,\s*/g, ', ').trim()
  const lines = ['---']
  const order = ['name', 'summary', 'tags', 'related', 'status', 'updated']
  for (const f of order) {
    if (meta[f] !== undefined && meta[f] !== '') lines.push(`${f}: ${norm(meta[f])}`)
  }
  for (const k of Object.keys(meta)) {
    if (!order.includes(k) && meta[k] !== undefined && meta[k] !== '') lines.push(`${k}: ${String(meta[k]).trim()}`)
  }
  lines.push('---', '')
  return lines.join('\n') + String(body || '').trim() + '\n'
}

function parseOverlay(text) {
  const cats = {}
  let cur = null
  for (const line of String(text).split('\n')) {
    const t = line.trimEnd()
    if (!t.trim() || /^\s*#/.test(t)) continue
    const cm = /^  ([^:#]+):\s*$/.exec(t)
    if (cm) { cur = cm[1].trim(); cats[cur] = cats[cur] || {}; continue }
    if (!cur) continue
    const km = /^    ([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(t)
    if (!km) continue
    const key = km[1]
    const raw = km[2].trim()
    if (key === 'order' && /^\d+$/.test(raw)) cats[cur].order = Number(raw)
    else if (key === 'enabled' && (raw === 'true' || raw === 'false')) cats[cur].enabled = raw === 'true'
    else cats[cur][key] = raw
  }
  return cats
}

function serializeOverlay(overlay) {
  const lines = [
    '# 分类元数据叠加层（可选）：目录相对路径 → {title, description, order, enabled}',
    '# 目录树是分类唯一事实来源；此处仅覆盖展示与生效设置。enabled: false = 停用该分类（含子树）。',
    'categories:',
  ]
  const paths = Object.keys(overlay || {}).sort((a, b) => a.localeCompare(b))
  if (!paths.length) return lines.join('\n') + '\n'
  for (const p of paths) {
    const o = overlay[p] || {}
    lines.push(`  ${p}:`)
    if (o.title != null && String(o.title) !== '') lines.push(`    title: ${o.title}`)
    if (o.description != null && String(o.description) !== '') lines.push(`    description: ${String(o.description).replace(/\n/g, ' ')}`)
    if (o.order != null) lines.push(`    order: ${o.order}`)
    if (o.enabled === false) lines.push('    enabled: false')
  }
  return lines.join('\n') + '\n'
}

async function loadOverlay(dataDir) {
  try {
    const t = await readFile(join(dataDir, 'categories.yml'), 'utf8')
    return parseOverlay(t)
  } catch {
    return {}
  }
}

async function saveOverlay(dataDir, overlay) {
  await writeFile(join(dataDir, 'categories.yml'), serializeOverlay(overlay), 'utf8')
}

async function scanTree(dataDir) {
  const cats = new Map() // relPath -> { abs, items: [] }
  const rootItems = []
  async function walk(abs, rel) {
    let entries
    try { entries = await readdir(abs, { withFileTypes: true }) } catch { return }
    const items = []
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const full = join(abs, e.name)
      if (e.isDirectory()) {
        await walk(full, rel ? `${rel}/${e.name}` : e.name)
      } else if (e.isFile() && e.name.endsWith('.md')) {
        if (rel === '' && e.name === 'README.md') continue
        if (e.name === 'categories.yml') continue
        let text
        try { text = await readFile(full, 'utf8') } catch { continue }
        const { meta, body } = parseFM(text)
        const nm = meta.name && String(meta.name).trim() ? String(meta.name).trim() : e.name.replace(/\.md$/, '')
        items.push({ name: nm, fmName: meta.name, meta, body, file: rel ? `${rel}/${e.name}` : e.name })
      }
    }
    if (rel === '') rootItems.push(...items)
    else cats.set(rel, { abs, items })
  }
  await walk(dataDir, '')
  return { cats, rootItems }
}

/** 组装注册表：目录 + 元数据叠加层 → 分类列表（排序）与条目列表。 */
async function buildRegistry(dataDir) {
  await ensureDir(dataDir)
  const overlay = await loadOverlay(dataDir)
  const { cats, rootItems } = await scanTree(dataDir)
  const catMap = new Map()
  for (const [path, c] of cats) {
    const o = overlay[path] || {}
    let total = c.items.length
    for (const [p, cc] of cats) if (p !== path && p.startsWith(path + '/')) total += cc.items.length
    catMap.set(path, {
      path,
      title: o.title || basename(path),
      description: o.description || '',
      order: o.order,
      enabled: o.enabled !== false,
      directCount: c.items.length,
      totalCount: total,
      hasOverlay: Boolean(overlay[path]),
    })
  }
  const categories = [...catMap.values()].sort(
    (a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || a.path.localeCompare(b.path),
  )
  const items = []
  for (const [path, c] of cats) for (const it of c.items) items.push({ ...it, categoryPath: path })
  for (const it of rootItems) items.push({ ...it, categoryPath: '' })
  return { categories, catMap, items, overlay, rootItems }
}

function subtreeOf(catPath, path) {
  return path === catPath || path.startsWith(catPath + '/')
}

/** 分类是否已停用（自身或任一祖先 enabled:false）。 */
function isCategoryDisabled(catMap, catPath) {
  if (!catPath) return false
  let cur = catPath
  while (cur) {
    const c = catMap.get(cur)
    if (c && c.enabled === false) return true
    const i = cur.lastIndexOf('/')
    cur = i === -1 ? '' : cur.slice(0, i)
  }
  return false
}

/** 待补池（进程内存，绝不落盘；按会话隔离，重启即清空）——与 sqlkb 一致。 */
const pendingPools = new WeakMap()
const GLOBAL_POOL_KEY = Symbol('kb-global-pending-pool')

function poolFor(agentLike) {
  const key = agentLike && typeof agentLike === 'object' ? agentLike : GLOBAL_POOL_KEY
  let pool = pendingPools.get(key)
  if (!pool) {
    pool = new Map()
    pendingPools.set(key, pool)
  }
  return pool
}

function addPending(pool, { keyword, kind = 'unknown', source = 'manual', note = '' }) {
  const kw = String(keyword || '').trim()
  if (!kw) return { ok: false, error: 'keyword 为空' }
  const dedupKey = kw + '\u0000' + kind
  const existing = pool.get(dedupKey)
  const now = Date.now()
  if (existing) {
    existing.ts = now
    if (note) existing.note = note
    return { ok: true, deduped: true, id: existing.id }
  }
  const id = `${pool.size + 1}_${kind}`
  pool.set(dedupKey, { id, keyword: kw, kind, source, note: String(note || ''), ts: now })
  return { ok: true, id }
}

function listPending(pool) {
  return [...pool.values()].sort((a, b) => a.ts - b.ts)
}

function removePending(pool, id) {
  for (const [key, v] of pool) {
    if (v.id === id) {
      pool.delete(key)
      return { ok: true, id }
    }
  }
  return { ok: false, error: `待补条目不存在: ${id}` }
}

/** 确保知识目录骨架存在；首次使用自动写种子 README（不覆盖已有文件）。 */
async function ensureDir(dataDir) {
  try { await mkdir(dataDir, { recursive: true }) } catch { /* 已存在 */ }
  const readmePath = join(dataDir, 'README.md')
  try {
    await stat(readmePath)
  } catch {
    try { await writeFile(readmePath, SEED_README, 'utf8') } catch { /* 只读环境忽略 */ }
  }
}

const QTY_SUFFIX = ['总额', '金额', '总量', '数量', '次数', '个数', '条数', '额度', '金额数', '数']

function searchStrength(raw, hay) {
  const q = String(raw || '').trim().toLowerCase()
  if (!q) return 0
  const h = String(hay || '').toLowerCase()
  const tokens = q.split(/\s+/).filter(Boolean)
  if (h.includes(q)) return 2
  if (tokens.some((t) => t && h.includes(t))) return 2
  let weak = 0
  for (const t of tokens) {
    for (const suf of QTY_SUFFIX) {
      if (t.length > suf.length && t.endsWith(suf)) {
        const stem = t.slice(0, t.length - suf.length)
        if (stem && h.includes(stem)) weak = 1
      }
    }
  }
  return weak
}

function itemHay(it, catMap) {
  const m = it.meta
  const cat = catMap.get(it.categoryPath)
  const catMeta = cat ? [cat.path, cat.title, cat.description].join(' ') : it.categoryPath
  return [
    m.name, m.summary, ...listVal(m.tags), m.related, catMeta,
  ].join(' ') + '\n' + String(it.body || '')
}

const ITEM_NAME_RE = /^[\w\u4e00-\u9fa5.\- ]+$/
const SEG_RE = /^[\w\u4e00-\u9fa5-]+$/

function checkPathArg(p) {
  const s = String(p || '').trim()
  if (!s) return '分类路径不能为空'
  for (const seg of s.split('/')) {
    if (!SEG_RE.test(seg) || seg === '.' || seg === '..') {
      return `分类路径段「${seg}」非法（仅允许中文/字母/数字/下划线/连字符，且不含点与空格）`
    }
  }
  return null
}

function itemLine(it, off = false) {
  const m = it.meta
  const cat = it.categoryPath ? `｜${it.categoryPath}` : ''
  return `- ${m.name}${cat}｜${m.summary || ''}｜tags:${listVal(m.tags).join(',')}｜file:${it.file}${off ? '｜⛔已停用' : ''}`
}

/** 渲染分类树（缩进）。includeDisabled=false 时只列已启用分类。 */
function renderTree(categories, { includeDisabled = false } = {}) {
  const lines = []
  const visible = categories.filter((c) => includeDisabled || c.enabled)
  for (const c of visible.filter((cc) => !cc.path.includes('/'))) {
    appendNode(c, 0)
  }
  function appendNode(c, depth) {
    const indent = '  '.repeat(depth)
    const dis = c.enabled ? '' : '｜⛔已停用'
    const agg = c.totalCount !== c.directCount ? `（直接 ${c.directCount}）` : ''
    lines.push(`${indent}- ${c.title} (${c.path})｜${c.description || ''}｜${c.totalCount} 条${agg}${dis}`)
    for (const child of visible.filter((cc) => cc.path.startsWith(c.path + '/') && !cc.path.slice(c.path.length + 1).includes('/'))) {
      appendNode(child, depth + 1)
    }
  }
  return lines
}

// —— 描述层 ——
async function buildSection(dataDir, maxSectionChars) {
  const reg = await buildRegistry(dataDir)
  const totalItems = reg.items.filter((it) => it.categoryPath).length
  const disabledCats = reg.categories.filter((c) => !c.enabled)
  const lines = []
  if (!reg.categories.length && !reg.items.length) {
    lines.push(
      '## 通用知识库（描述层）',
      `> 数据源：${dataDir}。知识库为空（骨架已自动创建）。每个知识点一个 .md 文件，目录即分类（多级、可启用/停用）。`,
      '做知识检索/写入工作时：先 kb_categories list / kb_list 看有哪些分类与条目，再决定下一步。',
      '- kb_categories list — 分类树（title(path)：description ｜ 条目数；含生效开关 enabled）',
      '- kb_list — 列出分类树或某分类子树条目；kb_search — 关键词/子树/标签检索',
      '- kb_get — 读取单个条目完整正文；kb_validate — 校验目录规范',
      '- kb_create / kb_update — 写入知识（默认需 user_approved: true；白名单分类可自动记录）',
    )
  } else {
    lines.push(
      '## 通用知识库（描述层）',
      `> 数据源：${dataDir}。共 ${reg.categories.length} 个分类、${totalItems} 条知识${disabledCats.length ? `，另有 ${disabledCats.length} 个已停用分类（示例：离职后停用旧公司分类）` : ''}。知识库按目录树分类，每个知识点一个 .md 文件（front-matter + 正文）。`,
      '> 【硬要求】涉及知识检索/写入的第一步：先 kb_categories list / kb_list 获取分类树与条目索引，再决定下一步——不要凭印象直接搜或写。',
      '- 步骤1 kb_categories list / kb_list — 分类树（title(path)：description ｜ 条目数，含子树聚合与空目录标注）',
      '- 步骤2 kb_search — 关键词（支持分类子树、标签过滤；匹配 name/summary/tags/related/分类与正文）',
      '- 步骤3 kb_get — 读取单个条目完整正文（命中自动附 related 相关条目）',
      '- kb_categories — 分类管理：add/update（new_path 重命名移动整棵子树）/remove/enabled 生效开关；均需 user_approved',
      '- kb_validate — 校验目录规范；kb_pending — 待补池（未命中自动留痕，收尾确认后补录）',
      '- kb_create / kb_update — 写入知识：默认需 user_approved: true；autoApproveCategories 白名单分类可自动记录；停用分类拒绝写入',
      '【生效开关】categories.yml 中 enabled: false 停用该分类（含子树），停用后检索/列表/描述层默认忽略；kb_categories list 始终可见并标注「已停用」，update enabled=true 恢复。',
      '',
      `${reg.rootItems.length ? `未分类条目（数据目录根下 .md）：${reg.rootItems.length} 条，建议归入分类。\n` : ''}分类树（已启用）：`,
      ...renderTree(reg.categories),
    )
  }
  let text = lines.join('\n')
  if (text.length > maxSectionChars) text = text.slice(0, maxSectionChars) + '\n…（描述层超限截断）'
  return text
}

export function apply(ctx, config) {
  const dataDir = String(config?.dataDir || DEFAULTS.dataDir)
  const sectionName = String(config?.sectionName || DEFAULTS.sectionName)
  const sectionOrder = Number.isFinite(config?.sectionOrder) ? config.sectionOrder : DEFAULTS.sectionOrder
  const maxSectionChars = Number.isFinite(config?.maxSectionChars) ? config.maxSectionChars : DEFAULTS.maxSectionChars
  const maxGetChars = Number.isFinite(config?.maxGetChars) ? config.maxGetChars : DEFAULTS.maxGetChars
  const cacheTtlMs = Number.isFinite(config?.cacheTtlMs) ? config.cacheTtlMs : DEFAULTS.cacheTtlMs
  const autoList = listVal(config?.autoApproveCategories)

  ensureDir(dataDir).catch(() => {})

  let cached = null
  let cachedAt = 0
  async function getSectionText() {
    const now = Date.now()
    if (cached !== null && now - cachedAt < cacheTtlMs) return cached
    cached = await buildSection(dataDir, maxSectionChars)
    cachedAt = Date.now()
    return cached
  }

  ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
    try {
      const text = await getSectionText()
      if (assembly && Array.isArray(assembly.sections)) {
        const existing = assembly.sections.findIndex((s) => s && s.name === sectionName)
        const section = { name: sectionName, text, order: sectionOrder }
        if (existing >= 0) assembly.sections[existing] = section
        else assembly.sections.push(section)
      }
    } catch {
      // 静默降级：组装阶段不因知识库问题中断
    }
    return next()
  })

  const textOut = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    render: (_args, value) => [{ type: 'text', text: value.text }],
  }

  const reg = () => buildRegistry(dataDir)
  const isAuto = (catPath) => autoList.some((p) => p && (catPath === p || catPath.startsWith(p + '/')))
  const needApproval = (catPath) => {
    if (isAuto(catPath)) return null
    return '拒绝执行：该分类不在自动记录白名单（autoApproveCategories）中，创建/更新前必须先向用户展示拟改动内容并获得明确同意，同意后以 user_approved: true 重新调用。'
  }

  ctx.tools.register({
    name: 'kb_list',
    description: [
      '列出通用知识库的分类树或某分类子树下的全部条目（紧凑描述行）。',
      '无 category：分类树（title(path)：description ｜ 条目数，含子树聚合；空目录标注；停用分类默认隐藏，可用 include_disabled 查看并标注「已停用」）。',
      '有 category：该分类子树下全部条目（name/summary/tags/file）。',
      '【硬要求】做任何知识相关工作的第一步，必须先调用 kb_categories list / kb_list 获取分类树与索引，再决定下一步。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', description: '分类路径（如 data/biz-caliber）；省略=列出全部分类树' },
        include_disabled: { type: 'boolean', description: '是否包含已停用分类/条目（默认 false）' },
      },
    },
    output: textOut,
    async execute(args) {
      const r = await reg()
      const includeDisabled = args.include_disabled === true
      if (args.category) {
        const err = checkPathArg(args.category)
        if (err) return { text: err }
        const cat = r.catMap.get(args.category)
        if (!cat) return { text: `分类「${args.category}」不存在。可用 kb_categories list 查看现有分类树；或 kb_categories add 新建。` }
        if (!cat.enabled && !includeDisabled) {
          return { text: `分类「${args.category}」已停用（enabled: false），默认不列出。可用 kb_categories update（enabled: true）恢复，或 include_disabled: true 强制查看。` }
        }
        const subs = r.items.filter((it) => it.categoryPath && subtreeOf(args.category, it.categoryPath))
        const lines = [`分类 ${cat.title} (${cat.path})【${subs.length} 条】${cat.enabled ? '' : ' ⛔已停用'}：`, '']
        for (const it of subs.sort((a, b) => a.categoryPath.localeCompare(b.categoryPath) || a.name.localeCompare(b.name))) {
          const off = includeDisabled && isCategoryDisabled(r.catMap, it.categoryPath)
          lines.push(itemLine(it, off))
        }
        if (subs.length === 0) lines.push('（空分类：目录存在但无条目，可放置 .md 或将子目录并入）')
        return { text: lines.join('\n') }
      }
      const lines = [
        `分类树（共 ${r.categories.length} 个分类${r.rootItems.length ? `，另 ${r.rootItems.length} 条未分类根条目` : '，全部条目已分类'}）：`,
        '',
        ...renderTree(r.categories, { includeDisabled }),
      ]
      if (!includeDisabled) {
        const dc = r.categories.filter((c) => !c.enabled)
        if (dc.length) lines.push('', `另有 ${dc.length} 个已停用分类未显示（kb_categories list 或 include_disabled: true 可查看）。`)
      }
      return { text: lines.join('\n') }
    },
  })

  ctx.tools.register({
    name: 'kb_search',
    description: [
      '搜索通用知识库：匹配条目的名称/摘要/标签/相关条目/所属分类（含分类标题与描述）以及**正文**；支持词元拆分与量词后缀兜底；强匹配标 ★ 排前。',
      '支持 category（分类子树过滤）与 tag（标签精确过滤）。默认忽略已停用分类（include_disabled 可包含）。',
      '命中条目自动附上 related 相关条目摘要。未命中自动留痕到待补池并附分类树索引。',
      '【使用前应先 kb_categories list / kb_list 获取分类树与索引，再用本工具缩小范围】',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词（业务词/条目名/标签/正文片段等，多个词用空格分隔，任一词命中即命中）' },
        category: { type: 'string', description: '限定分类子树（如 data 则含 data/biz-caliber 等子分类）' },
        tag: { type: 'string', description: '限定标签（条目 tags 精确包含，如 踩坑）' },
        include_disabled: { type: 'boolean', description: '是否包含已停用分类下的条目（默认 false）' },
      },
      required: ['query'],
    },
    output: textOut,
    async execute(args, exec) {
      const r = await reg()
      const raw = String(args.query || '').trim()
      if (!raw) return { text: 'query 不能为空' }
      let catErr = null
      if (args.category) {
        catErr = checkPathArg(args.category)
        if (!catErr && !r.catMap.has(args.category)) catErr = `分类「${args.category}」不存在`
      }
      if (catErr) return { text: catErr }
      const includeDisabled = args.include_disabled === true
      const tagFilter = String(args.tag || '').trim().toLowerCase()
      const out = []
      const hits = []
      for (const it of r.items) {
        if (!it.categoryPath) continue
        if (!includeDisabled && isCategoryDisabled(r.catMap, it.categoryPath)) continue
        if (args.category && !subtreeOf(args.category, it.categoryPath)) continue
        if (tagFilter && !listVal(it.meta.tags).some((t) => t.toLowerCase() === tagFilter)) continue
        const s = searchStrength(raw, itemHay(it, r.catMap))
        if (s > 0) hits.push({ it, s })
      }
      hits.sort((a, b) => (b.s - a.s) || a.it.categoryPath.localeCompare(b.it.categoryPath) || a.it.name.localeCompare(b.it.name))
      const strong = hits.filter((x) => x.s === 2).length
      if (hits.length) {
        out.push(`命中 ${hits.length} 条${strong ? `，其中 ${strong} 个强匹配` : ''}：`)
        for (const { it, s } of hits) out.push((s === 2 ? '★ ' : '· ') + itemLine(it))
      }
      const relatedHits = []
      const hitNames = new Set(hits.map((x) => x.it.name))
      for (const { it } of hits) {
        for (const rn of listVal(it.meta.related)) {
          if (hitNames.has(rn)) continue
          const relItem = r.items.find((x) => x.categoryPath && x.name === rn && (includeDisabled || !isCategoryDisabled(r.catMap, x.categoryPath)))
          if (relItem) relatedHits.push({ from: it.name, to: relItem })
        }
      }
      if (relatedHits.length) {
        out.push('', `相关条目（related，${relatedHits.length}）：`)
        for (const { from, to } of relatedHits) out.push(`- ${to.name}（来自 ${from} 的 related）｜${to.meta.summary || ''}`)
      }
      if (!out.length) {
        addPending(poolFor(exec?.agent), { keyword: raw, kind: 'unknown', source: 'search', note: args.category ? `in ${args.category}` : '' })
        const lines = [`未命中「${raw}」。已留痕到本会话待补池（kb_pending list 查看）。以下为分类树索引，请按分类浏览（kb_list category=...）找到最可能相关的条目，再 kb_get 读明细：`, '']
        lines.push(...renderTree(r.categories.filter((c) => c.enabled)))
        if (r.rootItems.length) lines.push('', `未分类根条目 ${r.rootItems.length} 条（kb_list 不带 category 时可见）。`)
        return { text: lines.join('\n') }
      }
      return { text: out.join('\n') }
    },
  })

  ctx.tools.register({
    name: 'kb_get',
    description: [
      '读取知识库中单个条目的完整正文（按 name 精确匹配，全库唯一）。',
      '命中时自动附上 related 相关条目摘要。未找到自动留痕到待补池。',
      '条目位于已停用分类时默认视为不可见（提示并可恢复）。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: '条目名（与文件名一致）' } },
      required: ['name'],
    },
    output: textOut,
    async execute(args, exec) {
      const name = String(args.name || '').trim()
      if (!name) return { text: 'name 不能为空' }
      const r = await reg()
      const item = r.items.find((x) => x.name === name)
      if (!item) {
        addPending(poolFor(exec?.agent), { keyword: name, kind: 'unknown', source: 'get' })
        return { text: `未找到「${name}」。已自动留痕到本会话待补池（kb_pending list 查看），确认后可用 kb_create 补录。` }
      }
      if (item.categoryPath && isCategoryDisabled(r.catMap, item.categoryPath)) {
        return { text: `「${name}」位于已停用分类（${item.categoryPath}，enabled: false），默认不可见。可用 kb_categories update（path=${item.categoryPath}, enabled: true）恢复后再读取。` }
      }
      let content = String(item.body || '').trim()
      const relNames = listVal(item.meta.related)
      if (relNames.length) {
        const relItems = relNames
          .map((rn) => r.items.find((x) => x.categoryPath && x.name === rn && !isCategoryDisabled(r.catMap, x.categoryPath)))
          .filter(Boolean)
        if (relItems.length) {
          content += '\n\n## 相关条目（related）\n' + relItems.map((x) => `- ${x.name}｜${x.meta.summary || ''}（kb_get name=${x.name} 读明细）`).join('\n')
        }
      }
      if (content.length > maxGetChars) content = content.slice(0, maxGetChars) + '\n…（内容超长截断）'
      return { text: `【${item.name}】分类:${item.categoryPath || '（未分类）'}｜summary:${item.meta.summary || ''}\n\n${content}` }
    },
  })

  ctx.tools.register({
    name: 'kb_categories',
    description: [
      '管理知识库分类（目录即分类，多级）。action=list 免确认；add/update/remove 需 user_approved: true。',
      '- add：按 path 新建分类目录（父级缺失自动创建，任一级目录即分类）；title/description/order 可选（会写入 categories.yml 元数据）。',
      '- update：改 title/description/order/enabled（生效开关，enabled: false 停用该分类及整棵子树）；或 new_path 重命名/移动整棵子树（目录递归移动，冲突拒绝）。',
      '- remove：仅可删除空分类（无条目且无子分类），非空返回提示。',
      '- list：完整分类树，含已停用分类（标注「已停用」）与 categories.yml 残影提示。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'update', 'remove'], description: '操作（默认 list）' },
        path: { type: 'string', description: '分类路径，如 logs/knowledge-log' },
        title: { type: 'string', description: '展示名（缺省=目录名）' },
        description: { type: 'string', description: '分类描述（参与检索）' },
        order: { type: 'number', description: '可选排序值（同类层级按 order 升序）' },
        enabled: { type: 'boolean', description: '生效开关：false=停用该分类（含子树），恢复置 true' },
        new_path: { type: 'string', description: 'action=update 时可选：重命名/移动到的目标分类路径' },
        user_approved: { type: 'boolean', description: 'add/update/remove 必填 true' },
      },
    },
    output: textOut,
    async execute(args) {
      const action = args.action || 'list'
      const r = await reg()
      if (action === 'list') {
        const lines = [
          `分类树（共 ${r.categories.length} 个分类；已停用 ${r.categories.filter((c) => !c.enabled).length} 个）：`,
          '',
          ...renderTree(r.categories, { includeDisabled: true }),
        ]
        const orphans = Object.keys(r.overlay).filter((p) => !r.catMap.has(p))
        if (orphans.length) lines.push('', 'categories.yml 残影（目录已不存在）：' + orphans.map((p) => ` ${p}`).join(''))
        const unregistered = r.categories.filter((c) => !c.hasOverlay)
        if (unregistered.length) lines.push('', `未登记元数据的分类（title 用目录名）：${unregistered.map((c) => c.path).join(', ')}`)
        return { text: lines.join('\n') }
      }
      if (args.user_approved !== true) {
        return { text: '拒绝执行：分类增删改属结构性变更，必须先向用户确认，同意后以 user_approved: true 重新调用。' }
      }
      const path = String(args.path || '').trim()
      const perr = checkPathArg(path)
      if (perr) return { text: perr }
      const overlay = r.overlay
      if (action === 'add') {
        await mkdir(join(dataDir, path), { recursive: true })
        const o = overlay[path] || {}
        if (args.title != null) o.title = String(args.title).trim()
        if (args.description != null) o.description = String(args.description).trim()
        if (args.order != null) o.order = Number(args.order)
        if (args.enabled != null) o.enabled = args.enabled
        if (Object.keys(o).length) overlay[path] = o
        await saveOverlay(dataDir, overlay)
        return { text: `已创建分类目录：${join(dataDir, path)}（父级缺失已自动创建）${Object.keys(o).length ? '；元数据已写入 categories.yml' : '；未提供元数据，title 缺省=目录名'}` }
      }
      if (!r.catMap.has(path)) return { text: `分类「${path}」不存在，无法 update/remove。可先 kb_categories add 创建。` }
      if (action === 'update') {
        if (args.new_path) {
          const nerr = checkPathArg(args.new_path)
          if (nerr) return { text: nerr }
          if (r.catMap.has(args.new_path)) return { text: `目标分类「${args.new_path}」已存在，重命名/移动被拒绝。` }
          const newParent = args.new_path.slice(0, args.new_path.lastIndexOf('/'))
          if (newParent) {
            if (!r.catMap.has(newParent)) return { text: `目标分类的父级「${newParent}」不存在。请先创建父级分类。` }
            await mkdir(join(dataDir, newParent), { recursive: true })
          }
          try {
            await rename(join(dataDir, path), join(dataDir, args.new_path))
          } catch (e) {
            return { text: `重命名/移动失败：${e.message}（原目录保留）。` }
          }
          if (overlay[path]) {
            overlay[args.new_path] = overlay[path]
            delete overlay[path]
          }
          await saveOverlay(dataDir, overlay)
          return { text: `已重命名/移动分类：${path} → ${args.new_path}（整棵子树已迁移；元数据同步）。` }
        }
        const changed = []
        const o = overlay[path] || {}
        if (args.title != null) { o.title = String(args.title).trim(); changed.push('title') }
        if (args.description != null) { o.description = String(args.description).trim(); changed.push('description') }
        if (args.order != null) { o.order = Number(args.order); changed.push('order') }
        if (args.enabled != null) { o.enabled = args.enabled; changed.push(`enabled=${args.enabled}`) }
        if (!changed.length) return { text: '未提供任何要更新的字段（title/description/order/enabled/new_path）。' }
        overlay[path] = o
        await saveOverlay(dataDir, overlay)
        return { text: `已更新分类 ${path}：${changed.join(', ')}。${args.enabled === false ? '该分类（含子树）已停用：描述层/检索/列表默认忽略；恢复用 enabled: true。' : ''}` }
      }
      if (action === 'remove') {
        const cat = r.catMap.get(path)
        const children = r.categories.filter((c) => c.path.startsWith(path + '/'))
        if (cat.directCount > 0 || children.length) {
          const parts = []
          if (cat.directCount > 0) parts.push(`${cat.directCount} 个条目`)
          if (children.length) parts.push(`${children.length} 个子分类`)
          return { text: `分类「${path}」非空（${parts.join('、')}），拒绝删除。请先把条目移动/删除、子分类删除后再试（kb_update 支持 category 变更移动条目）。` }
        }
        try {
          await rmdir(join(dataDir, path))
        } catch (e) {
          return { text: `删除失败：${e.message}（该目录可能含有隐藏文件等）。` }
        }
        delete overlay[path]
        await saveOverlay(dataDir, overlay)
        return { text: `已删除空分类：${path}。` }
      }
      return { text: `未知 action：${action}` }
    },
  })

  ctx.tools.register({
    name: 'kb_validate',
    description: [
      '按编写规范校验整个知识目录：分类树与 categories.yml 元数据一致性（残影/未登记）、条目 front-matter 完整性（name/summary/tags）、命名一致性、全库唯一、空正文、未分类根条目。',
      '新增/修改条目或分类后调用，确认符合规范（支持持续维护知识库）。',
    ].join('\n'),
    parameters: { type: 'object', properties: {} },
    output: textOut,
    async execute() {
      return { text: await runValidate() }
    },
  })

  ctx.tools.register({
    name: 'kb_pending',
    description: [
      '管理「待补池」（kb_search/kb_get 未命中自动留痕的条目队列）。',
      'action=list（默认）列出全部待补条目；action=add 手动记录一条；action=remove 删除指定条目。',
      '补录流程：向用户展示待补条目，征得同意后调用 kb_create（user_approved: true，或白名单分类免确认）写入知识，成功后自动删除对应待补条目。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove'], description: '操作（默认 list）' },
        keyword: { type: 'string', description: 'action=add 时的关键词/条目名' },
        note: { type: 'string', description: 'action=add 时的备注/上下文' },
        id: { type: 'string', description: 'action=remove 时条目 id' },
      },
    },
    output: textOut,
    async execute(args, exec) {
      const action = args.action || 'list'
      const pool = poolFor(exec?.agent)
      if (action === 'add') {
        const res = addPending(pool, { keyword: args.keyword, source: 'manual', note: args.note || '' })
        if (!res.ok) return { text: res.error }
        return { text: res.deduped ? `待补池已存在相同条目，已刷新时间戳：${res.id}` : `已记入待补池：${res.id}` }
      }
      if (action === 'remove') {
        const res = removePending(pool, args.id)
        return { text: res.ok ? `已删除待补条目：${args.id}` : res.error }
      }
      const pending = listPending(pool)
      if (!pending.length) return { text: '待补池为空。kb_search/kb_get 未命中时会自动留痕（内存、按会话隔离、不写文件）；也可用 action=add 手动记录。' }
      const lines = [`待补池（本会话 ${pending.length} 条，进程内存、重启即清空）：`, '']
      for (const p of pending) {
        const note = p.note ? `｜备注:${String(p.note).replace(/\s+/g, ' ').slice(0, 120)}` : ''
        lines.push(`- ${p.id}｜${p.keyword}｜${new Date(p.ts).toISOString()}｜source:${p.source}${note}`)
      }
      lines.push('', '提示：向用户确认后，用 kb_create 补录（user_approved: true，或白名单分类免确认）；不需要的用 action=remove 清理。')
      return { text: lines.join('\n') }
    },
  })

  ctx.tools.register({
    name: 'kb_create',
    description: [
      '新增知识条目：写入 <dataDir>/<category>/<name>.md（front-matter + 正文）并自动校验规范。',
      '必填：name（与文件名一致、全库唯一）、category（分类路径，必须已存在）、summary（一句话摘要）、tags（多标签）；可选：body（正文，缺省占位）、related/status/updated。',
      '写入门控：默认需 user_approved: true；分类在 autoApproveCategories 白名单（含前缀匹配）内可免确认自动记录；停用分类拒绝写入。',
      'from_pending 可选：传入待补条目 id，成功后自动删除。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '条目名（与文件名一致，全库唯一）' },
        category: { type: 'string', description: '目标分类路径（必须已存在，如 logs/knowledge-log）' },
        summary: { type: 'string', description: '一句话摘要（必填，列表/检索展示）' },
        tags: { type: 'string', description: '多标签，逗号分隔（必填）' },
        body: { type: 'string', description: '文件正文（缺省为占位文本）' },
        related: { type: 'string', description: '可选：相关条目名，逗号分隔' },
        status: { type: 'string', description: '可选：草稿/已审核/已废弃' },
        updated: { type: 'string', description: '可选：更新日期 YYYY-MM-DD' },
        from_pending: { type: 'string', description: '可选：待补条目 id，成功后自动删除' },
        user_approved: { type: 'boolean', description: '非白名单分类必填 true' },
      },
      required: ['name', 'category'],
    },
    output: textOut,
    async execute(args, exec) {
      const r = await reg()
      const name = String(args.name || '').trim()
      if (!ITEM_NAME_RE.test(name)) return { text: `条目名「${name}」含非法字符（仅允许中文/字母/数字/空格/._-）。` }
      if (r.items.some((it) => it.name === name)) return { text: `条目「${name}」已存在，无法重复创建（更新请用 kb_update）。` }
      const catPath = String(args.category || '').trim()
      const cerr = checkPathArg(catPath)
      if (cerr) return { text: cerr }
      if (!r.catMap.has(catPath)) return { text: `分类「${catPath}」不存在。请先 kb_categories add 创建该分类，或在文件系统创建目录。` }
      if (isCategoryDisabled(r.catMap, catPath)) return { text: `分类「${catPath}」已停用（enabled: false），拒绝写入。恢复用 kb_categories update（enabled: true）。` }
      const gate = needApproval(catPath)
      if (gate && args.user_approved !== true) return { text: gate }
      const summary = String(args.summary || '').trim()
      const tags = String(args.tags || '').trim()
      if (!summary) return { text: '缺少必填字段 summary（一句话摘要）。' }
      if (!tags) return { text: '缺少必填字段 tags（多标签，逗号分隔）。' }
      const meta = { name, summary, tags }
      for (const k of ['related', 'status', 'updated']) if (args[k] !== undefined && String(args[k]).trim() !== '') meta[k] = String(args[k]).trim()
      const body = String(args.body || '').trim() || '（待补充正文）'
      const file = join(dataDir, catPath, `${name}.md`)
      await writeFile(file, serializeFM(meta, body), 'utf8')
      const check = await runValidate()
      let removed = ''
      if (args.from_pending) {
        const rr = removePending(poolFor(exec?.agent), args.from_pending)
        if (rr.ok) removed = `\n已从本会话待补池删除：${args.from_pending}`
      }
      return { text: `已写入 ${file}${removed}\n\n${check}` }
    },
  })

  ctx.tools.register({
    name: 'kb_update',
    description: [
      '更新已有知识条目（按 name 精确匹配）。只更新传入字段，省略则保留原值。',
      'category 变更 = 把条目移动/复制到目标分类目录（目标分类必须已存在且未停用）。',
      '写入门控：默认需 user_approved: true；白名单分类可免确认；删减到缺必填字段会被拦。条目不存在时请改用 kb_create。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '待更新条目名（精确）' },
        category: { type: 'string', description: '可选：移动到目标分类路径' },
        summary: { type: 'string', description: '替换摘要' },
        tags: { type: 'string', description: '替换标签（逗号分隔）' },
        body: { type: 'string', description: '替换正文' },
        related: { type: 'string', description: '替换相关条目（传空字符串可清空）' },
        status: { type: 'string', description: '替换状态' },
        updated: { type: 'string', description: '替换更新日期' },
        user_approved: { type: 'boolean', description: '非白名单分类必填 true' },
      },
      required: ['name'],
    },
    output: textOut,
    async execute(args) {
      const r = await reg()
      const name = String(args.name || '').trim()
      const item = r.items.find((x) => x.name === name)
      if (!item) return { text: `未找到「${name}」，无法更新。请用 kb_create 新增。` }
      let targetCat = item.categoryPath
      if (args.category !== undefined) {
        const catPath = String(args.category).trim()
        const cerr = checkPathArg(catPath)
        if (cerr) return { text: cerr }
        if (!r.catMap.has(catPath)) return { text: `目标分类「${catPath}」不存在。请先 kb_categories add 创建。` }
        if (isCategoryDisabled(r.catMap, catPath)) return { text: `目标分类「${catPath}」已停用（enabled: false），拒绝写入。` }
        targetCat = catPath
      }
      const gate = needApproval(targetCat)
      if (gate && args.user_approved !== true) return { text: gate }
      const meta = { ...item.meta }
      for (const k of ['summary', 'tags', 'related', 'status', 'updated']) {
        if (args[k] !== undefined) {
          const v = String(args[k]).trim()
          if (v === '') delete meta[k]
          else meta[k] = v
        }
      }
      for (const key of ['summary', 'tags']) {
        if (meta[key] === undefined || String(meta[key]).trim() === '') return { text: `更新后缺少必填字段 ${key}。请一并提供或勿删减。` }
      }
      const oldFile = item.categoryPath ? join(dataDir, item.categoryPath, `${name}.md`) : join(dataDir, `${name}.md`)
      const file = join(dataDir, targetCat, `${name}.md`)
      const body = args.body !== undefined ? String(args.body).trim() : item.body
      await writeFile(file, serializeFM(meta, body), 'utf8')
      if (file !== oldFile) {
        try { await unlink(oldFile) } catch { /* 旧文件可能不存在 */ }
      }
      const moved = file !== oldFile ? ` → 已移动到 ${targetCat}/` : ''
      const check = await runValidate()
      return { text: `已更新 ${item.file}${moved}\n\n${check}` }
    },
  })

  async function runValidate() {
    const r = await reg()
    const issues = []
    const hints = []
    const seen = new Set()
    for (const c of r.categories) {
      if (!c.hasOverlay) hints.push(`目录「${c.path}」未在 categories.yml 登记（title 缺省=目录名，可选补登记）`)
      if (c.totalCount === 0) hints.push(`目录「${c.path}」为空（在建分类？可放 .md 或并入子目录）`)
    }
    for (const p of Object.keys(r.overlay)) {
      if (!r.catMap.has(p)) issues.push(`categories.yml 残影：分类「${p}」目录不存在）`)
    }
    for (const it of r.items) {
      const fileName = String(it.file).split('/').pop().replace(/\.md$/, '')
      if (it.name !== fileName) issues.push(`${it.file}: front-matter name「${it.name}」与文件名「${fileName}」不一致`)
      if (seen.has(it.name)) issues.push(`${it.file}: name「${it.name}」重复`)
      seen.add(it.name)
      for (const key of ['name', 'summary', 'tags']) {
        if (it.meta[key] === undefined || String(it.meta[key]).trim() === '') issues.push(`${it.file}: 缺少必填字段 ${key}`)
      }
      if (!String(it.body || '').trim()) issues.push(`${it.file}: 正文为空`)
      if (!it.categoryPath) hints.push(`根目录散落条目「${it.file}」未归入分类（建议移动进分类目录）`)
    }
    if (!r.categories.length && !r.items.length) return `知识库为空：${dataDir}`
    let text
    if (issues.length) {
      text = `校验发现 ${issues.length} 个问题：\n` + issues.map((s) => `- ${s}`).join('\n')
      if (hints.length) text += '\n\n提示（不阻塞）：\n' + hints.map((s) => `- ${s}`).join('\n')
    } else {
      text = `校验通过：${r.categories.length} 个分类（${r.categories.filter((c) => !c.enabled).length} 个已停用）、${r.items.filter((i) => i.categoryPath).length} 条已分类知识 + ${r.items.filter((i) => !i.categoryPath).length} 条未分类，全部符合规范`
      if (hints.length) text += '\n\n提示（不阻塞）：\n' + hints.map((s) => `- ${s}`).join('\n')
    }
    return text
  }
}

