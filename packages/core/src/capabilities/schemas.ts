/**
 * Capability 工具参数 Schema（zod）。
 * 所有仓库型工具均支持可选的 repoId/repoPath；未提供时由调用方上下文或当前打开仓库解析。
 */
import { z } from 'zod';

const repoId = z
  .number()
  .int()
  .positive()
  .optional()
  .describe('已打开仓库的稳定 id；不提供时使用 MCP session 绑定仓库或当前打开的仓库。');

const repoPath = z.string().optional().describe('仓库绝对路径；不提供时使用 MCP session 绑定仓库或当前打开的仓库。');

const dryRun = z
  .boolean()
  .optional()
  .describe('为 true 时仅返回将执行的命令与影响范围（预览/干运行），不真正修改仓库。');

const detail = z
  .boolean()
  .optional()
  .describe('为 true 时 MCP 返回完整正文；默认只回摘要（路径/统计）。网页 GET 不受影响。');

const maxCount = z.number().int().min(1).max(10000).optional().describe('最多返回的提交数量。');

/** 全部只读工具共享的仓库选择字段。 */
const readonlyBase = { repoId, repoPath };

export const GitStatusSchema = z.object({ ...readonlyBase });
export type GitStatusArgs = z.infer<typeof GitStatusSchema>;

export const GitLogSchema = z.object({
  ...readonlyBase,
  maxCount,
  from: z.string().optional().describe('起始提交（含）；与 to 配合表示范围 from..to'),
  to: z.string().optional().describe('结束提交（含）'),
  author: z.string().optional().describe('按作者过滤（支持子串）'),
  path: z.string().optional().describe('仅查看该路径的历史'),
  all: z.boolean().optional().describe('包含所有分支（--all）')
});
export type GitLogArgs = z.infer<typeof GitLogSchema>;

export const GitDiffSchema = z.object({
  ...readonlyBase,
  from: z.string().optional().describe('起点提交'),
  to: z.string().optional().describe('终点提交'),
  path: z.string().optional().describe('限定的文件路径'),
  staged: z.boolean().optional().describe('查看已暂存（索引）差异'),
  maxPatchBytes: z.number().int().positive().optional().describe('diff 正文最大字节数，超出截断'),
  detail
});
export type GitDiffArgs = z.infer<typeof GitDiffSchema>;

export const GitShowSchema = z.object({
  ...readonlyBase,
  commit: z.string().describe('要查看的提交 hash'),
  path: z.string().optional().describe('限定文件'),
  maxPatchBytes: z.number().int().positive().optional(),
  detail
});
export type GitShowArgs = z.infer<typeof GitShowSchema>;

export const GitBranchListSchema = z.object({ ...readonlyBase });
export type GitBranchListArgs = z.infer<typeof GitBranchListSchema>;

export const GitTagListSchema = z.object({ ...readonlyBase });
export type GitTagListArgs = z.infer<typeof GitTagListSchema>;

export const GitRemoteListSchema = z.object({ ...readonlyBase });
export type GitRemoteListArgs = z.infer<typeof GitRemoteListSchema>;

export const GitFileContentSchema = z.object({
  ...readonlyBase,
  commit: z.string().describe('提交 hash（如 HEAD、main）'),
  path: z.string().describe('仓库内文件相对路径'),
  detail
});
export type GitFileContentArgs = z.infer<typeof GitFileContentSchema>;

export const GitGraphSchema = z.object({
  ...readonlyBase,
  maxCount: z.number().int().min(1).max(5000).optional().describe('最大提交数')
});
export type GitGraphArgs = z.infer<typeof GitGraphSchema>;

export const GitBranchGraphSchema = z.object({
  ...readonlyBase,
  maxNodes: z.number().int().min(1).max(2000).optional().describe('rev-list 最多枚举的提交数，缺省 200'),
  into: z.string().optional().describe('合入目标（线上 / ours）。与 from 一起时返回 lineage'),
  from: z.string().optional().describe('我的分支（theirs）。与 into 一起时返回 lineage')
});
export type GitBranchGraphArgs = z.infer<typeof GitBranchGraphSchema>;

