# dsh-kb 项目规范

> 通用知识库（渐进式披露）插件：会话开始只注入分类树索引（描述层），明细按需经工具读取；目录即分类（多级、可启用/停用），每个知识点一个 markdown 文件。
> 仓库结构：插件源码（kb.mjs）+ bundle 补丁（cordis.patch.yml）+ 用户文档（README.md）+ 测试/迁移脚本（scripts/）+ 本规范（AGENTS.md）。

## 能力定位

- **插件职责**：host 进程内的宿主层插件（web profile bundle）。每轮 prompt 组装注入精简描述层 section（数据源路径 + 分类树索引 + 工具用法，**不铺开条目明细**，并在【硬要求】中强制第一步先 `kb_categories list` / `kb_list`）；提供 `kb_categories` / `kb_list` / `kb_search` / `kb_get` / `kb_validate` / `kb_pending` / `kb_create` / `kb_update` 共八个工具。**不 publish 任何 service**，仅消费 `systemPrompt` / `tools`。
- **目录即分类（核心语义）**：磁盘目录树是分类的唯一事实来源，路径即分类 id（可多级）；`categories.yml` 仅为**可选元数据叠加层**（title/description/order/enabled），缺失时 title=目录名、enabled=true。条目分类 = 文件所在目录（front-matter 不含 category，人工移动文件即改分类）。`kb_categories` 的 add/update(new_path)/remove 就是 mkdir / 递归 rename / rmdir，与人工文件操作永远一致。改分类逻辑时保持此语义并同步 README/描述层。
- **生效开关（enabled）**：`categories.yml` 中 `enabled: false` 停用该分类及整棵子树。停用后描述层/`kb_list`/`kb_search`/`kb_get` 默认忽略（含 related 附带）；`kb_categories list` 始终可见并标注「⛔已停用」；`include_disabled: true` 可强制查看；停用分类拒绝写入；恢复 `enabled: true` 自动生效、数据零删除。典型场景：离职/换岗后停用旧公司分类。改此逻辑时保持语义并同步 README 的「分类生效开关」章节。
- **写入门控**：`kb_create`/`kb_update` 默认需 `user_approved: true`；`autoApproveCategories`（逗号分隔分类路径，支持前缀匹配）内的分类可免确认自动记录（沿用旧「主动知识记录/踩坑必记」习惯）。`kb_categories` 的增删改始终需 `user_approved: true`（结构性变更）。停用分类拒绝写入。
- **搜索语义（kb_search）**：匹配 name/summary/tags/related/所属分类路径与分类 title/description + **正文**；支持词元拆分与量词后缀兜底；强匹配标 ★ 排前；支持 `category`（子树过滤）与 `tag`（标签过滤）；命中自动附 related 摘要；未命中自动留痕待补池并附分类树索引（不铺全量条目，防大库爆上下文）。改搜索逻辑时保持此语义并同步 README 工具表说明。
- **待补池机制**：`kb_search`/`kb_get` 未命中自动留痕到进程内存待补池（按 agent 会话隔离、不写任何文件、重启即清空），描述层提示任务收尾时经用户同意后 `kb_create` 补录。
- **知识数据**：业务内容属用户私有，**一律不进本仓库、不随 npm 包分发**。数据默认放 `~/.agents/kb`（可配置 `dataDir` 覆盖），由用户自行维护；`tests/fixtures/kb` 为合成测试数据，`scripts/migrate-legacy.mjs` 输出的种子默认写 `~/.agents/kb-test`（也不进仓库）。

## 目录结构

```
dsh-kb/
├── kb.mjs                  # 插件主入口（exports name/inject/apply），Node ESM
├── cordis.patch.yml        # bundle 补丁：插入 kb-registry 行（name 指向包名）
├── package.json            # npm 包声明（dsh.bundle.patch 指向补丁）
├── README.md               # 用户文档：安装/配置/工具/目录规范/生效开关/测试
├── AGENTS.md               # 本文件
├── LICENSE                 # MIT
├── .gitignore
├── scripts/
│   ├── smoke-test.mjs      # 无 DSH 运行时的 8 工具端到端冒烟（fixtures 或 --dataDir 迁移库）
│   └── migrate-legacy.mjs  # 旧 AGENTS.md/业务资料 → 知识库种子（默认 ~/.agents/kb-test）
└── tests/fixtures/kb/      # 合成冒烟数据：目录树 + categories.yml + 条目
```

## 开发与修改

- **改插件行为**：编辑 `kb.mjs`，保持导出形态 `export const name / inject / apply`；工具定义输出 schema 遵循 `{ type: 'object', additionalProperties: false, properties, required }` 形态（DSH 宿主 schema DSL）；`parameters` 根开放（不写 additionalProperties）。
- **事件注入安全规则**：描述层注入只能走 `system-prompt/assemble` 瀑布事件（apply 同步注册监听器）；**禁止在异步回调里调用 `ctx.systemPrompt.section()`**（上下文失效会崩掉整个 web 进程——与 dsh-sqlkb 同教训）。
- **知识目录规范同步**：改动条目 front-matter / categories.yml / 生效开关语义时，同步更新 `kb.mjs` 内 `SEED_README`、仓库 `README.md`、本文件三处，保持一致。
- **路径默认值**：`DEFAULTS.dataDir` 用 `os.homedir()` 计算（`~/.agents/kb`），不得硬编码绝对路径；用户覆盖走 profile 补丁 config。
- **本地验证**：`node --check kb.mjs scripts/smoke-test.mjs scripts/migrate-legacy.mjs`；`node scripts/smoke-test.mjs`（fixtures 全绿）；`node scripts/migrate-legacy.mjs && node scripts/smoke-test.mjs --dataDir=~/.agents/kb-test`（迁移库全绿）。
- **生成文件时注意**：kb.mjs/smoke-test.mjs 等源文件是普通 Node ESM，不要用「引号字面量转储再解码」的临时手段留在仓库里；改文件请用正常的文本编辑。

## 发布流程

1. 确认无未提交改动；`npm version patch`（或手动改 version）
2. 检查 npm 包内容：`npm pack --dry-run`（`files` 白名单：kb.mjs / cordis.patch.yml / README.md / AGENTS.md / LICENSE）
3. 发布：`npm publish --access public`
4. 打 GitHub tag：`git tag v<version> && git push origin v<version>`
5. 使用方安装：`dsh plugin --profile web add @sidleo3/dsh-kb`，重启 `dsh web`

## 多工具指令文件约定（与永辉项目一致）

- `AGENTS.md` 为唯一内容来源；同目录 `CLAUDE.md`、`CODEBUDDY.md` 用相对路径软链接指向它（`ln -s AGENTS.md CLAUDE.md`），保证 git 可移植。

## 行为约束

- 直接执行，不预先检查；改动前先读仓库现有结构与历史提交，遵循「外科手术式修改」。
- 涉及用户知识数据（`~/.agents/kb` / `~/.agents/kb-test`）的操作：默认写入需 `user_approved: true`（白名单分类除外）；只读检索可自行执行。
- 生产安装（web profile）需用户明确同意并重启 `dsh web` 生效；本地仓库内开发验证不受此限。

