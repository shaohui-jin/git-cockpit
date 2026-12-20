---
name: 画布取代状态页
overview: 口径变了——画布要取代状态页，状态页后期废弃。P0–P3 已落地：只读能力、缺失入口、一元操作、rebase 第五种连线全部在画布内实现，31 个写工具覆盖 30 个（只剩合并页独占的 2 项）。
todos:
  - id: p0-readonly
    content: 补只读能力：冲突文件分区、behind、diff / show 面板、合并预演入口
    status: completed
  - id: p1-entries
    content: 修死代码与缺失入口：新建分支、暂存全部 / 取消暂存全部、选择性 stash、附注标签
    status: completed
  - id: p2-unary
    content: 一元操作落点：stash 列表、worktree 列表、clean、reset_hard、push_force
    status: completed
  - id: p3-rebase-edge
    content: core 给 git_rebase 加 into；画布加第五种连线 rebase
    status: completed
  - id: p4-retire
    content: 状态页降级为只读跳板，验收通过后移除路由入口
    status: pending
isProject: false
---

# 画布取代状态页

## 0. 口径变化（先读）

上一版 [docs/git-ops-coverage.md](../../docs/git-ops-coverage.md) 把 11 个写工具判成「不补 / 可选」，前提是**状态页还在**，那些能力有入口。现在前提变了：

> 画布要取代状态页，状态页后期废弃。

于是判据从「画布上画得出连线吗」变成「状态页删掉之后，这个能力还有人能触发吗」。按新判据，**11 项里没有一项可以真正不补**，只是落点形态不同。

已确认的两个结构选择：

- 页面仍是**两模式**：`工作区` / `画布`。历史折叠进工作区侧栏，不单开第三模式。
- 高风险四项：`rebase` 做成**画布第五种连线**，其余三项走菜单。

---

## 1. 页面结构（两模式）

### 1.1 工作区模式 = 状态页「工作区」+「历史」

吃掉状态页这两块：文件换区、差异监视器、提交 / Stash、记录四 Tab（stash / backup / worktree / reflog）、提交历史列表。

```
┌──────────┬────────────────────────────┬──────────────────────┐
│ 分支候选  │  暂存                      │  提交 / Stash         │
│ (220px)  │  更改                      │  ─────────────────   │
│          │  冲突  ← 新增               │  [差异][记录][历史]   │
│          │                            │  ← Tab 组新增         │
└──────────┴────────────────────────────┴──────────────────────┘
```

- 中列新增「冲突」分区：来自 `status.conflicted`，当前代码里这批文件**两处都不显示**（`readSnapshot` 只拼 `unstaged + untracked`，核心层已把 `conflicted` 从 `unstaged` 排除）
- 冲突行可拖到「暂存」= `git_add` 标记已解决（人自己在编辑器改完后收尾），**不提供选边**
- 右栏下方 Tab 组：
  - **差异**：复用 `DiffViewer`，数据走 `api.getDiff(id, { path, staged })` / `api.getShow(id, hash)`
  - **记录**：复用状态页那四个分页（stash / 备份 / worktree / reflog），数据走 `listStashes` / `listBackups` / `listWorktrees` / `getReflog`
  - **历史**：复用 `CommitHistory`，但只保留提交列表 + 选中看 diff；分支图不放（画布上已有卡片）

### 1.2 画布模式 = 现状 + 第五种连线

不变的部分：左栏右键入队（`direct`）、连线入队、执行全部、已执行记录。

新增：`rebase` 连线。

---

## 2. 写操作：11 项的落点

| 工具 | 落点 | 形态 | 备注 |
| --- | --- | --- | --- |
| `git_push_force` | 左栏右键「强制推送」 | 入队 | 确认框带备份分支勾选，`risk: high` |
| `git_rebase` | 画布连线（第五种） | 入队 | **需先给 core 加 `into`**，见 §4 |
| `git_stash_apply` | 右栏「记录」→ stash 分页，行内「应用」 | 即时执行 | 走 `useToolAction` |
| `git_stash_pop` | 同上，行内「弹出」 | 即时执行 | |
| `git_stash_drop` | 同上，行内「删除」 | 即时执行 | 二次确认 |
| `git_worktree_add` | 右栏「记录」→ worktree 分页，顶部「添加」 | 即时执行 | 弹路径 + 起点输入框 |
| `git_worktree_remove` | 同上，行内「移除」 | 即时执行 | 二次确认，主工作区不可移除 |
| `git_reset_hard` | 左栏右键「硬重置到这条分支」+ 卡片提交行右键「重置到此提交」 | 入队 | `risk: dangerous`，确认框带备份 |
| `git_clean` | 工具条「更多」菜单 | 入队 | 全仓级，无参数；确认框列出将被删的未跟踪文件 |
| `git_apply_resolve` | 不落画布 | 保持合并页 | 状态页本来也没有，不受影响 |
| `git_mr_create` | 不落画布 | 保持合并页 | 同上 |

`git_apply_resolve` / `git_mr_create` 这两项确实不算缺口——它们在合并页，状态页从来没有。

### 2.1 左栏右键菜单的最终形态

| 节点类型 | 菜单项 |
| --- | --- |
| 当前分支 | 拉取 / 推送 / **强制推送** / 抓取 / **清理未跟踪** |
| 远程分支 | 检出为本地分支 / 合并到当前分支 / 抓取 / 拉取到本地分支 |
| 普通本地分支 | 检出 / 合并到当前分支 / 推送 / **强制推送** / 拉取 / 抓取 / 打标签 / **新建分支…** / 删除 / 强制删除 / **硬重置到这条分支** |