export const GitReflogSchema = z.object({
  ...readonlyBase,
  maxCount: z.number().int().min(1).max(500).optional().describe('最多返回条数，缺省 50')
});
export type GitReflogArgs = z.infer<typeof GitReflogSchema>;

const mergeIntoFrom = {
  into: z.string().min(1).describe('合入目标（线上 / ours / 预演左侧）。例如 origin/main'),
  from: z.string().min(1).describe('我的分支（theirs / 预演右侧）。例如 feature/x'),
  fetch: z.boolean().optional().describe('是否先非交互 fetch。缺省 true；失败则用本地引用并标明 stale'),
  remote: z.string().optional().describe('fetch/push 使用的远程名，缺省 origin'),
  path: z.string().optional().describe('仅关心该冲突文件路径')
};

export const GitMergePreviewSchema = z.object({
  ...readonlyBase,
  ...mergeIntoFrom
});
export type GitMergePreviewArgs = z.infer<typeof GitMergePreviewSchema>;

export const GitMergeRehearseSchema = z.object({
  ...readonlyBase,
  ...mergeIntoFrom,
  maxFiles: z.number().int().min(1).max(100).optional().describe('最多生成冲突正文的文件数，缺省 20'),
  detail
});
export type GitMergeRehearseArgs = z.infer<typeof GitMergeRehearseSchema>;

export const GitMergeBlameSchema = z.object({
  ...readonlyBase,
  into: z.string().min(1).describe('合入目标（线上 / ours）'),
  from: z.string().min(1).describe('我的分支（theirs）'),
  path: z.string().min(1).describe('要溯源的冲突文件路径'),
  fetch: z.boolean().optional().describe('是否先非交互 fetch。缺省 false（预演之后按需拉）'),
  remote: z.string().optional().describe('fetch 使用的远程名，缺省 origin')
});
export type GitMergeBlameArgs = z.infer<typeof GitMergeBlameSchema>;

export const GitMergeSurveySchema = z.object({
  ...readonlyBase,
  intos: z.array(z.string().min(1)).min(1).describe('合入目标（线上 / ours）列表'),
  froms: z.array(z.string().min(1)).min(1).describe('我的分支（theirs）列表'),
  fetch: z.boolean().optional().describe('是否先非交互 fetch。缺省 true；整批只 fetch 一次'),
  remote: z.string().optional().describe('fetch 使用的远程名，缺省 origin'),
  async: z.boolean().optional().describe('为 true 或格子数>20 时后台跑，立即返回 jobId，用 git_job_get 查结果')
});
export type GitMergeSurveyArgs = z.infer<typeof GitMergeSurveySchema>;

export const GitMergeOrderSchema = z.object({
  ...readonlyBase,
  into: z.string().min(1).describe('合入目标（线上 / ours）'),
  branches: z.array(z.string().min(1)).min(2).describe('待依次合入的来源分支（至少 2 个）'),
  fetch: z.boolean().optional().describe('是否先非交互 fetch。缺省 true'),
  remote: z.string().optional().describe('fetch 使用的远程名，缺省 origin')
});
export type GitMergeOrderArgs = z.infer<typeof GitMergeOrderSchema>;

/** 写操作公共参数 */
const writeBase = { repoId, repoPath, dryRun };
const pathsField = z.array(z.string()).default([]).describe('文件路径列表；缺省为空即全部文件');

export const GitAddSchema = z.object({ ...writeBase, paths: pathsField });
export type GitAddArgs = z.infer<typeof GitAddSchema>;

export const GitUnstageSchema = z.object({ ...writeBase, paths: pathsField });
export type GitUnstageArgs = z.infer<typeof GitUnstageSchema>;

