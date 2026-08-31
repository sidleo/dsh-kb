/**
 * dsh-kb 冒烟测试：无 DSH 运行时，用 stub ctx 驱动 8 个工具做端到端断言。
 * 用法：
 *   node scripts/smoke-test.mjs                        # 合成 fixtures（频繁临时副本）
 *   node scripts/smoke-test.mjs --dataDir=<目录>        # 对指定数据目录（如迁移库）跑迁移断言
 */
import { apply } from '../kb.mjs'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(__dirname, '..', 'tests', 'fixtures', 'kb')

let passed = 0
let failed = 0
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  ok   ${name}`) }
  else { failed++; console.error(`FAIL  ${name}${extra ? '\n       ' + extra : ''}`) }
}
const has = (text, needle) => String(text).includes(needle)

function makeApp(config) {
  const tools = new Map()
  let listener = null
  const agent = {}
  const ctx = {
    on(evt, fn) { if (evt === 'system-prompt/assemble') listener = fn },
    tools: { register(def) { tools.set(def.name, def) } },
    async assemble() {
      const assembly = { sections: [] }
      if (listener) await listener(assembly, {}, async () => {})
      return assembly
    },
    async run(name, args = {}) {
      const def = tools.get(name)
      if (!def) throw new Error('tool not registered: ' + name)
      return def.execute(args, { agent })
    },
  }
  apply(ctx, config)
  return ctx
}

const AUTO = 'logs/knowledge-log'

async function fixtureSuite() {
  console.log('== fixtures 冒烟（临时副本）==')
  const work = await mkdtemp(join(tmpdir(), 'kb-smoke-'))
  await cp(FIXTURES, work, { recursive: true })
  const app = makeApp({ dataDir: work, cacheTtlMs: 0, autoApproveCategories: AUTO })
  try {
    const asm = await app.assemble()
    const section = asm.sections.find((s) => s.name === 'kb-registry')
    check('描述层 section 注入', Boolean(section))
    if (section) {
      check('描述层含分类树', has(section.text, '业务口径 (data/biz-caliber)'), section.text.slice(0, 200))
      check('描述层不含条目明细', !has(section.text, '销售额口径'))
    }
    const cats = await app.run('kb_categories', { action: 'list' })
    check('kb_categories list 显示分类', has(cats.text, 'data/biz-caliber'))
    check('kb_categories list 显示已停用计数', has(cats.text, '已停用 0 个'))
    const tree = await app.run('kb_list')
    check('kb_list 树含子树聚合条目数', has(tree.text, '3 条'), tree.text.slice(0, 300))
    const sub = await app.run('kb_list', { category: 'data' })
    check('kb_list 子树列出条目', has(sub.text, '销售额口径') && has(sub.text, '品类架构'))
    const s1 = await app.run('kb_search', { query: '销售额' })
    check('kb_search 关键词命中', has(s1.text, '销售额口径') && has(s1.text, '★'), s1.text)
    const s2 = await app.run('kb_search', { query: 'restore_sales_amt' })
    check('kb_search 正文字段匹配', has(s2.text, '销售额口径'), s2.text)
    const s3 = await app.run('kb_search', { query: '客单', tag: '踩坑' })
    check('kb_search 标签过滤后未命中', has(s3.text, '未命中') || !has(s3.text, '客单价口径'), s3.text.slice(0, 200))
    const s4 = await app.run('kb_search', { query: '踩坑' })
    check('kb_search 命中踩坑条目', has(s4.text, '踩坑-join膨胀'))
    const s5 = await app.run('kb_search', { query: '品类', category: 'logs' })
    check('kb_search 子树过滤生效', has(s5.text, '未命中'), s5.text.slice(0, 200))
    const miss = await app.run('kb_search', { query: '不存在的词' })
    check('kb_search 未命中附分类树', has(miss.text, '未命中') && has(miss.text, '业务口径'))
    const pend = await app.run('kb_pending', { action: 'list' })
    check('待补池留痕', has(pend.text, '不存在的词'))
    const pendRm = await app.run('kb_pending', { action: 'remove', id: '1_unknown' })
    check('待补池删除', has(pendRm.text, '已删除'), pendRm.text)
    const got = await app.run('kb_get', { name: '客单价口径' })
    check('kb_get 命中且附 related', has(got.text, '客单价') && has(got.text, '销售额口径'), got.text.slice(0, 200))
    const gotMiss = await app.run('kb_get', { name: '不存在条目' })
    check('kb_get 未找到留痕', has(gotMiss.text, '未找到'))
    const c1 = await app.run('kb_create', { name: '测试条目A', category: 'my-info', summary: '测试', tags: '测试' })
    check('非白名单无 user_approved 拒绝', has(c1.text, '拒绝执行'), c1.text)
    const c2 = await app.run('kb_create', { name: '测试条目A', category: 'my-info', summary: '测试', tags: '测试', user_approved: true })
    check('非白名单 user_approved 成功', has(c2.text, '已写入') && has(c2.text, '校验通过'), c2.text)
    const c3 = await app.run('kb_create', { name: '自动记录条目', category: 'logs/knowledge-log', summary: '白名单自动记录', tags: '白名单' })
    check('白名单分类免确认自动记录', has(c3.text, '已写入') && has(c3.text, '校验通过'), c3.text)
    const c4 = await app.run('kb_create', { name: '重复条目', category: 'my-info', summary: 'x', tags: 'x', user_approved: true })
    const c5 = await app.run('kb_create', { name: '重复条目', category: 'my-info', summary: 'x', tags: 'x', user_approved: true })
    check('重复 name 拒绝', has(c5.text, '已存在'))
    const badCat = await app.run('kb_create', { name: 'x', category: 'no/such', summary: 'x', tags: 'x', user_approved: true })
    check('不存在分类拒绝', has(badCat.text, '不存在'))
    const u1 = await app.run('kb_update', { name: '自动记录条目', body: '更新后的正文', user_approved: true })
    check('kb_update 正文替换', has(u1.text, '已更新'), u1.text)
    const g1 = await app.run('kb_get', { name: '自动记录条目' })
    check('更新后正文生效', has(g1.text, '更新后的正文'))
    const mv = await app.run('kb_update', { name: '测试条目A', category: 'data/org', user_approved: true })
    check('kb_update 移动分类', has(mv.text, '已移动到'), mv.text)
    const oldGone = await app.run('kb_get', { name: '测试条目A' })
    check('移动后分类=data/org', has(oldGone.text, '分类:data/org'))
    const catAdd = await app.run('kb_categories', { action: 'add', path: 'projects', title: '项目', description: '项目相关', user_approved: true })
    check('kb_categories add 建目录', has(catAdd.text, '已创建分类目录'))
    const catAdd2 = await app.run('kb_categories', { action: 'add', path: 'projects/alpha', user_approved: true })
    check('kb_categories 子分类自动建父级', has(catAdd2.text, 'projects/alpha'))
    const catRename = await app.run('kb_categories', { action: 'update', path: 'projects', new_path: 'projects2', user_approved: true })
    check('kb_categories 重命名子树', has(catRename.text, 'projects2'), catRename.text)
    const catTit = await app.run('kb_categories', { action: 'update', path: 'projects2', title: '项目二', description: '改名后的项目', user_approved: true })
    check('kb_categories 更新元数据', has(catTit.text, 'title'))
    const catRmNonEmpty = await app.run('kb_categories', { action: 'remove', path: 'data', user_approved: true })
    check('非空分类删除被拒', has(catRmNonEmpty.text, '拒绝删除'), catRmNonEmpty.text)
    const catRmSub = await app.run('kb_categories', { action: 'remove', path: 'projects2/alpha', user_approved: true })
    check('空子分类删除成功', has(catRmSub.text, '已删除'), catRmSub.text)
    const catRmEmpty = await app.run('kb_categories', { action: 'remove', path: 'projects2', user_approved: true })
    check('空分类删除成功', has(catRmEmpty.text, '已删除'), catRmEmpty.text)
    const off = await app.run('kb_categories', { action: 'update', path: 'data/org', enabled: false, user_approved: true })
    check('停用分类生效', has(off.text, '已停用'), off.text)
    const offSearch = await app.run('kb_search', { query: '品类' })
    check('停用后默认检索忽略', has(offSearch.text, '未命中'), offSearch.text)
    const offList = await app.run('kb_list', { category: 'data/org' })
    check('停用后 kb_list 默认隐藏', has(offList.text, '已停用'))
    const offGet = await app.run('kb_get', { name: '品类架构' })
    check('停用后 kb_get 不可见', has(offGet.text, '已停用分类'))
    const offCreate = await app.run('kb_create', { name: 'x', category: 'data/org', summary: 'x', tags: 'x', user_approved: true })
    check('停用分类拒绝写入', has(offCreate.text, '已停用'), offCreate.text)
    const offIncl = await app.run('kb_list', { include_disabled: true })
    check('include_disabled 显示已停用', has(offIncl.text, '⛔已停用'), offIncl.text)
    await app.run('kb_categories', { action: 'update', path: 'data/org', enabled: true, user_approved: true })
    const onSearch = await app.run('kb_search', { query: '品类' })
    check('恢复后检索生效', has(onSearch.text, '品类架构'), onSearch.text)
    const val = await app.run('kb_validate')
    check('kb_validate 通过', has(val.text, '校验通过'), val.text)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

async function migratedSuite(dataDir) {
  console.log('== 迁移库冒烟 ==')
  const app = makeApp({ dataDir, cacheTtlMs: 0, autoApproveCategories: AUTO })
  const asm = await app.assemble()
  const section = asm.sections.find((s) => s.name === 'kb-registry')
  check('迁移库描述层注入', Boolean(section))
  if (section) check('迁移库分类树含业务口径', has(section.text, '业务口径'))
  const cats = await app.run('kb_categories', { action: 'list' })
  check('迁移库分类树列表', has(cats.text, 'data/biz-caliber') && has(cats.text, 'rules/sql-style'), cats.text.slice(0, 400))
  const q1 = await app.run('kb_search', { query: '商行' })
  check('迁移检索「商行」命中', has(q1.text, '命中'), q1.text.slice(0, 300))
  const q2 = await app.run('kb_search', { query: '有货率' })
  check('迁移检索「有货率」命中', has(q2.text, '命中'), q2.text.slice(0, 300))
  const q3 = await app.run('kb_search', { query: '4楼服务器' })
  check('迁移检索「4楼服务器」命中', has(q3.text, '命中'), q3.text.slice(0, 300))
  const q4 = await app.run('kb_search', { query: 'SQL 风格' })
  check('迁移检索「SQL 风格」命中', has(q4.text, '命中'), q4.text.slice(0, 300))
  const val = await app.run('kb_validate')
  check('迁移库校验通过', has(val.text, '校验通过'), val.text.slice(0, 400))
  const c1 = await app.run('kb_create', { name: 'smoke-自动记录', category: 'logs/knowledge-log', summary: '冒烟测试', tags: '冒烟' })
  check('迁移库白名单免确认创建', has(c1.text, '已写入'), c1.text)
  await rm(join(dataDir, 'logs/knowledge-log/smoke-自动记录.md'), { force: true })
  const c2 = await app.run('kb_create', { name: 'smoke-拒绝', category: 'rules/workflow', summary: '冒烟', tags: '冒烟' })
  check('迁移库非白名单无确认拒绝', has(c2.text, '拒绝执行'), c2.text)
  const c3 = await app.run('kb_create', { name: 'smoke-确认', category: 'rules/workflow', summary: '冒烟', tags: '冒烟', user_approved: true })
  check('迁移库 user_approved 创建成功', has(c3.text, '已写入'), c3.text)
  await rm(join(dataDir, 'rules/workflow/smoke-确认.md'), { force: true })
  const needle = 'SQL 风格｜rules/sql-style'
  await app.run('kb_categories', { action: 'update', path: 'rules/sql-style', enabled: false, user_approved: true })
  const q5 = await app.run('kb_search', { query: 'SQL 风格' })
  check('迁移库停用后该条检索忽略', !has(q5.text, needle), q5.text.slice(0, 200))
  await app.run('kb_categories', { action: 'update', path: 'rules/sql-style', enabled: true, user_approved: true })
  const q6 = await app.run('kb_search', { query: 'SQL 风格' })
  check('迁移库恢复后该条检索命中', has(q6.text, needle), q6.text.slice(0, 200))
}

const arg = process.argv.find((a) => a.startsWith('--dataDir='))
if (arg) await migratedSuite(resolve(arg.slice('--dataDir='.length)))
else await fixtureSuite()

console.log(`\n结果：${passed} 通过，${failed} 失败`)
if (failed) process.exit(1)