`新建分支…` 补的是死代码：`createBranch()` 已经存在（`DragBoardView.vue:2101`），但没有任何菜单项把 `askDialog.kind` 设成 `'branch'`，只有 `'tag'` 会打开对话框。

---

## 3. 只读能力：12 项的落点

| 能力 | 状态页 | 画布现状 | 落点 |
| --- | --- | --- | --- |
| 冲突文件列表 | 有 | 无 | 中列「冲突」分区（§1.1） |
| 落后上游 `behind` | 有 | 无 | 卡片头部 `↓n`、工具条当前分支、左栏行尾 |
| 文件差异 diff | 有 | 无 | 右栏「差异」Tab；点文件行触发 |
| 提交详情 show | 有 | 无 | 点提交行 → 差异 Tab 显示该提交 |
| 合并预演 | 有 | 无入口 | 卡片右键「预演合并」+ 连线入队前预检 |
| 提交历史列表 | 有 | 部分 | 右栏「历史」Tab（§1.1） |
| 分支图 | 有 | 部分 | 保持现状（画布卡片已表达分支关系） |
| stash 列表 | 有 | 无 | 右栏「记录」→ stash |
| worktree 列表 | 有 | 无 | 右栏「记录」→ worktree |
| 备份列表 | 有 | 无 | 右栏「记录」→ 备份 |
| reflog | 有 | 无 | 右栏「记录」→ reflog |
| MR 准备信息 | 有 | 无 | 不补，合并页负责 |

`behind` 的数据源已经有了：`BranchInfo.behind`（`packages/core/src/types.ts:159`），只是 `DragBoardView` 的 `BranchMeta` 没存这个字段，`readSnapshot` 里补一行即可。

---

## 4. core 层改动（唯一需要动后端的一处）

`git_rebase` 现在只能变基当前分支：

```ts
// packages/core/src/gitService.ts:1526
async rebase(branchName: string, options: { dryRun?: boolean } = {}): Promise<WritePreview | string>
```

要做成连线（`from` 变基到 `to`），需要：

1. `packages/core/src/capabilities/schemas.ts` 的 `GitRebaseSchema` 加 `into: z.string().optional()`，描述与 `GitMergeSchema` 对齐
2. `packages/core/src/capabilities/git/rebase.ts` 透传 `into`
3. `gitService.rebase()` 加 `into` 参数，内部走已有的 `runOnBranch`（`gitService.ts:1104`）

**与另外四种连线语义相反，实现时别搞混：**

| 连线 | 方向 | 谁被改 |
| --- | --- | --- |
| merge / pull / cherry_pick | `from` → `to` | **`to`** 前进 |
| rebase | `from` → `to` | **`from`** 被重写，`to` 不动 |

所以 rebase 连线要：
- 标签写「变基到 to」，不只写「变基」
- 用独立颜色（避开合并紫 / 推送青 / 拉取绿 / 拣选黄）
- 确认框明确写「将重写 `from` 的提交历史」
- 若 `from` 正是当前 HEAD，`runOnBranch` 会走主工作区路径——这是唯一会动主工作区的连线，确认框要额外提示

---

## 5. 顺带必须修的（状态页一删就没人管）

这些之前记在「毛刺」里，现在升级为阻塞项：

| 问题 | 位置 | 修法 |
| --- | --- | --- |
| `createBranch()` 是死代码 | `DragBoardView.vue:2101` | 左栏右键加「新建分支…」，`askDialog.kind = 'branch'` |
| 没有一键暂存全部 | 工作区中列 | 两个分区头部加「全选 → 暂存 / 取消暂存」按钮，对齐状态页 `stageAll` / `unstageAll` |
| 选择性 stash 不支持 | `DragBoardView.vue:2090` 的 `doStash()` | 传 `paths: pickedFiles`，对齐状态页的勾选 stash |
| 附注标签不支持 | `DragBoardView.vue:2126` 的 `createTag()` | `askDialog` 加 message 输入，`params.message` |
| 拣选 / 合并不检查 `operation` | `queuedFor()` / `enqueueDirect()` | 工作区卡在 merge / rebase / cherry-pick 时禁止入队并提示 |

---

## 6. 分阶段

| 阶段 | 内容 | 产出 |
| --- | --- | --- |
| P0 | 补只读：冲突分区、`behind`、差异 / 历史 Tab、合并预演入口 | 状态页只读能力等价 |
| P1 | 修入口：新建分支、暂存全部、选择性 stash、附注标签、`operation` 拦截 | 死代码变活，补齐状态页写操作的细粒度 |
| P2 | 一元操作：记录四 Tab（stash / worktree / 备份 / reflog）+ `clean` / `reset_hard` / `push_force` | 写操作 31 项全覆盖（除合并页独占 2 项） |
| P3 | core 加 `git_rebase.into`，画布加 rebase 连线 | 画布独有能力成立 |
| P4 | 状态页降级：`/status` 从底栏移除，路由重定向到 `/drag?mode=workspace` | 状态页退出主路径 |

P0 必须先做：否则状态页一删，冲突文件在界面上完全不可见。

---

## 7. 验收口径

- 写操作：每项能触发、有 dry-run 预览、取消不产生改动
- 高风险三项（`clean` / `reset_hard` / `push_force`）+ rebase：确认框有「是否备份分支」，执行后备份确实生成
- 只读：冲突文件数、`behind` 数与 `git status` / `git branch -vv` 一致
- 等价验收：打开状态页与画布工作区模式，同一仓库下逐项对照，画布不能少任何一项
- 边界态：后端离线 / 无仓 / 仓丢失 / 工作区卡在 merge 或 rebase / 分支已被别的 worktree 检出