export const GitCommitSchema = z.object({
  ...writeBase,
  message: z.string().min(1).describe('提交信息'),
  paths: z.array(z.string()).optional().describe('仅提交这些路径（可空）'),
  allowEmpty: z.boolean().optional().describe('允许空提交（--allow-empty）')
});
export type GitCommitArgs = z.infer<typeof GitCommitSchema>;

export const GitCheckoutSchema = z.object({
  ...writeBase,
  branch: z.string().describe('要切换到的分支；给出 newBranch 时这是检出起点'),
  newBranch: z.string().optional().describe('从 branch 新建并检出的本地分支名。起点是远程跟踪枝时带 --track')
});
export type GitCheckoutArgs = z.infer<typeof GitCheckoutSchema>;

export const GitBranchCreateSchema = z.object({
  ...writeBase,
  name: z.string().describe('新分支名'),
  startPoint: z.string().optional().describe('创建起点（提交/分支），缺省为当前 HEAD')
});
export type GitBranchCreateArgs = z.infer<typeof GitBranchCreateSchema>;

export const GitBranchDeleteSchema = z.object({
  ...writeBase,
  name: z.string().describe('要删除的分支名（未合并分支会被拒绝）')
});
export type GitBranchDeleteArgs = z.infer<typeof GitBranchDeleteSchema>;

export const GitMergeSchema = z.object({
  ...writeBase,
  branch: z.string().describe('要合并进来的分支名'),
  into: z
    .string()
    .optional()
    .describe('合入的目标分支，缺省为当前分支。指定非当前分支时在独立 worktree 中执行，主工作区不切换')
});
export type GitMergeArgs = z.infer<typeof GitMergeSchema>;

export const GitPullSchema = z.object({
  ...writeBase,
  remote: z.string().optional().describe('远程名（缺省 origin）'),
  branch: z.string().optional().describe('远端分支名'),
  into: z
    .string()
    .optional()
    .describe('拉取到的目标分支，缺省为当前分支。指定非当前分支时在独立 worktree 中执行，主工作区不切换')
});
export type GitPullArgs = z.infer<typeof GitPullSchema>;

export const GitFetchSchema = z.object({
  ...writeBase,
  remote: z.string().optional().describe('远程名（缺省 origin）')
});
export type GitFetchArgs = z.infer<typeof GitFetchSchema>;

const continueFiles = z
  .array(
    z.object({
      path: z.string().describe('仓库内相对路径'),
      resolvedContent: z.string().describe('该文件解决后的完整内容')
    })
  )
  .optional()
  .describe('仅网页传入已解决文件。MCP/Agent 禁止填写');

export const GitMergeAbortSchema = z.object({ ...writeBase });
export type GitMergeAbortArgs = z.infer<typeof GitMergeAbortSchema>;

export const GitMergeContinueSchema = z.object({
  ...writeBase,
  files: continueFiles
});
export type GitMergeContinueArgs = z.infer<typeof GitMergeContinueSchema>;

export const GitRebaseAbortSchema = z.object({ ...writeBase });
export type GitRebaseAbortArgs = z.infer<typeof GitRebaseAbortSchema>;

export const GitRebaseContinueSchema = z.object({
  ...writeBase,
  files: continueFiles
});
export type GitRebaseContinueArgs = z.infer<typeof GitRebaseContinueSchema>;

export const GitPushSchema = z.object({
  ...writeBase,
  remote: z.string().optional().describe('远程名（缺省 origin）'),
  branch: z.string().optional().describe('分支名')
});
export type GitPushArgs = z.infer<typeof GitPushSchema>;

export const GitTagCreateSchema = z.object({
  ...writeBase,
  name: z.string().describe('标签名'),
  message: z.string().optional().describe('附注标签消息（带则创建 annotated tag）'),
  commit: z.string().optional().describe('打标签的提交，缺省为 HEAD')
});
export type GitTagCreateArgs = z.infer<typeof GitTagCreateSchema>;

