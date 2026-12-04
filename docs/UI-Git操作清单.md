# UI 侧 Git 操作清单（验收用）

> **用途**：拖拽画布做完后，按这份清单逐项验收「UI 上的 Git 操作一个都不能少」。
> **口径**：只列 **UI 真正会执行的写操作**与**只读查询**，不列 MCP 独占工具。
> **核对方式**：从 `packages/core/src/capabilities/git/*.ts` 的工具目录（共 52 个）反查 `packages/web/src` 的调用点，逐个确认。
> **配套**：[拖拽页方案.md](./拖拽页方案.md) §9 验收总表。

---

## 0. 三条必须先分清的口径

这三条搞错会让验收表失真：

**① 工具调用 ≠ UI 操作。** 合并预演、矩阵扫描、合入顺序走的是 **REST 只读接口**（`GET /api/repos/:id/merge-*`），不经 `executeTool`。它们不进操作日志、不算写操作。对应工具（`git_merge_preview` / `git_merge_rehearse` / `git_merge_survey` / `git_merge_order` / `git_merge_blame`）在 Web 侧**没有工具调用点**。

**② `SettingsView.vue` 里的工具名是清单，不是调用。** 那里只是把工具按「写入 / 同步 / 只读」分组渲染给用户看权限开关，不执行。所以只读工具（`git_status` / `git_diff` / `git_show` / `git_graph` …）在 Web 里全部走 REST，**不产生日志**。

**③ 列表类工具 Web 侧不用。** `git_branch_list` / `git_tag_list` / `git_remote_list` / `git_stash_list` / `git_worktree_list` / `git_job_list` / `git_job_get` / `git_job_cancel` 在 Web 里都由 REST（`/branches` `/tags` `/remotes` `/stashes` `/worktrees` `/api/jobs`）替代。

---

## 1. 写操作全景（UI 可触发，共 31 个）

按页面归组。「拖拽」列指 `/drag` 目前是否已有对应连线/按钮。

### 1.1 工作区 / 暂存（StatusView）

| 工具          | 入口                                   | 风险  | 需确认 | 拖拽有         |
| ------------- | -------------------------------------- | ----- | ------ | -------------- |
| `git_add`     | 文件行内「暂存」、暂存全部、更改树勾选 | write | 是     | 有（文件换区） |
| `git_unstage` | 文件行内「取消暂存」、取消暂存全部     | write | 是     | 有（文件换区） |
| `git_commit`  | 工具栏「提交 Commit」对话框            | write | 是     | **无**         |
| `git_stash`   | 「Stash」按钮，可含未跟踪、可选定文件  | write | 是     | **无**         |

### 1.2 Stash 记录（StatusView「记录」卡片）

| 工具              | 入口             | 风险  | 需确认 | 拖拽有 |
| ----------------- | ---------------- | ----- | ------ | ------ |
| `git_stash_apply` | stash 行「应用」 | write | 是     | **无** |
| `git_stash_pop`   | stash 行「弹出」 | write | 是     | **无** |
| `git_stash_drop`  | stash 行「删除」 | write | 是     | **无** |

> stash 行「差异」用 `git_stash_show`，是只读，见 §2。

### 1.3 分支 / 标签（StatusView 分支树与工具栏）

| 工具                      | 入口                                                                      | 风险          | 需确认    | 拖拽有 |
| ------------------------- | ------------------------------------------------------------------------- | ------------- | --------- | ------ |
| `git_checkout`            | 双击分支、右键「切换」、右键远程「检出为本地分支」、备份检出、reflog 检出 | write         | 是        | **无** |
| `git_branch_create`       | 「新建分支」对话框                                                        | write         | 是        | **无** |
| `git_branch_delete`       | 右键「删除」                                                              | write         | 是        | **无** |
| `git_branch_delete_force` | 右键「强制删除」                                                          | **dangerous** | 是 + 备份 | **无** |
| `git_tag_create`          | 「打标签」对话框                                                          | write         | 是        | **无** |

### 1.4 同步（StatusView / MergeView / DragBoardView）

