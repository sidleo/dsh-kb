// dsh-kb 旧知识迁移：AGENTS.md + .agents/永辉资料 → 通用知识库种子（目录树 + 条目 + categories.yml）。
// 用法：node scripts/migrate-legacy.mjs [--target=目录] [--source=项目根]
// 默认 target=~/.agents/kb-test，source=/Users/zhang3/yh_zhang3。
// 幂等：覆盖同名条目与 categories.yml；不删除目标目录其他内容。
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

function parseArgv() {
  const out = {}
  for (const a of process.argv.slice(2)) {
    const i = a.indexOf('=')
    if (a.startsWith('--') && i > 0) out[a.slice(2, i)] = a.slice(i + 1)
  }
  return out
}

const ARGS = parseArgv()
const SOURCE = ARGS.source || '/Users/zhang3/yh_zhang3'
const TARGET = ARGS.target || join(homedir(), '.agents', 'kb-test')

// 分类树定义：path -> {title, description, order}
const CATEGORIES = {
  'data': { title: '数据', description: '指标口径、组织架构等业务数据知识', order: 10 },
  'data/biz-caliber': { title: '业务口径', description: '指标定义、计算口径、数据来源', order: 11 },
  'data/org': { title: '组织架构', description: '品类架构、区域架构、门店维度', order: 12 },
  'infra': { title: '基础设施', description: '服务器、调度与看板管道', order: 20 },
  'infra/server': { title: '服务器与管道', description: '4楼服务器等基础设施', order: 21 },
  'my-info': { title: '我的信息', description: '个人职责、权限与工作环境', order: 30 },
  'logs': { title: '日志', description: '日常积累与踩坑经验', order: 40 },
  'logs/knowledge-log': { title: '知识日志', description: '日常积累、经验技巧与踩坑（自动记录白名单示例）', order: 41 },
  'rules': { title: '规范', description: '工作流与 SQL 规范', order: 50 },
  'rules/workflow': { title: '工作流规范', description: '黄金三步法、主动知识读写、行为约束、自检清单', order: 51 },
  'rules/sql-style': { title: 'SQL 规范', description: 'SQL 风格、引擎选择与错误处理、文件头模板', order: 52 },
  'tooling': { title: '工具能力', description: '可用工具与参考文档', order: 60 },
}

const ITEM_TAGS = {
  'data/biz-caliber': '业务口径, 指标, 永辉',
  'data/org': '组织架构, 永辉',
  'infra/server': '基础设施, 服务器, 调度',
  'my-info': '我的信息, 职责',
  'logs/knowledge-log': '知识日志, 永辉',
  'rules/workflow': '规范, 工作流',
  'rules/sql-style': 'SQL, 规范',
  'tooling': '工具, 参考',
}