export const GitStashSchema = z.object({
  ...writeBase,
  message: z.string().optional().describe('stash 消息'),
  includeUntracked: z.boolean().optional().describe('包含未跟踪文件（-u）'),
  paths: pathsField.describe('仅暂存这些文件（对应 WebStorm Shelve 的选择性暂存；空则暂存全部）')
});
export type GitStashArgs = z.infer<typeof GitStashSchema>;

export const GitStashListSchema = z.object({ ...readonlyBase });
export type GitStashListArgs = z.infer<typeof GitStashListSchema>;

export const GitStashShowSchema = z.object({
  ...readonlyBase,
  index: z.number().int().min(0).optional().describe('stash 序号，缺省为 stash@{0}'),
  maxPatchBytes: z.number().int().positive().optional().describe('diff 正文最大字节数，超出截断'),
  detail
});

export const GitRepoOverviewSchema = z.object({ ...readonlyBase, detail });
export type GitRepoOverviewArgs = z.infer<typeof GitRepoOverviewSchema>;

export const GitJobListSchema = z.object({ ...readonlyBase });
export type GitJobListArgs = z.infer<typeof GitJobListSchema>;

export const GitJobGetSchema = z.object({
  ...readonlyBase,
  id: z.string().min(1).describe('后台任务 id')
});
export type GitJobGetArgs = z.infer<typeof GitJobGetSchema>;

export const GitJobCancelSchema = z.object({
  ...writeBase,
  id: z.string().min(1).describe('要取消的后台任务 id')
});
export type GitJobCancelArgs = z.infer<typeof GitJobCancelSchema>;
export type GitStashShowArgs = z.infer<typeof GitStashShowSchema>;

export const GitStashApplySchema = z.object({
  ...writeBase,
  index: z.number().int().min(0).optional().describe('stash 序号，缺省为 stash@{0}')
});
export type GitStashApplyArgs = z.infer<typeof GitStashApplySchema>;

export const GitStashDropSchema = z.object({
  ...writeBase,
  index: z.number().int().min(0).optional().describe('stash 序号，缺省为 stash@{0}')
});
export type GitStashDropArgs = z.infer<typeof GitStashDropSchema>;

export const GitStashPopSchema = z.object({
  ...writeBase,
  index: z.number().int().min(0).optional().describe('stash 序号，缺省为最新的 stash@{0}')
});
export type GitStashPopArgs = z.infer<typeof GitStashPopSchema>;

export const GitApplyResolveSchema = z.object({
  ...writeBase,
  into: z.string().min(1).describe('合入目标（线上 / ours）。例如 origin/main'),
  from: z.string().min(1).describe('我的分支（theirs）。例如 feature/x'),
  remote: z.string().optional().describe('push 使用的远程名，缺省 origin'),
  files: z
    .array(
      z.object({
        path: z.string().describe('仓库内相对路径'),
        resolvedContent: z.string().describe('该文件解决后的完整内容')
      })
    )
    .optional()
    .describe('仅网页传入已解决文件。MCP/Agent 禁止填写；有冲突请给人网页选边'),
  push: z.boolean().optional().describe('是否推送临时分支，缺省 true'),
  keepLocal: z.boolean().optional().describe('不推送时保留本地枝。推送失败会回到落盘前，不留下半次提交'),
  tempBranch: z.string().optional().describe('自定义临时分支名；缺省 merge/<from>-into-<into>--<from8>-<into8>')
});
export type GitApplyResolveArgs = z.infer<typeof GitApplyResolveSchema>;

const mrIntoFrom = {
  into: z.string().min(1).describe('合入目标（线上 / ours）。例如 origin/main'),
  from: z.string().min(1).describe('我的分支（theirs）。例如 feature/x'),
  remote: z.string().optional().describe('远程名，缺省 origin'),
  sourceBranch: z.string().optional().describe('PR 源分支；缺省已有临时分支 merge/<from>-into-<into>，否则 from')
};