| 工具             | 入口                                           | 风险          | 需确认    | 拖拽有                |
| ---------------- | ---------------------------------------------- | ------------- | --------- | --------------------- |
| `git_fetch`      | 状态页工具栏、分支树右键「抓取」；拖拽页工具条 | write         | 是        | 有（工具条按钮）      |
| `git_pull`       | 状态页工具栏、当前分支右键                     | write         | 是        | 有（远程卡 → 本地卡） |
| `git_push`       | 状态页工具栏、当前分支右键；合并页推送临时枝   | write         | 是        | 有（本地卡 → 远程卡） |
| `git_push_force` | 「更多」→ 强制推送                             | **dangerous** | 是 + 备份 | **无**                |

### 1.5 合并 / 拣选 / 变基（StatusView + MergeView）

| 工具                       | 入口                                                | 风险          | 需确认    | 拖拽有              |
| -------------------------- | --------------------------------------------------- | ------------- | --------- | ------------------- |
| `git_merge`                | 分支树右键「合并到当前分支」、工具栏「工作区合并」  | write         | 是        | 有（本地 → 本地）   |
| `git_cherry_pick`          | 提交列表行「拣选」                                  | write         | 是        | 有（提交 → 本地卡） |
| `git_merge_continue`       | 卡住时「完成选边并继续」                            | write         | 是        | **无**              |
| `git_merge_abort`          | 卡住时「中止」                                      | write         | 是        | **无**              |
| `git_cherry_pick_continue` | 同上（cherry-pick 卡住）                            | write         | 是        | **无**              |
| `git_cherry_pick_abort`    | 同上                                                | write         | 是        | **无**              |
| `git_rebase`               | 「变基」对话框                                      | **dangerous** | 是 + 备份 | **无**              |
| `git_rebase_continue`      | 卡住时继续                                          | write         | 是        | **无**              |
| `git_rebase_abort`         | 卡住时中止                                          | write         | 是        | **无**              |
| `git_apply_resolve`        | 合并页「落盘到临时枝」（独立 worktree，仅干净合并） | write         | 是        | **无**              |

### 1.6 高风险 / 破坏性（StatusView「更多」）

| 工具             | 入口             | 风险          | 需确认    | 拖拽有 |
| ---------------- | ---------------- | ------------- | --------- | ------ |
| `git_reset_hard` | 「硬重置」对话框 | **dangerous** | 是 + 备份 | **无** |
| `git_clean`      | 「清理未跟踪」   | **dangerous** | 是 + 备份 | **无** |

### 1.7 Worktree（StatusView「记录」→ worktree）

| 工具                  | 入口                    | 风险  | 需确认 | 拖拽有 |
| --------------------- | ----------------------- | ----- | ------ | ------ |
| `git_worktree_add`    | 「添加 worktree」对话框 | write | 是     | **无** |
| `git_worktree_remove` | worktree 行「删除」     | write | 是     | **无** |

### 1.8 开单（MergeView）

| 工具            | 入口                                 | 风险  | 需确认 | 拖拽有 |
| --------------- | ------------------------------------ | ----- | ------ | ------ |
| `git_mr_create` | 合并页「申请 MR」，先 dry-run 看正文 | write | 是     | **无** |

### 1.9 非工具写操作（REST / Job）

这些**不经 `executeTool`**，但会改仓库或起后台任务，验收时同样要覆盖：

| 操作                 | 入口                    | 说明                                        |
| -------------------- | ----------------------- | ------------------------------------------- |
| 打开本地仓库         | 工作台「打开」          | `POST /api/repos/open`，写 `opened_repos`   |
| 克隆                 | 工作台 / 任务页「克隆」 | `POST /api/jobs/clone`，后台 Job            |
| 移除仓库             | 工作台卡片 ⋯「移除」    | `DELETE /api/repos/:id`，不删磁盘           |
| 刷新（全部仓 fetch） | 工作台「刷新」          | `POST /api/jobs` `kind=fetch`，合成一条 Job |
| 单仓抓取             | 工作台卡片 ⋯「抓取」    | 同上，单仓一条 Job                          |
| 取消任务             | 任务页「取消」          | `POST /api/jobs/:id/cancel`                 |
| 拖拽排序             | 工作台卡片拖动          | `PUT /api/repos/order`，写 `pin_order`      |
| 保存设置             | 设置页各 Tab            | `PUT /api/settings`，含 Token / 模型 Key    |