function sanitizeName(s) {
  return String(s)
    .replace(/[\\/:*?"<>|「」『』（）()·,，]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || '未命名'
}

function frontMatter(meta, body) {
  const norm = (v) => String(v).replace(/\s*,\s*/g, ', ').trim()
  const lines = ['---']
  for (const k of ['name', 'summary', 'tags']) {
    if (meta[k]) lines.push(k + ': ' + norm(meta[k]))
  }
  lines.push('---', '')
  return lines.join('\n') + String(body || '').trim() + '\n'
}

function firstLine(text) {
  for (const line of String(text).split('\n')) {
    const t = line.replace(/^#+\s*/, '').trim()
    if (t) return t.slice(0, 100)
  }
  return ''
}

function splitSections(text) {
  const lines = String(text || '').split('\n')
  const out = []
  let cur = null
  for (const line of lines) {
    const m = /^###\s+(.+)$/.exec(line)
    if (m) {
      if (cur) out.push(cur)
      cur = { title: m[1].trim(), body: [] }
    } else if (cur) {
      cur.body.push(line)
    }
  }
  if (cur) out.push(cur)
  return out.map((s) => ({ title: s.title, body: s.body.join('\n').trim() })).filter((s) => s.title)
}

async function readLegacy(rel) {
  try {
    return await readFile(join(SOURCE, rel), 'utf8')
  } catch (e) {
    console.warn('跳过（读不到）：' + rel + ' (' + e.message + ')')
    return null
  }
}

async function writeItem(catPath, name, summary, tags, body, seen) {
  let nm = sanitizeName(name)
  let key = nm
  let n = 2
  while (seen.has(key)) {
    key = nm + ' ' + n
    n += 1
  }
  seen.add(key)
  const dir = join(TARGET, catPath)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, key + '.md'), frontMatter({ name: key, summary, tags }, body), 'utf8')
  return key
}

async function main() {
  await mkdir(TARGET, { recursive: true })
  const seen = new Set()
  const counts = {}

  // 1) 永辉资料文件 → 整文件成条（索引文档.md 已由本知识库自身的索引取代，跳过）
  const fileItems = [
    ['品类架构', 'data/org', '品类架构.md', '品类组织架构：事业部→部类→管理部类→商行→课组'],
    ['区域架构', 'data/org', '区域架构.md', '区域组织架构：支持中心→管理大区'],
    ['我的信息', 'my-info', '我的信息.md', '个人角色、负责范围、日常工作'],
    ['4楼服务器', 'infra/server', '4楼服务器.md', '4楼服务器（10.1.105.9）用途、服务与任务清单'],
  ]
  for (const [display, catPath, rel, fallback] of fileItems) {
    const text = await readLegacy(join('.agents', '永辉资料', rel))
    if (!text) continue
    const key = await writeItem(catPath, display, firstLine(text) || fallback, ITEM_TAGS[catPath], text, seen)
    counts[catPath] = (counts[catPath] || 0) + 1
    console.log('  条目: ' + catPath + '/' + key)
  }

  // 2) 业务口径 → 按 ### 小节拆条（拆不出则整体成条）
  const caliber = await readLegacy(join('.agents', '永辉资料', '业务口径.md'))
  if (caliber) {
    const secs = splitSections(caliber)
    if (secs.length) {
      for (const s of secs) {
        const key = await writeItem('data/biz-caliber', s.title, firstLine(s.body) || s.title, ITEM_TAGS['data/biz-caliber'], s.body, seen)
        counts['data/biz-caliber'] = (counts['data/biz-caliber'] || 0) + 1
        console.log('  条目: data/biz-caliber/' + key)
      }
    } else {
      const key = await writeItem('data/biz-caliber', '业务口径汇总', firstLine(caliber), ITEM_TAGS['data/biz-caliber'], caliber, seen)
      counts['data/biz-caliber'] = 1
      console.log('  条目: data/biz-caliber/' + key)
    }
  }

  // 3) 知识日志 → 按 ### 小节拆条
  const log = await readLegacy(join('.agents', '永辉资料', '知识日志.md'))
  if (log) {
    const secs = splitSections(log)
    for (const s of secs) {
      const title = '知识日志 ' + s.title
      const tags = ITEM_TAGS['logs/knowledge-log'] + (s.title.match(/坑|踩/) ? ', 踩坑' : '')
      const key = await writeItem('logs/knowledge-log', title, firstLine(s.body) || title, tags, s.body, seen)
      counts['logs/knowledge-log'] = (counts['logs/knowledge-log'] || 0) + 1
      console.log('  条目: logs/knowledge-log/' + key)
    }
  }

  // 4) AGENTS.md 章节 → 规范/工具类条目
  const agents = await readLegacy('AGENTS.md')
  if (agents) {
    const rules = [
      ['主动知识读取', 'rules/workflow', '主动知识读取规则：命中场景先检索对应知识再动手'],
      ['主动知识记录', 'rules/workflow', '主动知识记录规则：有价值的信息自动写入对应分类'],
      ['黄金三步法', 'rules/workflow', '探查→编写→测试 三步法（不可跳过）'],
      ['多工具指令文件', 'rules/workflow', 'AGENTS.md 为唯一内容源，CLAUDE/CODEBUDDY 软链接'],
      ['行为约束', 'rules/workflow', '直接执行、先 LIMIT 预览、踩坑必记'],
      ['交付自检清单', 'rules/workflow', 'SQL 交付前逐项自检：正确性/流程/性能'],
      ['路径约定', 'rules/workflow', '.agents/ 路径相对于项目根解析'],
      ['SQL 风格', 'rules/sql-style', '前置逗号、关键字小写、聚合单独行、4 空格缩进等'],
      ['引擎与错误处理', 'rules/sql-style', '探查用 impala、大表用 hive、超时切异步等'],
      ['能力与工具', 'tooling', 'OLAP/编程/飞书/知识检索/报表生成能力清单'],
    ]
    for (const [title, catPath, summary] of rules) {
      const i = agents.indexOf('## ' + title)
      if (i < 0) continue
      const rest = agents.slice(i + ('## ' + title).length)
      const j = rest.indexOf('\n## ')
      const body = (j >= 0 ? rest.slice(0, j) : rest).trim()
      if (!body) continue
      const key = await writeItem(catPath, title, summary, ITEM_TAGS[catPath], body, seen)
      counts[catPath] = (counts[catPath] || 0) + 1
      console.log('  条目: ' + catPath + '/' + key)
    }
  }

  // 5) categories.yml
  const lines = ['categories:']
  for (const p of Object.keys(CATEGORIES)) {
    const c = CATEGORIES[p]
    lines.push('  ' + p + ':')
    lines.push('    title: ' + c.title)
    lines.push('    description: ' + c.description)
    lines.push('    order: ' + c.order)
  }
  await writeFile(join(TARGET, 'categories.yml'), lines.join('\n') + '\n', 'utf8')

  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  console.log('')
  console.log('迁移完成 → ' + TARGET)
  console.log('分类：' + Object.keys(CATEGORIES).length + ' 个；条目：' + total + ' 条')
  console.log('自检：node scripts/smoke-test.mjs --dataDir=' + TARGET)
}

await main()