export const GitMrPrepareSchema = z.object({
  ...readonlyBase,
  ...mrIntoFrom
});
export type GitMrPrepareArgs = z.infer<typeof GitMrPrepareSchema>;

export const GitMrCreateSchema = z.object({
  ...writeBase,
  ...mrIntoFrom,
  title: z.string().optional().describe('PR 标题；缺省 Merge <source> into <target>'),
  body: z.string().optional().describe('PR 正文。启用正文规范时忽略，改走 fields'),
  fields: z.record(z.unknown()).optional().describe('正文规范字段（id → 值）。设置里启用规范时必填，由服务端渲染 body'),
  reviewers: z.array(z.string()).optional().describe('审核人/指派人用户名；GitLab 会解析成数字 id。Token 不在此传入')
});
export type GitMrCreateArgs = z.infer<typeof GitMrCreateSchema>;

/** 高风险工具 */
export const GitResetHardSchema = z.object({ ...writeBase, target: z.string().describe('要重置到的提交') });
export type GitResetHardArgs = z.infer<typeof GitResetHardSchema>;

export const GitCleanSchema = z.object({ ...writeBase });
export type GitCleanArgs = z.infer<typeof GitCleanSchema>;

export const GitPushForceSchema = z.object({
  ...writeBase,
  remote: z.string().optional(),
  branch: z.string().optional()
});
export type GitPushForceArgs = z.infer<typeof GitPushForceSchema>;

export const GitBranchDeleteForceSchema = z.object({
  ...writeBase,
  name: z.string().describe('要强制删除的分支名')
});
export type GitBranchDeleteForceArgs = z.infer<typeof GitBranchDeleteForceSchema>;

export const GitRebaseSchema = z.object({
  ...writeBase,
  branch: z.string().describe('要变基到的分支/提交'),
  into: z
    .string()
    .optional()
    .describe(
      '被变基的分支，缺省为当前分支。注意方向与 merge 相反：改的是 into 自己，branch 只是目标基线。指定非当前分支时在独立 worktree 中执行，主工作区不切换'
    )
});
export type GitRebaseArgs = z.infer<typeof GitRebaseSchema>;

export const GitCherryPickSchema = z.object({
  ...writeBase,
  commit: z.string().describe('要拣到当前分支的一个提交'),
  into: z
    .string()
    .optional()
    .describe('拣选到的目标分支，缺省为当前分支。指定非当前分支时在独立 worktree 中执行，主工作区不切换')
});
export type GitCherryPickArgs = z.infer<typeof GitCherryPickSchema>;

export const GitCherryPickAbortSchema = z.object({ ...writeBase });
export type GitCherryPickAbortArgs = z.infer<typeof GitCherryPickAbortSchema>;

export const GitCherryPickContinueSchema = z.object({
  ...writeBase,
  files: continueFiles
});
export type GitCherryPickContinueArgs = z.infer<typeof GitCherryPickContinueSchema>;

export const GitWorktreeListSchema = z.object({ ...readonlyBase });
export type GitWorktreeListArgs = z.infer<typeof GitWorktreeListSchema>;

export const GitWorktreeAddSchema = z.object({
  ...writeBase,
  path: z.string().min(1).describe('新 worktree 的绝对路径（空目录或不存在均可；不能落在主工作区内）'),
  startPoint: z.string().optional().describe('检出起点（分支/提交），缺省为 HEAD'),
  branch: z.string().optional().describe('同时创建并检出新分支（git worktree add -b）')
});
export type GitWorktreeAddArgs = z.infer<typeof GitWorktreeAddSchema>;

export const GitWorktreeRemoveSchema = z.object({
  ...writeBase,
  path: z.string().min(1).describe('要移除的 worktree 绝对路径（不能是主工作区）'),
  force: z.boolean().optional().describe('强制移除（工作区不干净时）')
});
export type GitWorktreeRemoveArgs = z.infer<typeof GitWorktreeRemoveSchema>;
