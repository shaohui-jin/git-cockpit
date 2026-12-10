---
name: Canvas batch via worktree
overview: 画布批量操作不再在主工作区反复切分支：目标非 HEAD 时在独立 worktree 里直接检出目标分支执行；整批开始前 fetch 一次。
todos:
  - id: core-worktree
    content: GitService 加 runOnBranch，merge/pull/cherryPick 支持可选 into
    status: completed
  - id: drop-checkout
    content: stepsForQueued 删掉 ensureOn，改传 into；pullInto 同步去掉额外检出
    status: completed
  - id: fetch-once
    content: runQueue 整批前 fetch 一次
    status: completed
  - id: conflict-rollback
    content: 清理 checkResolved / resumeQueue 里基于「主工作区遗留冲突」的旧逻辑
    status: completed
isProject: false
---

# 画布批量操作改用 worktree

## 完成情况

四项全部完成，未提交：

- `packages/core/src/gitService.ts`：新增 `runOnBranch`
- `packages/core/src/capabilities/git/{merge,sync,cherryPick}.ts` + `schemas.ts`：三工具支持可选 `into`
- `packages/web/src/views/DragBoardView.vue`：删 `ensureOn`、整批 fetch、冲突文案、`checkResolvable`

验证：`core` / `web` 类型检查通过；`cherryPick` + `capabilities` 10 个测试通过；`gitService` + `merge` 66 通过、1 失败（`ensureNonInteractiveGitEnv`，单独重跑通过，属测试间环境变量污染，与本次改动无关）。

## 1. 核心层 `runOnBranch`（已实现）

签名：

```ts
private async runOnBranch(
  into: string,
  action: (dir: string, runGit: (args: string[]) => Promise<string>) => Promise<string>
): Promise<string>
```

分流：

| 目标分支          | 做法                                         |
| ----------------- | -------------------------------------------- |
| 空或等于当前 HEAD | `action(this.repoPath, run)`，走原路径       |
| 不是 HEAD         | 建 worktree 直接检出目标分支，命令在里面执行 |

执行序列：

1. `show-ref --verify` 确认分支存在，否则 `REV_NOT_FOUND`
2. `branchCheckedOutSomewhere(into)` 检查是否已被别的 worktree 检出，是则 `BRANCH_CHECKED_OUT`
3. `worktree add <repo>/.git/gc-wt-*/wt <into>` —— **直接检出目标分支**，不需要临时分支和 `update-ref`
4. worktree 内所有 git 调用走 `spawnGit(wtPath, ...)`，并复用同一条 `enqueue` 串行队列
5. `finally` 里 `worktree remove --force` + `rm` + `prune`

失败时命令未提交，分支 ref 不动，等同回滚。worktree 放 `.git` 下已实测 `git status` 保持干净。

## 2. 三个工具接上 `into`（已实现）

schema 加可选 `into`，缺省仍作用于当前分支，MCP 既有行为不变。handler 透传。

错误码映射：worktree 内非零退出会统一抛 `WORKTREE_OP_FAILED`，各工具在 catch 里还原成 `MERGE_CONFLICT` / `PULL_CONFLICT` / `CHERRY_PICK_CONFLICT` / `CHERRY_PICK_EMPTY`，文案统一「已回滚（目标分支未改动）」。

拣选的 `ALREADY_CONTAINED` 检查移到 worktree 上下文内做，否则查的是主工作区 HEAD。

## 3. 前端（已实现）

- `stepsForQueued` 删 `ensureOn`，改传 `into: d.to`
- `pullInto` 删掉「先检出再拉取」的多余步骤，直接传 `into: localName`
- `runQueue` 在总确认之后 fetch 一次，失败只警告不阻断
- 冲突横幅文案改为「已回滚，目标分支未改动」，按钮改为「重新检查并继续」

## 4. 冲突续跑逻辑（已实现）

原来 `checkResolved` / `resumeQueue` 假设冲突留在主工作区、人工解决后再点继续。worktree 回滚后这条路径不再成立，已按新语义重写：

- 函数改名 `checkResolvable`，返回值 `done` / `conflicts` / `unknown`
- 判据全部来自只读 `merge_rehearse`，不再读主工作区状态
- `done`（from 已在 into 历史里）→ 跳过并记为已解决
- `conflicts` → 提示先去合并页选边，不清队列
- `unknown` → 直接重跑这条
- 队列行状态文案同步改为「冲突，已回滚」「已包含，已跳过」

## 验证

- feature 合进**非 HEAD** 分支：主工作区 HEAD 不变、目标分支前进、`git status` 干净
- 合进**当前 HEAD**：走原路径，行为不变
- 目标分支已被别的 worktree 检出：报 `BRANCH_CHECKED_OUT`
- 整批跨多个目标分支：全程 HEAD 不切换
- 冲突：该条回滚，目标分支未变，主工作区无残留
- `git worktree list` 无 `gc-wt-*` 残留
- typecheck 与 `vite build` 通过

## 备注

- `packages/web/src/components.d.ts` 被插件改写（少个分号），不提交
- `.cursor/plans/` 未跟踪，不提交
- 本改动只做过类型检查与 worktree 路径手工验证，未跑端到端