---

## 2. 只读查询（不进日志，验收时验「显示对不对」）

| 用途                | 走什么                                    | 页面               |
| ------------------- | ----------------------------------------- | ------------------ |
| 仓库状态            | `GET /api/repos/:id/status`               | 状态、拖拽         |
| 分支列表            | `GET /api/repos/:id/branches`             | 状态、合并、拖拽   |
| 标签 / 远程         | `GET .../tags`、`.../remotes`             | 状态、拖拽         |
| 提交日志            | `GET .../log`                             | 状态、提交面板     |
| 差异                | `GET .../diff`                            | 状态（差异监视器） |
| 提交详情            | `GET .../show`                            | 提交面板抽屉       |
| 分支图 / lineage    | `GET .../branch-graph`                    | 状态（分支图）     |
| reflog / 备份       | `GET .../reflog`、`.../backups`           | 状态（记录）       |
| 仓库脉搏            | `GET /api/repos/overview`                 | 工作台             |
| 合并预演            | `GET .../merge-rehearse`                  | 合并页             |
| 矩阵扫描 / 合入顺序 | `GET .../merge-survey`、`.../merge-order` | 合并页矩阵         |
| 冲突行作者          | `GET .../merge-blame`                     | 合并页选边         |

---

## 3. 聊天侧可调工具（另一条通道）

`packages/mcp-server/src/chat/toolPolicy.ts` 白名单，与 UI 按钮不是一套：

- 只读：`git_status`、`git_diff`、`git_log`、`git_repo_overview`
- 写入：`git_add`、`git_commit`（强制 `dryRun` + 确认闸）

**验收要点**：聊天只能碰这 6 个；改白名单必须同步改 `CHAT_ALLOWED_TOOLS` 并补单测。

---

## 4. 拖拽画布目前覆盖 vs 缺口

**已覆盖（6 项）**：`git_merge`、`git_push`、`git_pull`、`git_cherry_pick`、`git_add`、`git_unstage`（后两个走文件换区）。

**加了一元按钮**：`git_fetch`。

**UI 有、拖拽没有（25 个写操作）**：

```
git_commit  git_stash  git_stash_apply  git_stash_pop  git_stash_drop
git_checkout  git_branch_create  git_branch_delete  git_branch_delete_force  git_tag_create
git_push_force  git_merge_continue  git_merge_abort  git_cherry_pick_continue  git_cherry_pick_abort
git_rebase  git_rebase_continue  git_rebase_abort  git_apply_resolve
git_reset_hard  git_clean  git_worktree_add  git_worktree_remove  git_mr_create
```

> 31 − 6（拖拽已有）= 25。

**结论**：拖拽画布覆盖的是「分支间关系」这一层，其余 25 个要么是一元操作（commit / stash / tag / clean），要么是**冲突收尾**（continue / abort），要么是**独立流程**（MR、worktree、rebase）。

验收时不该要求拖拽页全画出这些——**现网页面的能力一个都不能少**才是标准。拖拽页是否补，按 §9.4 的分级处理。

---

## 5. 建议的验收分级

拖拽画布落地（接执行层）后，按这三档验收：

| 档                    | 范围                          | 判定                                                        |
| --------------------- | ----------------------------- | ----------------------------------------------------------- |
| **A. 必须等价**       | §1.1–1.5 的 26 个写操作       | 现网能做的，改造后仍能做；dry-run / 确认 / 失败提示一个不少 |
| **B. 必须有替代入口** | §1.6–1.8 高风险、worktree、MR | 可以不在画布上，但状态页/合并页入口不能丢                   |
| **C. 可留在画布外**   | §1.9 的 Job / 设置类          | 工作台与设置页继续负责，画布不重复做                        |

**硬性不接受**：

- 因为画布没画就砍掉某个工具
- 绕过 `useToolAction` 自己发请求
- 冲突选边交给模型或拖拽（只能人在三栏做）
