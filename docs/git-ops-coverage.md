# 三个页面 git 操作覆盖对比

> 对照源码逐个核对，判断依据是页面里真实调用的工具名，不是界面文案。
> 日期：2026-12-10

## 总览

| 页面                | 涉及操作数 | 定位                         |
| ------------------- | ---------- | ---------------------------- |
| 工作台 `/dashboard` | 3          | 仓库管理 + 批量 Fetch / 克隆 |
| 状态页 `/status`    | 30         | 当前分支的全功能操作台       |
| 画布 `/drag`        | 19         | 跨分支批量编排               |

画布相对状态页，缺 15 项。画布功能上是状态页的子集，差异只在交互方式（单步执行 vs 入队批量），不在能力范围。

## 画布已覆盖（19 项）

**分支与远程（10）**

`checkout` `branch_create` `branch_delete` `branch_delete_force` `merge` `pull` `push` `fetch` `cherry_pick` `tag_create`

**工作区（4）**

`add` `unstage` `commit` `stash`

**冲突收尾（6）**

`merge_continue` `merge_abort` `rebase_continue` `rebase_abort` `cherry_pick_continue` `cherry_pick_abort`

## 画布缺的（15 项）

### 高风险（4）

| 操作         | 状态页 | 画布 | 说明                             |
| ------------ | ------ | ---- | -------------------------------- |
| `push_force` | 有     | 无   | 强制推送，远程被拒绝时只能换页面 |
| `reset_hard` | 有     | 无   | 硬重置，需备份确认               |
| `clean`      | 有     | 无   | 清理未跟踪文件                   |
| `rebase`     | 有     | 无   | 只能收尾，不能发起               |

`rebase` 是唯一「有半截能力」的地方：画布有 `rebase_continue` / `rebase_abort`，却没有发起入口，等于只能收拾别处发起的变基。

### Stash 家族（4）

| 操作          | 状态页     | 画布 | 说明                  |
| ------------- | ---------- | ---- | --------------------- |
| `stash_apply` | 有         | 无   | 应用某条 stash 并保留 |
| `stash_pop`   | 有         | 无   | 恢复并删除该条        |
| `stash_drop`  | 有         | 无   | 丢弃某条 stash        |
| `stash_show`  | 有（只读） | 无   | 查看某条 stash 差异   |

画布只能整仓 `stash` 走，没法对某一条做后续处理，因为页面上没有 stash 列表。

### Worktree（2）

| 操作              | 状态页 | 画布 |
| ----------------- | ------ | ---- |
| `worktree_add`    | 有     | 无   |
| `worktree_remove` | 有     | 无   |

### 其它页面独占（5）

| 操作            | 所在页 | 说明                        |
| --------------- | ------ | --------------------------- |
| `clone`         | 工作台 | 后台 job，不是 `git_*` 工具 |
| `fetch`（批量） | 工作台 | 起一个 job 抓多个仓库       |
| `mr_create`     | 合并页 | 开 MR 链路                  |
| `apply_resolve` | 合并页 | 落盘解决                    |
| `job_cancel`    | 任务页 | 取消后台任务                |

## 工作台的全部操作（3 项）

| 操作     | 实现                             | 说明                             |
| -------- | -------------------------------- | -------------------------------- |
| 克隆仓库 | `startClone`                     | 后台 job，`git clone --progress` |
| 抓取全部 | `startJob('fetch', { repoIds })` | 一次抓多个仓库                   |
| 抓取单仓 | `startJob('fetch', { repoId })`  | 卡片菜单触发                     |

工作台不做任何分支级、工作区级操作，纯粹是仓库入口。

## 状态页的全部操作（30 项）

**分支（9）**：`checkout` `branch_create` `branch_delete` `branch_delete_force` `merge` `pull` `push` `push_force` `rebase`

**工作区与提交（10）**：`add` `unstage` `commit` `stash` `stash_apply` `stash_pop` `stash_drop` `stash_show` `reset_hard` `clean`

**拣选与标签（2）**：`cherry_pick` `tag_create`

**冲突收尾（6）**：`merge_continue` `merge_abort` `rebase_continue` `rebase_abort` `cherry_pick_continue` `cherry_pick_abort`

**Worktree（2）**：`worktree_add` `worktree_remove`

**远程（1）**：`fetch`

## 差异性质

| 类别       | 数量 | 说明                                   |
| ---------- | ---- | -------------------------------------- |
| 画布独有   | 0    | 画布没有状态页做不到的操作             |
| 状态页独有 | 15   | 见上                                   |
| 两页都有   | 19   | 交互不同：状态页单步执行，画布入队批量 |

## 取舍建议

### 建议补进画布

| 操作         | 理由                                         |
| ------------ | -------------------------------------------- |
| `rebase`     | 唯一半截能力，补上是 1 个菜单项的成本        |
| `push_force` | 推送是画布主操作，不给强推会在远程拒绝时断链 |

### 建议不补

| 操作                                    | 理由                                                   |
| --------------------------------------- | ------------------------------------------------------ |
| `stash_apply` / `pop` / `drop` / `show` | 作用于当前分支工作区，不涉及分支关系，画布上画不出连线 |
| `worktree_add` / `worktree_remove`      | 仓库级资源管理，与分支图无关                           |
| `reset_hard` / `clean`                  | 高风险，需要备份分支确认，不适合进批量队列             |

### 优先级低

**选择性 stash**：目前画布只能整仓 stash 走，状态页支持传 `paths` 只 stash 部分文件。若工作区模式要长期用，可复用已有的 `pickedFiles` 补上。

## 附录：判断依据

- 工具全集：`packages/core/src/permissions.ts`
- 工作台：`packages/web/src/views/ReposView.vue`
- 状态页：`packages/web/src/views/StatusView.vue`
- 画布：`packages/web/src/views/DragBoardView.vue`

只读工具（`status` / `log` / `diff` / `show` / `graph` / `branch_list` / `tag_list` 等）未列入，因为它们不是「可执行操作」。`git_merge_preview` / `git_merge_rehearse` / `git_merge_survey` / `git_merge_order` / `git_mr_prepare` 属于只读预演，也未列入。
