<script setup lang="ts">
/**
 * 拖拽页：工作区模式 + 画布模式。
 *
 * 三条路分工不同，不要混：
 * - 工作区模式（左栏文件换区、右栏提交/Stash）：针对**当前分支**的即时操作，
 *   点一下就 dry-run → 确认 → 真执行，不排队。
 * - 分支级一元操作（左栏右键、顶部「更多」）：检出 / 删除 / 打标签 / 新建分支 /
 *   推送 / 拉取 / 抓取 / 强制推送 / 硬重置 / 清理，作用域是「一条分支」或「整个仓库」，
 *   同样**即时执行**，一次一个确认框，不进操作流、不画线。
 * - 画布模式：只有跨分支的**二元关系**（合并 / 变基 / 推送 / 拉取 / 拣选），
 *   连线先进「操作流」排队，点「执行全部」时统一出脚本预览再逐条执行。
 *
 * 全部走 `api.runTool`，不再有页内模拟。
 */
import { computed, defineAsyncComponent, h, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { VNode } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import GcIcon from '@/components/GcIcon.vue';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import CanvasGuide from '@/components/CanvasGuide.vue';
import * as api from '@/api/client';
import type {
  BackupList,
  CommitInfo,
  DiffResult,
  ReflogEntry,
  RemoteInfo,
  StashInfo,
  WorktreeInfo
} from '@/api/types';
import { useReposStore } from '@/stores/repos';
import { useToolAction } from '@/composables/useToolAction';

const repos = useReposStore();

/**
 * 工作区模式的写操作（暂存 / 取消暂存 / 提交 / Stash）走真实执行：
 * useToolAction 自带 dry-run 预览 → 确认框 → runTool，并处理
 * PERMISSION_DENIED（引导去设置开启）与 NO_TOKEN（引导去 MR 配置）。
 * 画布与左栏右键另有自己的确认流程，二者不共用 confirmVisible。
 */
const {
  confirmVisible: wsConfirmVisible,
  pending: wsPending,
  previewAndConfirm: wsPreviewAndConfirm,
  executeConfirmed: wsExecuteConfirmed,
  cancel: wsCancel
} = useToolAction(() => repos.currentId);

/* ---------------- 页面状态模型 ---------------- */

interface SimCommit {
  sha: string;
  subject: string;
}

interface SimBranch {
  name: string;
  remote: boolean;
  /** 新提交在前 */
  commits: SimCommit[];
  /** 本地领先远程的提交数 */
  ahead: number;
  /** 本地落后远程的提交数（远程分支本身没有这个概念，恒为 0） */
  behind: number;
  tracking?: string;
}

interface SimFile {
  path: string;
  staged: boolean;
  status: string;
  /** 冲突文件：既不在「暂存」也不在「更改」里，单列一区 */
  conflicted?: boolean;
  /** 未跟踪文件（`?`），stash / clean 的候选 */
  untracked?: boolean;
}

/** 一张卡片上的标签：来自真实 `git_tag_list`，commit 是完整 sha */
interface SimTag {
  name: string;
  commit: string;
}
/** 画布上的卡片 */
interface CanvasNode {
  key: string;
  x: number;
  y: number;
}

type EdgeKind = 'merge' | 'push' | 'pull' | 'cherry_pick' | 'rebase';

/**
 * 队列里的一步。真实工具都作用于「当前分支」，
 * 所以跨分支操作要拆成「先检出到目标，再执行」两步。
 */
interface QueuedStep {
  tool: string;
  params: Record<string, unknown>;
  command: string;
}

/** 一次已放行的连线操作：画布上唯一的操作事实来源 */
interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  label: string;
  /** 仅拣选：源提交 */
  commit?: string;
  /** 执行步骤（队列里用；已执行的 op 也留着备查） */
  steps?: QueuedStep[];
  /** 冗余存一份，删线后日志能独立渲染 */
  tool?: string;
  command?: string;
  time?: string;
}

interface EdgeDraft {
  from: string;
  to: string;
  kind: EdgeKind;
  label: string;
  commit?: string;
}

type Payload =
  /** 从左栏候选列表拖出：落点决定卡片位置，不带 Git 语义 */
  | { kind: 'catalog'; name: string; remote: boolean }
  /** 文件换区：paths 支持整批（勾选多行后拖任意一行即为整批） */
  | { kind: 'file'; paths: string[]; staged: boolean };

/** 分支的静态信息：名字、远程、tracking。提交与 ahead / behind 由重放算出来 */
interface BranchMeta {
  name: string;
  remote: boolean;
  tracking?: string;
  /** 仓库真实检出的分支（HEAD）。与画布上点选的那张卡不是一回事 */
  isCurrent?: boolean;
}

/** 基准快照：接口读到的提交。只被重读仓库改写，不被连线操作改写 */
interface BaseState {
  commits: SimCommit[];
  ahead: number;
  behind: number;
}

const meta = ref<BranchMeta[]>([]);
const base = ref<Map<string, BaseState>>(new Map());
/**
 * 「展开更多」会把 base 里该分支换成本分支的完整历史。
 * 这里记下展开前的样子：清空画布时还原，再次拖入才和第一次一致。
 * 任何真实改动 base 的入口都会作废它，避免清空画布把真实变更一起回滚。
 */
const expandBackup = new Map<string, BaseState>();

function cloneState(st: BaseState): BaseState {
  return { commits: st.commits.map((c) => ({ ...c })), ahead: st.ahead, behind: st.behind };
}

/** 别的入口改写了 base：备份已不代表首次装载的样子，作废 */
function dropExpandBackup(): void {
  expandBackup.clear();
}

/** 已执行的连线操作，按发生顺序；进入重放，卡片上的提交由它算出来 */
const ops = ref<CanvasEdge[]>([]);
/** 待执行的连线操作：只排队，不参与重放，也不改卡片上的提交 */
const queue = ref<CanvasEdge[]>([]);
/** 正在执行的那条（高亮用） */
const runningId = ref('');
/** 冲突卡住的那条（停下等人工解决） */
const blockedId = ref('');
/** 已执行但失败、标为未执行的条目 id（批量停下后剩余的） */
const skippedIds = ref<string[]>([]);
/** 由人工解决后跳过的条目 id（用于队列行显示「已解决」） */
const solvedIds = ref<string[]>([]);

/** 画布卡片：只存位置 */
const nodes = ref<CanvasNode[]>([]);

const stageEl = ref<HTMLElement | null>(null);
/** stage 的尺寸观察器：画布模式挂载后才能量 */
let ro: ResizeObserver | null = null;

/**
 * 整页两个模式：
 * - workspace：左树 + 当前分支的工作区（没有画布）
 * - canvas：左树 + 操作画布 + 操作流队列（没有工作区）
 */
const mode = ref<'workspace' | 'canvas'>('workspace');

function switchMode(next: 'workspace' | 'canvas'): void {
  if (mode.value === next) return;
  // 切走画布时收掉「已拿起」的线，避免残留虚线
  if (next === 'workspace' && pendingLink()) cancelPin();
  mode.value = next;
  // 画布模式才挂载 stage；切过来后必须重新量尺寸，
  // 否则 stageW/H 还是 0，卡片会被 clamp 到同一个角落
  if (next === 'canvas') {
    void nextTick(() => {
      syncStageSize();
      ro?.disconnect();
      const el = stageEl.value;
      if (el) ro?.observe(el);
    });
  }
}

const query = ref('');
const files = ref<SimFile[]>([]);
const selected = ref('');
const dragging = ref<Payload | null>(null);
const over = ref('');
const loading = ref(false);

/** 工作区状态：决定要不要显示冲突横幅 */
const operation = ref<'none' | 'merge' | 'rebase' | 'cherry-pick'>('none');
/** 提交信息草稿 */
const commitMessage = ref('');
/** 工作区模式里勾选的文件路径（用于整批拖到暂存/更改） */
const pickedFiles = ref<string[]>([]);
/** 标签：来自真实 `git_tag_list` */
const tags = ref<SimTag[]>([]);
/** 弹出输入用的小对话框（新建分支 / 打标签 / 添加 worktree / 硬重置） */
const askDialog = ref<{
  open: boolean;
  kind: 'branch' | 'tag' | 'worktree' | 'reset';
  branch: string;
  value: string;
  /** 附注标签的消息；worktree 的起点 */
  extra: string;
}>({
  open: false,
  kind: 'branch',
  branch: '',
  value: '',
  extra: ''
});

const stageW = ref(0);
const stageH = ref(0);

const NODE_W = 240;
const HEAD_H = 28;
const COMMIT_H = 22;
const PAD_B = 7;

/* ---------------- 重放：base + ops → 画布上看到的分支 ---------------- */

type WorkMap = Map<string, BaseState>;

function cloneBase(): WorkMap {
  const out: WorkMap = new Map();
  for (const [name, st] of base.value) {
    out.set(name, { commits: st.commits.map((c) => ({ ...c })), ahead: st.ahead, behind: st.behind });
  }
  return out;
}

function workOf(work: WorkMap, name: string): BaseState | undefined {
  return work.get(name);
}

/** 把一条操作作用到 work 上。和真实工具语义一致，但只改内存 */
function applyOp(work: WorkMap, op: CanvasEdge): void {
  const from = workOf(work, op.from);
  const to = workOf(work, op.to);
  if (!from || !to) return;

  if (op.kind === 'cherry_pick') {
    const src = op.commit ? from.commits.find((c) => c.sha === op.commit) : undefined;
    const subject = src?.subject ?? op.commit ?? '';
    to.commits = [{ sha: `pick-${op.id}`, subject: `pick ${op.commit ?? ''} ${subject}` }, ...to.commits];
    to.ahead += 1;
    return;
  }

  if (op.kind === 'push') {
    // 推送＝把这个时间点源分支的提交复制到目标
    to.commits = from.commits.map((c) => ({ ...c }));
    from.ahead = 0;
    from.behind = 0;
    return;
  }

  if (op.kind === 'rebase') {
    // 变基方向与其它四种相反：重写的是 from 自己，to 只是基线。
    // 页内重放只做到「把 to 的提交接在 from 前面」，真实结果以执行后重读为准。
    const existing = new Set(to.commits.map((c) => c.sha));
    const baseline = to.commits.filter((c) => !existing.has(c.sha));
    const own = from.commits.filter((c) => !existing.has(c.sha));
    from.commits = [
      ...own.map((c) => ({ ...c, sha: `${c.sha}` })),
      ...baseline
    ];
    from.ahead += baseline.length;
    from.behind = 0;
    return;
  }

  // merge / pull：把源独有提交带进目标，加一条合并提交
  const existing = new Set(to.commits.map((c) => c.sha));
  const incoming = from.commits.filter((c) => !existing.has(c.sha));
  const merge: SimCommit = {
    sha: `merge-${op.id}`,
    subject: op.kind === 'pull' ? `Merge ${op.from} into ${op.to}` : `Merge branch '${op.from}' into ${op.to}`
  };
  to.commits = [merge, ...incoming, ...to.commits];
  to.ahead += incoming.length + 1;
  to.behind = 0;
}

/** 画布上显示的分支：元信息 + 重放结果 */
const branches = computed<SimBranch[]>(() => {
  const work = cloneBase();
  for (const op of ops.value) applyOp(work, op);
  return meta.value.map((m) => {
    const st = work.get(m.name);
    return {
      name: m.name,
      remote: m.remote,
      tracking: m.tracking,
      commits: st?.commits ?? [],
      ahead: st?.ahead ?? 0,
      behind: st?.behind ?? 0
    };
  });
});

/**
 * 画布上要画的所有线 = 已执行（实线）+ 待执行（虚线）。
 * 两者都画出来，人才看得出"这条线已经排上队了但还没生效"。
 */
const edges = computed<CanvasEdge[]>(() => [...ops.value, ...queue.value]);

/** 待执行的条目（虚线样式用） */
const queuedIds = computed(() => new Set(queue.value.map((q) => q.id)));

const byName = computed(() => new Map(branches.value.map((b) => [b.name, b])));
/**
 * 仓库真实检出的分支（HEAD）。顶栏的「当前分支」与 Push / Pull 都用它，
 * 与画布上点选的那张卡（focused）无关。
 */
const headName = computed(() => meta.value.find((m) => m.isCurrent)?.name ?? '');
const headBranch = computed(() => (headName.value ? byName.value.get(headName.value) : undefined) ?? null);

/* ---------------- 右栏工作区的三个 Tab：差异 / 记录 / 历史 ---------------- */

const sideTab = ref<'diff' | 'records' | 'history'>('diff');

/** 差异面板：文件差异或某条提交的 diff */
const DiffViewer = defineAsyncComponent(() => import('@/components/DiffViewer.vue'));

const diffState = ref<{
  title: string;
  patch: string;
  insertions: number;
  deletions: number;
  loading: boolean;
  /** 不是 diff 正文（预演结果、报错信息），只能按纯文本展示 */
  plain?: boolean;
}>({
  title: '',
  patch: '',
  insertions: 0,
  deletions: 0,
  loading: false
});

async function showFileDiff(path: string, staged: boolean): Promise<void> {
  const id = repos.currentId;
  sideTab.value = 'diff';
  if (id === null) {
    diffState.value = { title: path, patch: '', insertions: 0, deletions: 0, loading: false };
    return;
  }
  diffState.value = { title: `${path}${staged ? '（已暂存）' : ''}`, patch: '', insertions: 0, deletions: 0, loading: true };
  try {
    const d = await api.getDiff(id, { path, staged });
    diffState.value = {
      title: `${path}${staged ? '（已暂存）' : ''}`,
      patch: d.rawPatch ?? '',
      insertions: d.insertions ?? 0,
      deletions: d.deletions ?? 0,
      loading: false
    };
  } catch (err) {
    diffState.value = {
      title: path,
      patch: `读取差异失败：${err instanceof Error ? err.message : String(err)}`,
      insertions: 0,
      deletions: 0,
      loading: false,
      plain: true
    };
  }
}

async function showCommitDiff(sha: string): Promise<void> {
  const id = repos.currentId;
  sideTab.value = 'diff';
  if (id === null) return;
  diffState.value = { title: sha, patch: '', insertions: 0, deletions: 0, loading: true };
  try {
    const res = await api.getShow(id, sha);
    const d = res.diff;
    diffState.value = {
      title: `${sha} · ${res.commit.subject || ''}`,
      patch: d.rawPatch ?? '',
      insertions: d.insertions ?? 0,
      deletions: d.deletions ?? 0,
      loading: false
    };
  } catch (err) {
    diffState.value = {
      title: sha,
      patch: `读取提交失败：${err instanceof Error ? err.message : String(err)}`,
      insertions: 0,
      deletions: 0,
      loading: false,
      plain: true
    };
  }
}

/** 记录 Tab 内的四个分页 */
const recordTab = ref<'stash' | 'backup' | 'worktree' | 'reflog'>('stash');
const stashes = ref<StashInfo[]>([]);
const worktrees = ref<WorktreeInfo[]>([]);
const backups = ref<BackupList>({ branches: [], stashes: [] });
const reflog = ref<ReflogEntry[]>([]);

async function loadRecords(): Promise<void> {
  const id = repos.currentId;
  if (id === null) {
    stashes.value = [];
    worktrees.value = [];
    backups.value = { branches: [], stashes: [] };
    reflog.value = [];
    return;
  }
  const [st, wt, bk, rl] = await Promise.all([
    api.listStashes(id).catch(() => [] as StashInfo[]),
    api.listWorktrees(id).then((r) => r.worktrees).catch(() => [] as WorktreeInfo[]),
    api.listBackups(id).catch(() => ({ branches: [], stashes: [] }) as BackupList),
    api.getReflog(id, 40).catch(() => [] as ReflogEntry[])
  ]);
  stashes.value = st;
  worktrees.value = wt;
  backups.value = bk;
  reflog.value = rl;
}

/** 提交历史（历史 Tab 用） */
const commitLog = ref<CommitInfo[]>([]);
const commitLogMax = ref(50);

async function loadCommitLog(): Promise<void> {
  const id = repos.currentId;
  if (id === null) {
    commitLog.value = [];
    return;
  }
  try {
    commitLog.value = await api.getLog(id, { maxCount: commitLogMax.value });
  } catch {
    commitLog.value = [];
  }
}

/* ---------------- 记录 Tab 的行内操作 ---------------- */

function applyStash(s: StashInfo): void {
  void wsPreviewAndConfirm('git_stash_apply', { index: s.index });
}

function popStash(s: StashInfo): void {
  void wsPreviewAndConfirm('git_stash_pop', { index: s.index });
}

function dropStash(s: StashInfo): void {
  ElMessageBox.confirm(`确定删除 ${s.ref} 吗？删除后不可直接恢复。`, '删除 stash', {
    type: 'warning',
    confirmButtonText: '删除',
    cancelButtonText: '取消',
    closeOnClickModal: false
  })
    .then(() => void wsPreviewAndConfirm('git_stash_drop', { index: s.index }))
    .catch(() => undefined);
}

async function showStashDiff(s: StashInfo): Promise<void> {
  const id = repos.currentId;
  sideTab.value = 'diff';
  if (id === null) return;
  diffState.value = { title: s.ref, patch: '', insertions: 0, deletions: 0, loading: true };
  try {
    const res = await api.runTool(id, 'git_stash_show', { index: s.index });
    const raw = typeof res.result === 'string' ? res.result : JSON.stringify(res.result ?? '', null, 2);
    // stash show 回来的是 patch 正文，能交给 DiffViewer 解析
    diffState.value = { title: s.ref, patch: raw, insertions: 0, deletions: 0, loading: false };
  } catch (err) {
    diffState.value = {
      title: s.ref,
      patch: `读取失败：${err instanceof Error ? err.message : String(err)}`,
      insertions: 0,
      deletions: 0,
      loading: false,
      plain: true
    };
  }
}

function openAddWorktree(): void {
  askDialog.value = { open: true, kind: 'worktree', branch: '', value: '', extra: '' };
}

function removeWorktree(w: WorktreeInfo): void {
  ElMessageBox.confirm(
    `确定移除 worktree ${w.path}？不会删除主仓库。不要在 linked worktree 里当第二套工作区做 merge。`,
    '移除 worktree',
    { type: 'warning', confirmButtonText: '移除', cancelButtonText: '取消', closeOnClickModal: false }
  )
    .then(() => void wsPreviewAndConfirm('git_worktree_remove', { path: w.path }))
    .catch(() => undefined);
}

/** 从记录里检出一条备份分支 / reflog 提交 */
function checkoutFromRecord(ref: string): void {
  void wsPreviewAndConfirm('git_checkout', { branch: ref });
}

/** 应用一条备份 stash：`backup/pre-op-*` 里的 stash 也是 stash@{n}，只是 index 靠后 */
function applyBackupStash(ref: string): void {
  const m = /stash@\{(\d+)\}/.exec(ref);
  if (!m) {
    ElMessage.warning(`无法从 ${ref} 解析出 stash 序号`);
    return;
  }
  void wsPreviewAndConfirm('git_stash_apply', { index: Number(m[1]) });
}

/**
 * 卡片上的「预演」：把这条分支合进当前分支，走只读 merge-tree 预演。
 * 结果写进差异 Tab（用 pre 展示），不碰仓库、不进操作流。
 */
async function previewMergeInto(fromName: string): Promise<void> {
  const id = repos.currentId;
  const head = headBranch.value;
  sideTab.value = 'diff';
  if (id === null) {
    ElMessage.warning('没有打开仓库');
    return;
  }
  if (!head) {
    ElMessage.warning('仓库没有检出的本地分支');
    return;
  }
  if (head.name === fromName) {
    ElMessage.warning('不能把分支合进它自己');
    return;
  }
  diffState.value = { title: `预演 ${fromName} → ${head.name}`, patch: '', insertions: 0, deletions: 0, loading: true };
  try {
    const res = await api.mergeRehearse(id, { into: head.name, from: fromName, fetch: false });
    const lines: string[] = [];
    lines.push(`into: ${head.name}`);
    lines.push(`from: ${fromName}`);
    lines.push(`结果: ${res.outcome}`);
    if (res.alreadyUpToDate) lines.push('已是最新，无需合并');
    if (res.unrelatedHistories) lines.push('两条分支没有共同祖先（unrelated histories）');
    if (res.conflictFiles?.length) {
      lines.push('');
      lines.push(`冲突文件（${res.conflictFiles.length}）：`);
      for (const f of res.conflictFiles) lines.push(`  ${f.path}`);
    }
    lines.push('');
    lines.push('这是只读预演，仓库没有任何改动。');
    diffState.value = {
      title: `预演 ${fromName} → ${head.name}`,
      patch: lines.join('\n'),
      insertions: 0,
      deletions: 0,
      loading: false,
      plain: true
    };
  } catch (err) {
    diffState.value = {
      title: `预演 ${fromName} → ${head.name}`,
      patch: `预演失败：${err instanceof Error ? err.message : String(err)}`,
      insertions: 0,
      deletions: 0,
      loading: false,
      plain: true
    };
  }
}
/** 取分支的静态元信息（左栏要用 isCurrent 标「当前」） */
function metaOf(name: string): BranchMeta | undefined {
  return meta.value.find((m) => m.name === name);
}
/**
 * `selected` 只是「画布焦点」（点一下某张卡高亮它），**不代表当前分支**。
 * 当前分支一律用 headBranch（仓库真实 HEAD）。
 */
const conflictedFiles = computed(() => files.value.filter((f) => f.conflicted));
const stagedFiles = computed(() => files.value.filter((f) => f.staged && !f.conflicted));
const changedFiles = computed(() => files.value.filter((f) => !f.staged && !f.conflicted));
const nodeKeys = computed(() => new Set(nodes.value.map((n) => n.key)));
/** 真实远程列表：Fetch 按钮据此决定抓哪个 */
const remotes = ref<RemoteInfo[]>([]);
const fetchRemote = ref('');

const catalogGroups = computed(() => {
  const q = query.value.trim().toLowerCase();
  const keep = (b: SimBranch): boolean => !q || b.name.toLowerCase().includes(q);
  const groups: { key: string; title: string; items: SimBranch[] }[] = [];
  const locals = branches.value.filter((b) => !b.remote && keep(b));
  if (locals.length) groups.push({ key: 'local', title: '本地', items: locals });
  const remoteMap = new Map<string, SimBranch[]>();
  for (const r of branches.value.filter((b) => b.remote && keep(b))) {
    // `origin` 这类不含 `/` 的是 refs/remotes/origin/HEAD 的 short 名，不是真分支，不列出来
    if (!r.name.includes('/')) continue;
    const g = r.name.split('/')[0] ?? 'origin';
    remoteMap.set(g, [...(remoteMap.get(g) ?? []), r]);
  }
  for (const [g, items] of remoteMap) groups.push({ key: `remote:${g}`, title: `远程 · ${g}`, items });
  return groups;
});

/**
 * 左栏分支数 = 实际渲染出来的条目数。
 * 直接取 catalogGroups 的条目总和，避免与列表用两套过滤规则时对不上。
 */
const catalogCount = computed(() => catalogGroups.value.reduce((n, g) => n + g.items.length, 0));

/* ---------------- 数据装载 ---------------- */

function shortSha(s: string): string {
  return s.slice(0, 7);
}

function seedSample(): void {
  const sample: Array<{
    name: string;
    remote: boolean;
    tracking?: string;
    ahead: number;
    behind: number;
    commits: SimCommit[];
  }> = [
    {
      name: 'origin/main',
      remote: true,
      ahead: 0,
      behind: 0,
      commits: [
        { sha: 'c0a3e12', subject: '发布 1.4.0' },
        { sha: 'b71d9c4', subject: '修复登录超时' },
        { sha: 'a10f3b8', subject: '初始化仓库' }
      ]
    },
    {
      name: 'origin/feature/search',
      remote: true,
      ahead: 0,
      behind: 0,
      commits: [
        { sha: 'f20c7d1', subject: '搜索：补空态' },
        { sha: 'f11a2b3', subject: '搜索：结果高亮' },
        { sha: 'a10f3b8', subject: '初始化仓库' }
      ]
    },
    {
      name: 'main',
      remote: false,
      ahead: 0,
      behind: 1,
      tracking: 'origin/main',
      commits: [
        { sha: 'c0a3e12', subject: '发布 1.4.0' },
        { sha: 'b71d9c4', subject: '修复登录超时' },
        { sha: 'a10f3b8', subject: '初始化仓库' }
      ]
    },
    {
      name: 'feature/search',
      remote: false,
      ahead: 2,
      behind: 0,
      tracking: 'origin/feature/search',
      commits: [
        { sha: 'f20c7d1', subject: '搜索：补空态' },
        { sha: 'f11a2b3', subject: '搜索：结果高亮' },
        { sha: 'a10f3b8', subject: '初始化仓库' }
      ]
    },
    {
      name: 'hotfix/login',
      remote: false,
      ahead: 1,
      behind: 0,
      commits: [
        { sha: 'h31b8e0', subject: '登录：兜底提示' },
        { sha: 'c0a3e12', subject: '发布 1.4.0' },
        { sha: 'b71d9c4', subject: '修复登录超时' },
        { sha: 'a10f3b8', subject: '初始化仓库' }
      ]
    }
  ];
  // 示例数据默认把 main 当作仓库真实检出的分支
  meta.value = sample.map(({ name, remote, tracking }) => ({
    name,
    remote,
    tracking,
    isCurrent: name === 'main'
  }));
  base.value = new Map(sample.map((b) => [b.name, { commits: b.commits, ahead: b.ahead, behind: b.behind }]));
  files.value = [
    { path: 'packages/web/src/views/DragBoardView.vue', staged: false, status: 'M' },
    { path: 'packages/web/src/App.vue', staged: false, status: 'M' },
    { path: 'packages/web/src/router.ts', staged: false, status: 'M' },
    { path: 'packages/web/src/utils/icons.ts', staged: true, status: 'A' }
  ];
  remotes.value = [{ name: 'origin', fetchUrl: 'git@example.com:acme/demo.git', pushUrl: null }];
  fetchRemote.value = 'origin';
  commitDepth.value = {};
  historyLoaded.value = new Set();
  dropExpandBackup();
  loadBoard();
}

/** 一次仓库快照：分支、提交图、工作区、远程。fetch 之后重读也用这套 */
interface Snapshot {
  meta: BranchMeta[];
  base: Map<string, BaseState>;
  files: SimFile[];
  remotes: RemoteInfo[];
  operation: 'none' | 'merge' | 'rebase' | 'cherry-pick';
}

/** 读真实标签。与快照分开，避免每次重读都牵动快照的调用方 */
async function loadTags(id: number): Promise<void> {
  try {
    const list = await api.listTags(id);
    tags.value = list.map((t) => ({ name: t.name, commit: t.commit }));
  } catch {
    /* 读不到标签不影响主流程 */
  }
}

async function readSnapshot(id: number): Promise<Snapshot> {
  const [branchRes, status, graph, remoteList] = await Promise.all([
    api.listBranches(id),
    api.getStatus(id),
    api.getBranchGraph(id, { maxNodes: 200 }).catch(() => null),
    api.listRemotes(id).catch(() => [] as RemoteInfo[])
  ]);
  const subjectOf = new Map((graph?.nodes ?? []).map((n) => [n.sha, n.message.split('\n')[0] ?? '']));
  const parentsOf = new Map((graph?.nodes ?? []).map((n) => [n.sha, n.parents]));
  /**
   * listBranches 给的是短 SHA，而分支图的 nodes / parentsOf 用完整 SHA 做键。
   * 不先还原，historyOf 沿父链一步都走不动，每条分支只会剩 1 条且标题退化成「(无说明)」。
   * git 的 :short 长度在撞号时会变长，所以先用 7 位精确匹配，再退到前缀匹配。
   */
  const graphShas = (graph?.nodes ?? []).map((n) => n.sha);
  const fullOf = new Map(graphShas.map((s) => [shortSha(s), s]));
  function resolveFull(tip: string): string {
    const exact = fullOf.get(tip);
    if (exact) return exact;
    return graphShas.find((s) => s.startsWith(tip)) ?? tip;
  }

  // 从某个 tip 沿第一父提交往回走，取最近几条真实提交
  function historyOf(tipSha: string, limit = 5): SimCommit[] {
    const out: SimCommit[] = [];
    let cur: string | undefined = resolveFull(tipSha);
    while (cur && out.length < limit) {
      out.push({ sha: shortSha(cur), subject: subjectOf.get(cur) || `(无说明) ${shortSha(cur)}` });
      cur = parentsOf.get(cur)?.[0];
    }
    return out.length ? out : [{ sha: shortSha(tipSha), subject: `HEAD · ${shortSha(tipSha)}` }];
  }

  const stagedList: SimFile[] = status.staged.map((f) => ({
    path: f.path,
    staged: true,
    status: f.indexStatus || 'M'
  }));
  const changedList: SimFile[] = [
    ...status.unstaged.map((f) => ({ path: f.path, staged: false, status: f.workTreeStatus || 'M' })),
    ...status.untracked.map((p) => ({ path: p, staged: false, status: '?', untracked: true }))
  ];
  /**
   * 冲突文件必须单列：核心层 getStatus 已把 conflicted 从 unstaged 里排除，
   * 不在这里补一份，界面上「暂存」和「更改」两区都看不到它们。
   */
  const conflictedList: SimFile[] = status.conflicted.map((p) => ({
    path: p,
    staged: false,
    status: 'U',
    conflicted: true
  }));
  return {
    meta: branchRes.branches.map((b) => ({
      name: b.name,
      remote: b.remote,
      tracking: b.upstream ?? undefined,
      isCurrent: b.current
    })),
    base: new Map(
      branchRes.branches.map((b) => [
        b.name,
        { commits: historyOf(b.commit), ahead: b.ahead ?? 0, behind: b.behind ?? 0 }
      ])
    ),
    files: [...conflictedList, ...stagedList, ...changedList],
    remotes: remoteList,
    operation: status.operation ?? 'none'
  };
}

/** 有真实仓库时，用它的分支名 / 文件路径铺候选与卡片内容（只读） */
async function loadFromRepo(): Promise<void> {
  const id = repos.currentId;
  if (id === null) {
    seedSample();
    return;
  }
  loading.value = true;
  try {
    const snap = await readSnapshot(id);
    meta.value = snap.meta;
    base.value = snap.base;
    files.value = snap.files;
    remotes.value = snap.remotes;
    fetchRemote.value = snap.remotes[0]?.name ?? '';
    operation.value = snap.operation;
    // base 换成了刚读到的真实状态：展开缓存与备份都失效
    historyLoaded.value = new Set();
    dropExpandBackup();
    loadBoard();
    await loadTags(id);
    await Promise.all([loadRecords(), loadCommitLog()]);
  } catch {
    seedSample();
    ElMessage.warning('读取真实仓库失败，已切到示例数据');
  } finally {
    loading.value = false;
  }
}

/* ---------------- 画布持久化（按仓库分 key，切回来还在） ---------------- */

const STORE_PREFIX = 'gc-drag-board:';

function storeKey(): string {
  return STORE_PREFIX + (repos.current?.path || 'sample');
}

function loadBoard(): void {
  nodes.value = [];
  ops.value = [];
  try {
    const raw = sessionStorage.getItem(storeKey());
    if (!raw) return;
    const data = JSON.parse(raw) as {
      v?: number;
      nodes?: CanvasNode[];
      ops?: CanvasEdge[];
    };
    // v1 是旧的 fetch 边模型、v2 带工作区 events；都直接丢弃，等于清空重来
    if (data?.v !== 3) return;
    const names = new Set(meta.value.map((m) => m.name));
    nodes.value = (data.nodes ?? [])
      .filter((n) => n && names.has(n.key))
      .map((n) => ({ key: n.key, x: Number(n.x) || 0, y: Number(n.y) || 0 }));
    const keys = new Set(nodes.value.map((n) => n.key));
    ops.value = (data.ops ?? []).filter((o) => o && keys.has(o.from) && keys.has(o.to));
    // id 要接在恢复的数据之后，避免新建的线与旧线撞号
    edgeSeq = ops.value.reduce((m, o) => Math.max(m, Number(String(o.id).replace(/\D/g, '')) || 0), 0);
  } catch {
    /* 解析失败就当空画布 */
  } finally {
    // 从会话恢复或重新读仓库都是新起点，不进撤销栈
    sealHistory();
  }
}

function saveBoard(): void {
  try {
    // 只存画布本身：卡片位置与画布上执行过的操作。
    // 工作区的即时操作不进这里（操作流只记画布），队列也不落盘。
    // 画布空了就删掉这条记录：否则「清空画布」后这个 watcher 会立刻把空壳写回去。
    if (!nodes.value.length && !ops.value.length) {
      sessionStorage.removeItem(storeKey());
      return;
    }
    sessionStorage.setItem(storeKey(), JSON.stringify({ v: 3, nodes: nodes.value, ops: ops.value }));
  } catch {
    /* sessionStorage 不可用时只留在内存 */
  }
}

watch([nodes, ops], saveBoard, { deep: true });

/**
 * 待执行队列不落盘（见方案 11.2）：刷新就丢。
 * 所以队列非空时离开页面要提醒一次。
 */
function onBeforeUnload(ev: BeforeUnloadEvent): void {
  if (!queue.value.length) return;
  ev.preventDefault();
  ev.returnValue = '';
}

watch(
  () => queue.value.length,
  (n) => {
    if (n > 0) window.addEventListener('beforeunload', onBeforeUnload);
    else window.removeEventListener('beforeunload', onBeforeUnload);
  },
  { immediate: true }
);

/* ---------------- 卡片 ---------------- */

/** 每张卡片当前想显示多少条提交（默认 5）；展开时 +20 */
const COMMIT_PAGE = 5;
const COMMIT_STEP = 20;
const commitDepth = ref<Record<string, number>>({});
/** 该分支是否已经拉过完整历史（拉过之后就不再请求） */
const historyLoaded = ref<Set<string>>(new Set());
/** 正在展开的分支（防重复点击） */
const expandingKey = ref('');

function depthOf(key: string): number {
  return commitDepth.value[key] ?? COMMIT_PAGE;
}

/** 卡片上显示的提交：按当前深度切片 */
function commitsOf(key: string): SimCommit[] {
  return (branchOf(key)?.commits ?? []).slice(0, depthOf(key));
}

/** 这条分支的提交是否已经全部显示（用于禁用「展开更多」） */
function historyExhausted(key: string): boolean {
  const total = branchOf(key)?.commits.length ?? 0;
  return historyLoaded.value.has(key) && depthOf(key) >= total;
}

/** 还剩多少条没显示（未知时返回 null） */
function remainingCommits(key: string): number | null {
  if (!historyLoaded.value.has(key)) return null;
  return Math.max(0, (branchOf(key)?.commits.length ?? 0) - depthOf(key));
}

/**
 * 展开更多提交。
 *
 * 第一次展开时用 getLog 按分支拉完整历史（不受分支图 200 节点限制），
 * 同时把 base 里该分支的提交换成完整列表——这样重放与展示同源，
 * 拣选一条很老的提交也能正确出现在目标分支上。
 */
async function expandCommits(key: string): Promise<void> {
  const id = repos.currentId;
  if (id === null) return;
  if (expandingKey.value) return;
  expandingKey.value = key;
  try {
    if (!historyLoaded.value.has(key)) {
      const list = await api.getLog(id, { to: key, maxCount: 10000 });
      const full: SimCommit[] = list.map((c) => ({
        sha: c.shortHash || shortSha(c.hash),
        subject: c.subject || (c.message.split('\n')[0] ?? '')
      }));
      if (full.length) {
        const st = base.value.get(key);
        // 第一次展开前记下原始提交，供清空画布时还原
        if (st && !expandBackup.has(key)) expandBackup.set(key, cloneState(st));
        const next = new Map(base.value);
        next.set(key, { commits: full, ahead: st?.ahead ?? 0, behind: st?.behind ?? 0 });
        base.value = next;
      }
      historyLoaded.value = new Set([...historyLoaded.value, key]);
    }
    commitDepth.value = { ...commitDepth.value, [key]: depthOf(key) + COMMIT_STEP };
    await nextTick();
    // DOM 已更新：重新量高度，再把它夹回可视区
    measureNode(key);
    await nextTick();
    const n = nodeOf(key);
    if (n) n.y = clamp(n.y, 0, stageH.value - nodeHeight(key));
  } catch (err) {
    ElMessage.error(`读取提交失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    expandingKey.value = '';
  }
}

/** 卡片离开画布后丢掉显示深度。完整历史仍留在 base 里，下次展开不用再请求 */
function resetCommitDepth(key?: string): void {
  if (!key) {
    commitDepth.value = {};
    return;
  }
  if (!(key in commitDepth.value)) return;
  const next = { ...commitDepth.value };
  delete next[key];
  commitDepth.value = next;
}

/** 收起：回到默认条数。已拉过的历史还在，可以再展开 */
function collapseCommits(key: string): void {
  if (depthOf(key) <= COMMIT_PAGE) return;
  commitDepth.value = { ...commitDepth.value, [key]: COMMIT_PAGE };
}

function nodeOf(key: string): CanvasNode | undefined {
  return nodes.value.find((n) => n.key === key);
}

function branchOf(key: string): SimBranch | undefined {
  return byName.value.get(key);
}

/** 提交区最大高度：与 .node-commits 的 max-height 保持一致（12 行 × 22px） */
const COMMIT_LIST_MAX = 264;

/**
 * 卡片的真实高度（由模板测得）。
 *
 * 不再用常量估算：`.node-commits` 的 padding、`.commit-more` 的 margin、
 * 提交行之间的 gap 都会让实际高度比算式多几像素，估算值一偏，
 * 连线的中线就不在卡片正中，两侧看起来对不齐。
 */
const nodeHeights = ref<Record<string, number>>({});
const measuredEls = new Map<string, HTMLElement>();

function setNodeEl(key: string, el: unknown): void {
  const node = el as HTMLElement | null;
  if (!node) return;
  measuredEls.set(key, node);
  measureNode(key);
}

function measureNode(key: string): void {
  const el = measuredEls.get(key);
  if (!el) return;
  const h = el.offsetHeight;
  if (h && nodeHeights.value[key] !== h) {
    nodeHeights.value = { ...nodeHeights.value, [key]: h };
  }
}

/** 先取实测高度，量不到时退回估算（首帧 / 未在画布上） */
function nodeHeight(key: string): number {
  const measured = nodeHeights.value[key];
  if (measured) return measured;
  const tagRow = tagsOf(key).length ? 20 : 0;
  const listH = Math.min(commitsOf(key).length * COMMIT_H, COMMIT_LIST_MAX);
  return HEAD_H + listH + tagRow + 19 + PAD_B;
}

/** 卡片内容变了（加标签、展开提交、切分支）就重测，让连线中线跟着走 */
watch(
  [() => tags.value.length, commitDepth],
  async () => {
    await nextTick();
    for (const key of measuredEls.keys()) measureNode(key);
  },
  { deep: true }
);

function clamp(v: number, lo: number, hi: number): number {
  if (hi < lo) return lo;
  return Math.min(Math.max(v, lo), hi);
}

/** 依次找空位：三列错开，避免新卡片完全叠在一起 */
function nextFreeSpot(): { x: number; y: number } {
  const stepX = 270;
  const stepY = 96;
  for (let i = 0; i < 40; i++) {
    const x = 16 + (i % 3) * stepX;
    const y = 14 + Math.floor(i / 3) * stepY;
    const hit = nodes.value.some((n) => Math.abs(n.x - x) < 60 && Math.abs(n.y - y) < 50);
    if (!hit) return { x, y };
  }
  return { x: 16 + (nodes.value.length % 3) * stepX, y: 14 + nodes.value.length * 24 };
}

/** 卡片上加一张：不是 Git 操作，所以不入队、不进操作流 */
function addNodeAt(name: string, x: number, y: number): void {
  if (nodeKeys.value.has(name)) return;
  const b = branchOf(name);
  if (!b) return;
  pushHistory();
  const h = HEAD_H + b.commits.length * COMMIT_H + PAD_B;
  nodes.value.push({
    key: name,
    x: clamp(x, 0, stageW.value - NODE_W),
    y: clamp(y, 0, stageH.value - h)
  });
  if (!selected.value && !b.remote) selected.value = name;
}

function ensureNode(name: string): void {
  if (nodeKeys.value.has(name)) return;
  const spot = nextFreeSpot();
  addNodeAt(name, spot.x, spot.y);
}

/** 删卡片：连带删掉所有经过它的操作，目标卡片的提交由重放自动回退 */
function removeNode(key: string): void {
  pushHistory();
  resetCommitDepth(key);
  // 这张卡的历史回到首次装载的样子，展开备份对它已无意义
  expandBackup.delete(key);
  ops.value = ops.value.filter((o) => o.from !== key && o.to !== key);
  if (selected.value === key) selected.value = '';
  // 悬停/待接状态里若指向这张卡也要收掉
  if (link.value && (link.value.from === key || link.value.hover === key)) cancelPin();
  nodes.value = nodes.value.filter((n) => n.key !== key);
}

/** 卡片头部的小标记：它作为目标收到的最近一条**已执行**操作 */
function receivedLabel(key: string): string {
  const last = [...ops.value].reverse().find((o) => o.to === key);
  if (!last) return '';
  return `已${last.label}`;
}

/** 这张卡还有几条排队中的操作（未执行，不影响卡片上的提交） */
function queuedCountOf(key: string): number {
  return queue.value.filter((q) => q.to === key || q.from === key).length;
}

/** 从画布上撤掉一条线：只是把这条操作从序列里去掉，其余全部重放 */
/** 撤掉一条线：已执行的回退历史，待执行的只是移出队列 */
function removeEdge(id: string): void {
  const inQueue = queue.value.find((q) => q.id === id);
  const executed = inQueue ? undefined : ops.value.find((o) => o.id === id);
  if (!inQueue && !executed) return;
  pushHistory();
  if (inQueue) {
    queue.value = queue.value.filter((q) => q.id !== id);
    blockedId.value = blockedId.value === id ? '' : blockedId.value;
    skippedIds.value = skippedIds.value.filter((s) => s !== id);
    if (hoverEdgeId.value === id) hoverEdgeId.value = '';
    ElMessage.info(`已从操作流移出「${inQueue.label}」`);
    return;
  }
  ops.value = ops.value.filter((o) => o.id !== id);
  const op = executed;
  if (hoverEdgeId.value === id) hoverEdgeId.value = '';
  if (op) ElMessage.info(`已撤掉「${op.label}」，目标卡片的提交和右侧记录一起回退`);
}

/** 悬停在哪条线上：命中时把线中点的标签换成 × */
const hoverEdgeId = ref('');
let hoverHideTimer: ReturnType<typeof setTimeout> | null = null;

function clearHoverTimer(): void {
  if (hoverHideTimer) {
    clearTimeout(hoverHideTimer);
    hoverHideTimer = null;
  }
}

/** 指针进入某条线的命中区 */
function onEdgeHover(id: string): void {
  // 正在拉线时不做删除交互，避免和拖动抢指针
  if (link.value?.armed) return;
  clearHoverTimer();
  hoverEdgeId.value = id;
}

/** 离开连线命中区：稍等再隐，避免在相邻边的间隙里闪烁 */
function onEdgeLeave(): void {
  clearHoverTimer();
  hoverHideTimer = setTimeout(() => {
    hoverEdgeId.value = '';
  }, 120);
}

/** 停在 × 上：清掉待隐定时器并钉住这一条，避免 pointerleave 把它清回去 */
function onDeleteHover(id: string): void {
  clearHoverTimer();
  hoverEdgeId.value = id;
}

function onDeleteClick(id: string): void {
  clearHoverTimer();
  removeEdge(id);
}

/* ---------------- 卡片拖动 / 拉线 ---------------- */

interface NodeDrag {
  key: string;
  dx: number;
  dy: number;
  /** 按下时的位置。松手且真的挪动了才记一步撤销 */
  x0: number;
  y0: number;
}

interface LinkDrag {
  from: string;
  commit?: string;
  /** 按住 Shift 起线 = 变基（方向：from 被重写，落点只是基线） */
  rebase: boolean;
  /** 起点（画布坐标） */
  sx: number;
  sy: number;
  /** 当前点（画布坐标） */
  x: number;
  y: number;
  hover: string;
  /** 提交行要走过阈值才算拉线，否则当点击 */
  armed: boolean;
  /** true：松手后线留在待接状态，等下一次点击选目标（点选接法） */
  pin: boolean;
  client0: { x: number; y: number };
}

const movingKey = ref('');
const link = ref<LinkDrag | null>(null);
const nodeDrag = ref<NodeDrag | null>(null);

function stagePoint(clientX: number, clientY: number): { x: number; y: number } {
  const r = stageEl.value?.getBoundingClientRect();
  if (!r) return { x: 0, y: 0 };
  return { x: clientX - r.left, y: clientY - r.top };
}

function beginNodeDrag(ev: PointerEvent, n: CanvasNode): void {
  if (ev.button !== 0) return;
  const p = stagePoint(ev.clientX, ev.clientY);
  nodeDrag.value = { key: n.key, dx: p.x - n.x, dy: p.y - n.y, x0: n.x, y0: n.y };
  movingKey.value = n.key;
  window.addEventListener('pointermove', onNodeDragMove);
  window.addEventListener('pointerup', endNodeDrag, { once: true });
}

function onNodeDragMove(ev: PointerEvent): void {
  const d = nodeDrag.value;
  if (!d) return;
  const n = nodeOf(d.key);
  if (!n) return;
  const p = stagePoint(ev.clientX, ev.clientY);
  n.x = clamp(p.x - d.dx, 0, stageW.value - NODE_W);
  n.y = clamp(p.y - d.dy, 0, stageH.value - nodeHeight(d.key));
}

function endNodeDrag(): void {
  const drag = nodeDrag.value;
  nodeDrag.value = null;
  movingKey.value = '';
  window.removeEventListener('pointermove', onNodeDragMove);
  if (!drag) return;
  const n = nodeOf(drag.key);
  if (!n || (n.x === drag.x0 && n.y === drag.y0)) return;
  const snap = takeSnap();
  const prev = snap.nodes.find((item) => item.key === drag.key);
  if (prev) {
    prev.x = drag.x0;
    prev.y = drag.y0;
  }
  commitPast(snap);
}

/** 出线口：卡片右缘中点（不区分方向，边会自己挑侧） */
function portPoint(key: string): { x: number; y: number } {
  const n = nodeOf(key);
  if (!n) return { x: 0, y: 0 };
  return { x: n.x + NODE_W, y: n.y + nodeHeight(key) / 2 };
}

function beginLink(ev: PointerEvent, key: string, commit?: SimCommit): void {
  if (ev.button !== 0) return;
  ev.stopPropagation();
  const p = portPoint(key);
  link.value = {
    from: key,
    commit: commit?.sha,
    rebase: !commit && ev.shiftKey,
    sx: p.x,
    sy: p.y,
    x: p.x,
    y: p.y,
    hover: '',
    // 只有出线口一按下就算「已起线」；提交行要先移动过阈值，避免和点击冲突
    armed: !commit,
    pin: false,
    client0: { x: ev.clientX, y: ev.clientY }
  };
  window.addEventListener('pointermove', onLinkMove);
  window.addEventListener('pointerup', endLink, { once: true });
}

/**
 * 点选接法：轻点出线口不拖动时，松手后线留在「待接」状态，
 * 再点任意目标卡片即完成。触控和「不知道要拖」的人都靠这条。
 */
function pendingLink(): boolean {
  return Boolean(link.value?.armed && link.value?.pin);
}

function onNodeClick(key: string): void {
  const l = link.value;
  if (l?.armed && l.pin) {
    if (l.from === key) {
      cancelPin();
      return;
    }
    if (canLink(l, key)) {
      const draft = queuedFor(l, key);
      cancelPin();
      if (draft) enqueue(draft);
      return;
    }
    ElMessage.warning(pickHint(key));
    return;
  }
  // 点卡片只是设「画布焦点」（视觉），任何卡片都能点，远程也可以
  selected.value = key;
}

function cancelPin(): void {
  link.value = null;
  window.removeEventListener('pointermove', onLinkMove);
}

/** 接不上时给一句人话，而不是静默失败 */
function pickHint(target: string): string {
  const l = link.value;
  const from = l ? branchOf(l.from) : undefined;
  if (!from) return '这个方向接不上';
  const to = branchOf(target);
  if (!to) return '这个方向接不上';
  if (l?.commit) return '提交只能拣选到本地分支';
  if (from.remote && to.remote) return '远程分支不能连远程分支；拉取请连到本地分支';
  return '这个方向接不上';
}

/** 起线时的提示语：区分合并 / 变基 / 拉取 / 推送 */
function linkStartHint(l: LinkDrag): string {
  if (l.commit) return `已拿起提交 ${l.commit} 的线，点一张本地分支卡片接上`;
  if (l.rebase) return `已拿起 ${l.from} 的变基线（Shift），点一张本地卡片作为基线`;
  return `已拿起 ${l.from} 的线，点一张卡片接上；点空白处取消`;
}

function onLinkMove(ev: PointerEvent): void {
  const l = link.value;
  if (!l) return;
  if (!l.armed) {
    const far = Math.hypot(ev.clientX - l.client0.x, ev.clientY - l.client0.y) > 4;
    if (!far) return;
    l.armed = true;
  }
  const p = stagePoint(ev.clientX, ev.clientY);
  l.x = p.x;
  l.y = p.y;
  const el = document.elementFromPoint(ev.clientX, ev.clientY);
  const hit = (el?.closest('[data-node-key]') as HTMLElement | null)?.dataset.nodeKey ?? '';
  l.hover = hit && canLink(l, hit) ? hit : '';
}

/** 这条线能不能落到 target */
function canLink(l: { from: string; commit?: string; rebase?: boolean }, target: string): boolean {
  if (!target || l.from === target) return false;
  const from = branchOf(l.from);
  const to = branchOf(target);
  if (!from || !to) return false;
  // 提交只能拣选到本地分支
  if (l.commit) return !to.remote;
  // 远程只接本地（拉取）；本地可接本地（合并 / 变基）或远程（推送）
  if (from.remote) return !to.remote;
  return true;
}

/** 模板里判断某个卡片此刻是否是可落点 */
function linkOk(key: string): boolean {
  const l = link.value;
  return Boolean(l?.armed) && canLink(l!, key);
}

function linkBad(key: string): boolean {
  const l = link.value;
  if (!l?.armed) return false;
  return l.from !== key && !canLink(l, key);
}

/** 画布空白处按下：待接状态取消；否则只是取消当前分支选中 */
function onStagePointerDown(ev: PointerEvent): void {
  // 点到卡片/端口/提交行时不走这里（它们各自 stopPropagation），双保险
  const el = ev.target as Element | null;
  if (el?.closest('.node')) return;
  if (pendingLink()) {
    cancelPin();
    ElMessage.info('已取消这条线');
    return;
  }
  selected.value = '';
}

function endLink(ev: PointerEvent): void {
  const l = link.value;
  window.removeEventListener('pointermove', onLinkMove);
  if (!l || !l.armed) {
    link.value = null;
    return;
  }

  const el = document.elementFromPoint(ev.clientX, ev.clientY);
  const nodeHit = (el?.closest('[data-node-key]') as HTMLElement | null)?.dataset.nodeKey ?? '';
  if (nodeHit && canLink(l, nodeHit)) {
    link.value = null;
    const draft = queuedFor(l, nodeHit);
    if (draft) enqueue(draft);
    return;
  }

  // 只点了一下、没拖到任何卡片：转成「待接」状态，等下一次点击选目标
  const moved = Math.hypot(ev.clientX - l.client0.x, ev.clientY - l.client0.y) > 4;
  if (!moved) {
    l.pin = true;
    l.hover = '';
    ElMessage.info(linkStartHint(l));
    return;
  }

  // 拖过但又落在非法位置：线消失，不留痕
  link.value = null;
}

/** 由一条线推导出要入队的操作（不弹确认、不当场生效） */
function queuedFor(l: { from: string; commit?: string; rebase?: boolean }, target: string): EdgeDraft | null {
  const from = branchOf(l.from);
  const to = branchOf(target);
  if (!from || !to) return null;
  if (l.commit) {
    const c = from.commits.find((x) => x.sha === l.commit);
    if (!c) return null;
    return { from: from.name, to: to.name, kind: 'cherry_pick', label: '拣选', commit: c.sha };
  }
  if (from.remote) return { from: from.name, to: to.name, kind: 'pull', label: '拉取' };
  if (to.remote) return { from: from.name, to: to.name, kind: 'push', label: '推送' };
  // 本地对本地：默认合并，按住 Shift 是变基
  if (l.rebase) return { from: from.name, to: to.name, kind: 'rebase', label: '变基' };
  return { from: from.name, to: to.name, kind: 'merge', label: '合并' };
}

/**
 * 左栏右键「变基到…」：语义与连线一致，from 被重写、to 只是基线。
 * 单独一个函数，是因为它不经过拖拽。
 */
function enqueueRebase(fromName: string, ontoName: string): void {
  if (!branchOf(fromName) || !branchOf(ontoName)) return;
  enqueue({ from: fromName, to: ontoName, kind: 'rebase', label: '变基' });
}

/**
 * 队列项要执行的步骤。
 *
 * 真实工具都作用于「当前分支」，所以落点不是 HEAD 时要先检出。
 * 检出与操作分成两步，总确认里能看到实际跑几步。
 */
/**
 * 队列项要执行的步骤。
 *
 * 目标不是当前 HEAD 时不再插一步 git switch：把落点作为 `into` 传下去，
 * 核心层会在独立 worktree 里检出目标分支执行，主工作区全程不切分支。
 */
function stepsForQueued(d: EdgeDraft): QueuedStep[] {
  const steps: QueuedStep[] = [];

  if (d.kind === 'push') {
    // 推送不切分支：git_push 取 branch 参数
    const remote = d.to.split('/')[0] ?? 'origin';
    const rb = d.to.split('/').slice(1).join('/');
    steps.push({
      tool: 'git_push',
      params: { remote, branch: d.from },
      command: `git push ${remote} ${d.from}:${rb}`
    });
    return steps;
  }

  const remote = d.from.split('/')[0] ?? 'origin';
  const rb = d.from.split('/').slice(1).join('/');

  if (d.kind === 'cherry_pick') {
    steps.push({
      tool: 'git_cherry_pick',
      params: { commit: d.commit, into: d.to },
      command: `git cherry-pick ${d.commit}`
    });
    return steps;
  }

  if (d.kind === 'rebase') {
    // 与 merge / pull / cherry-pick 方向相反：into 是被重写的那条分支，branch 是基线
    steps.push({
      tool: 'git_rebase',
      params: { branch: d.to, into: d.from },
      command: `git rebase ${d.to}`
    });
    return steps;
  }

  if (d.kind === 'pull') {
    steps.push({
      tool: 'git_pull',
      params: { remote, branch: rb, into: d.to },
      command: `git pull ${remote} ${rb}`
    });
    return steps;
  }

  steps.push({
    tool: 'git_merge',
    params: { branch: d.from, into: d.to },
    command: `git merge ${d.from}`
  });
  return steps;
}

/** 队列项的主工具（用于日志展示） */
function primaryTool(d: EdgeDraft): string {
  if (d.kind === 'cherry_pick') return 'git_cherry_pick';
  if (d.kind === 'push') return 'git_push';
  if (d.kind === 'pull') return 'git_pull';
  if (d.kind === 'rebase') return 'git_rebase';
  return 'git_merge';
}

/* ---------------- 操作记录 ---------------- */

interface LogRow {
  id: string;
  time: string;
  label: string;
  tool: string;
  command: string;
  detail: string;
  /** 有值说明这行来自一条画布连线，可以点 × 撤掉 */
  edgeId?: string;
}

let edgeSeq = 0;

/* ---------------- 画布撤销 / 重做（只在内存，不落盘） ---------------- */

interface CanvasSnap {
  nodes: CanvasNode[];
  queue: CanvasEdge[];
  ops: CanvasEdge[];
  edgeSeq: number;
  blockedId: string;
  skippedIds: string[];
  solvedIds: string[];
  /** 卡片显示深度：撤销/重做后展开状态也要忠实 */
  commitDepth: Record<string, number>;
}

const HISTORY_LIMIT = 50;
const past: CanvasSnap[] = [];
const future: CanvasSnap[] = [];
let applyingHistory = false;

function cloneEdge(edge: CanvasEdge): CanvasEdge {
  return {
    ...edge,
    steps: edge.steps?.map((step) => ({ ...step, params: { ...step.params } }))
  };
}

function takeSnap(): CanvasSnap {
  return {
    nodes: nodes.value.map((n) => ({ ...n })),
    queue: queue.value.map(cloneEdge),
    ops: ops.value.map(cloneEdge),
    edgeSeq,
    blockedId: blockedId.value,
    skippedIds: [...skippedIds.value],
    solvedIds: [...solvedIds.value],
    commitDepth: { ...commitDepth.value }
  };
}

function applySnap(snap: CanvasSnap): void {
  applyingHistory = true;
  nodes.value = snap.nodes.map((n) => ({ ...n }));
  queue.value = snap.queue.map(cloneEdge);
  ops.value = snap.ops.map(cloneEdge);
  edgeSeq = snap.edgeSeq;
  blockedId.value = snap.blockedId;
  skippedIds.value = [...snap.skippedIds];
  solvedIds.value = [...snap.solvedIds];
  // 深度可能比当前 base 的条数多（例如撤销「清空画布」时 base 已回到首次装载的短列表），按实际条数夹一次
  const depth: Record<string, number> = {};
  for (const [key, d] of Object.entries(snap.commitDepth)) {
    const total = byName.value.get(key)?.commits.length ?? 0;
    depth[key] = Math.min(d, Math.max(total, COMMIT_PAGE));
  }
  commitDepth.value = depth;
  const keys = new Set(nodes.value.map((n) => n.key));
  if (selected.value && !keys.has(selected.value)) selected.value = '';
  if (link.value && !keys.has(link.value.from)) cancelPin();
  applyingHistory = false;
}

function commitPast(snap: CanvasSnap): void {
  if (applyingHistory) return;
  past.push(snap);
  if (past.length > HISTORY_LIMIT) past.shift();
  future.length = 0;
}

/** 改画布之前调用：把当前状态压进撤销栈 */
function pushHistory(): void {
  commitPast(takeSnap());
}

/** 真执行已经改了仓库，旧的画布步骤不能再撤回去 */
function sealHistory(): void {
  past.length = 0;
  future.length = 0;
}

function undoCanvas(): void {
  const snap = past.pop();
  if (!snap) return;
  future.push(takeSnap());
  applySnap(snap);
}

function redoCanvas(): void {
  const snap = future.pop();
  if (!snap) return;
  past.push(takeSnap());
  applySnap(snap);
}

function onCanvasKeydown(ev: KeyboardEvent): void {
  if (mode.value !== 'canvas') return;
  if (wsConfirmVisible.value || askDialog.value.open) return;
  const target = ev.target;
  if (target instanceof HTMLElement) {
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (target.closest('.el-dialog, .el-message-box, .el-overlay')) return;
  }
  const metaKey = ev.ctrlKey || ev.metaKey;
  if (!metaKey || ev.altKey) return;
  const key = ev.key.toLowerCase();
  if (key === 'z' && !ev.shiftKey) {
    ev.preventDefault();
    undoCanvas();
  } else if (key === 'y' || (key === 'z' && ev.shiftKey)) {
    ev.preventDefault();
    redoCanvas();
  }
}

/**
 * 操作流：统一由 ops 派生。每行都可 × 撤销（把这条操作从序列里去掉，其余重放）。
 */
const logs = computed<LogRow[]>(() =>
  ops.value
    .map((op) => ({
      id: op.id,
      time: op.time ?? '',
      label: labelOfOp(op),
      tool: op.tool ?? toolOfKind(op.kind),
      command: op.command ?? '',
      detail: '已执行',
      edgeId: op.id
    }))
    // 时间倒序；同一秒内用 id 兜底
    .sort((a, b) => {
      if (a.time !== b.time) return a.time < b.time ? 1 : -1;
      return a.id < b.id ? 1 : -1;
    })
);

function labelOfOp(op: CanvasEdge): string {
  if (op.kind === 'cherry_pick') return `把 ${op.commit ?? ''} 拣选到 ${op.to}`;
  if (op.kind === 'push') return `把 ${op.from} 推送到 ${op.to}`;
  if (op.kind === 'pull') return `把 ${op.from} 拉取到 ${op.to}`;
  if (op.kind === 'rebase') return `把 ${op.from} 变基到 ${op.to}`;
  return `把 ${op.from} 合并进 ${op.to}`;
}

function toolOfKind(kind: EdgeKind): string {
  if (kind === 'cherry_pick') return 'git_cherry_pick';
  if (kind === 'push') return 'git_push';
  if (kind === 'pull') return 'git_pull';
  if (kind === 'rebase') return 'git_rebase';
  return 'git_merge';
}

/**
 * 队列构成统计：这批要干什么。队列空时整块隐藏（见模板 v-if）。
 */
const queueSummary = computed(() => {
  const counts = new Map<string, number>();
  for (const q of queue.value) counts.set(q.label, (counts.get(q.label) ?? 0) + 1);
  return [...counts].map(([label, n]) => ({ label, n }));
});

function now(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function clearBoard(): void {
  if (nodes.value.length || ops.value.length || queue.value.length) pushHistory();
  nodes.value = [];
  ops.value = [];
  queue.value = [];
  selected.value = '';
  blockedId.value = '';
  skippedIds.value = [];
  resetCommitDepth();
  // 把「展开更多」换掉的历史还原，并清掉已加载标记：再次拖入与第一次一致
  if (expandBackup.size) {
    const next = new Map(base.value);
    for (const [name, st] of expandBackup) next.set(name, cloneState(st));
    base.value = next;
    expandBackup.clear();
  }
  historyLoaded.value = new Set();
  if (pendingLink()) cancelPin();
  try {
    sessionStorage.removeItem(storeKey());
  } catch {
    /* ignore */
  }
  ElMessage.info('画布已清空，真实仓库未受影响');
}

/* ---------------- 更改区多选 ---------------- */

function isPicked(path: string): boolean {
  return pickedFiles.value.includes(path);
}

function togglePick(path: string): void {
  pickedFiles.value = isPicked(path) ? pickedFiles.value.filter((p) => p !== path) : [...pickedFiles.value, path];
}

/** 全选/全不选某一侧（按 staged 区分） */
function togglePickAll(staged: boolean): void {
  const list = (staged ? stagedFiles.value : changedFiles.value).map((f) => f.path);
  const allPicked = list.every((p) => isPicked(p));
  pickedFiles.value = allPicked
    ? pickedFiles.value.filter((p) => !list.includes(p))
    : [...new Set([...pickedFiles.value, ...list])];
}

function pickCountOf(staged: boolean): number {
  return (staged ? stagedFiles.value : changedFiles.value).filter((f) => isPicked(f.path)).length;
}

/**
 * 框选：在投放区按住**右键**拉矩形，批量勾选。
 *
 * 左键留给行本身：单击选中这一条、拖拽搬运文件。这样两种手势不再抢同一个按键，
 * 也就不用长按计时器去猜意图。
 *
 * - 右键拖拽 → 拉框
 * - 右键单击（没拖动）→ 不改选择，只拦掉浏览器菜单
 */
interface MarqueeState {
  staged: boolean;
  /** 起点与当前点（相对投放区） */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** 框选开始前已选中的，框选是「加上」而不是「替换」 */
  base: string[];
  active: boolean;
}

const marquee = ref<MarqueeState | null>(null);
/** 位移超过这个值才算框选，否则当右键单击 */
const MARQUEE_MIN = 4;

type ZoneEl = HTMLElement;

function zonePoint(el: ZoneEl, ev: PointerEvent): { x: number; y: number } {
  const r = el.getBoundingClientRect();
  return { x: ev.clientX - r.left, y: ev.clientY - r.top };
}

/** 收掉框选：移除监听 */
function endMarquee(): void {
  marquee.value = null;
  window.removeEventListener('pointermove', onZonePointerMove);
  window.removeEventListener('pointerup', onZonePointerUp);
}

/** 在投放区按下右键才开始框选；左键交给行自己处理 */
function onZonePointerDown(ev: PointerEvent, staged: boolean, zoneEl: unknown): void {
  if (ev.button !== 2) return;
  const el = zoneEl as ZoneEl | null;
  if (!el) return;

  const p = zonePoint(el, ev);
  marquee.value = {
    staged,
    x0: p.x,
    y0: p.y,
    x1: p.x,
    y1: p.y,
    base: [...pickedFiles.value],
    active: false
  };
  window.addEventListener('pointermove', onZonePointerMove);
  window.addEventListener('pointerup', onZonePointerUp);
}

function onZonePointerMove(ev: PointerEvent): void {
  const m = marquee.value;
  if (!m) return;
  const el = zoneContainers.get(m.staged ? 'stage' : 'change');
  if (!el) return;
  const p = zonePoint(el, ev);
  m.x1 = p.x;
  m.y1 = p.y;
  // 够不够得着才算「拖」；只是右键点一下不算框选
  if (!m.active && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) >= MARQUEE_MIN) m.active = true;
  if (!m.active) return;
  applyMarquee(m, el);
}

/** 把落在矩形里的行加入选中集（保留框选前的选择） */
function applyMarquee(m: MarqueeState, el: ZoneEl): void {
  const left = Math.min(m.x0, m.x1);
  const right = Math.max(m.x0, m.x1);
  const top = Math.min(m.y0, m.y1);
  const bottom = Math.max(m.y0, m.y1);
  const rows = el.querySelectorAll<HTMLElement>('[data-file-path]');
  const hit: string[] = [];
  rows.forEach((row) => {
    const rr = row.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const rx = rr.left - er.left;
    const ry = rr.top - er.top;
    // 行与矩形有交集即算命中
    const overlap = rx < right && rx + rr.width > left && ry < bottom && ry + rr.height > top;
    if (!overlap) return;
    const path = row.dataset.filePath;
    if (path && !row.dataset.fileDisabled) hit.push(path);
  });
  pickedFiles.value = [...new Set([...m.base, ...hit])];
}

function onZonePointerUp(): void {
  const wasActive = marquee.value?.active ?? false;
  endMarquee();
  if (wasActive) ElMessage.success(`框选完成，已选中 ${pickedFiles.value.length} 个`);
}

/** 左键单击行：只选这一条 */
function pickOnly(path: string): void {
  if (pickedFiles.value.length === 1 && pickedFiles.value[0] === path) return;
  pickedFiles.value = [path];
}

/** 投放区元素引用：框选需要按容器坐标换算 */
const zoneContainers = new Map<'stage' | 'change', HTMLElement>();
function setZoneRef(kind: 'stage' | 'change', el: unknown): void {
  const node = el as HTMLElement | null;
  if (node) zoneContainers.set(kind, node);
  else zoneContainers.delete(kind);
}

/** 框选框的样式（相对投放区） */
function marqueeStyle(): Record<string, string> {
  const m = marquee.value;
  if (!m?.active) return {};
  const left = Math.min(m.x0, m.x1);
  const top = Math.min(m.y0, m.y1);
  return {
    left: `${left}px`,
    top: `${top}px`,
    width: `${Math.abs(m.x1 - m.x0)}px`,
    height: `${Math.abs(m.y1 - m.y0)}px`
  };
}

function isMarqueeing(staged: boolean): boolean {
  return Boolean(marquee.value?.active && marquee.value.staged === staged);
}

/** 拖一个文件时，若它已被勾选，则整批拖 */
function filesToDrag(path: string, staged: boolean): { paths: string[]; staged: boolean } {
  if (!isPicked(path)) return { paths: [path], staged };
  const group = (staged ? stagedFiles.value : changedFiles.value).filter((f) => isPicked(f.path));
  return { paths: group.length ? group.map((f) => f.path) : [path], staged };
}

/* ---------------- 待执行队列 ---------------- */

/**
 * 两步操作是否等价。拣选按提交判，其余按分支与类型判。
 * 同一个提交可以拣到不同目标分支（允许），但同一目标只该有一条。
 */
function sameOp(
  a: { from: string; to: string; kind: EdgeKind; commit?: string },
  b: { from: string; to: string; kind: EdgeKind; commit?: string }
): boolean {
  return a.from === b.from && a.to === b.to && a.kind === b.kind && (a.commit ?? '') === (b.commit ?? '');
}

/** 画布连线只入队：不弹确认、不当场生效 */
function enqueue(draft: EdgeDraft): void {
  // 同一个提交对同一目标只排一次；同一对分支的同种操作也只排一次
  if (queue.value.some((q) => sameOp(q, draft))) {
    ElMessage.info('这一步已经在操作流里了');
    return;
  }
  if (ops.value.some((o) => sameOp(o, draft))) {
    ElMessage.info('这一步已经执行过了');
    return;
  }
  const steps = stepsForQueued(draft);
  const primary = steps[steps.length - 1];
  pushHistory();
  queue.value.push({
    id: `q${++edgeSeq}`,
    tool: primaryTool(draft),
    command: primary?.command ?? '',
    steps,
    ...draft
  });
  blockedId.value = '';
  skippedIds.value = [];
  const count = steps.length > 1 ? `（${steps.length} 步）` : '';
  ElMessage.success(`已加入操作流${count}，点「执行全部」才会生效`);
}

function removeQueued(id: string): void {
  if (!queue.value.some((q) => q.id === id)) return;
  pushHistory();
  queue.value = queue.value.filter((q) => q.id !== id);
  if (blockedId.value === id) blockedId.value = '';
  skippedIds.value = skippedIds.value.filter((s) => s !== id);
}

function clearQueue(): void {
  if (!queue.value.length) return;
  pushHistory();
  queue.value = [];
  blockedId.value = '';
  skippedIds.value = [];
}

const queueDragId = ref('');
const queueDragOver = ref(-1);

function onQueueDragStart(ev: DragEvent, id: string): void {
  if (runningId.value) {
    ev.preventDefault();
    return;
  }
  if (!ev.dataTransfer) return;
  ev.dataTransfer.effectAllowed = 'move';
  ev.dataTransfer.setData('text/plain', id);
  queueDragId.value = id;
}

function onQueueDragOver(ev: DragEvent, index: number): void {
  if (!queueDragId.value || runningId.value) return;
  ev.preventDefault();
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
  queueDragOver.value = index;
}

function onQueueDrop(index: number): void {
  const from = queue.value.findIndex((q) => q.id === queueDragId.value);
  queueDragId.value = '';
  queueDragOver.value = -1;
  if (from < 0) return;
  reorderQueue(from, index);
}

function onQueueDragEnd(): void {
  queueDragId.value = '';
  queueDragOver.value = -1;
}

/** 把第 from 条拖到第 to 条的位置。进行中不改顺序 */
function reorderQueue(from: number, to: number): void {
  if (runningId.value) return;
  if (from === to || from < 0 || to < 0 || from >= queue.value.length || to >= queue.value.length) return;
  pushHistory();
  const next = [...queue.value];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  queue.value = next;
}

/** 一条执行完：移出队列、进入 ops（进入重放） */
function finishQueued(op: CanvasEdge): void {
  queue.value = queue.value.filter((q) => q.id !== op.id);
  skippedIds.value = skippedIds.value.filter((s) => s !== op.id);
  ops.value.push({ ...op, id: `e${++edgeSeq}`, time: now() });
}

/**
 * 执行完一批后重读仓库：真执行已经改了仓库，
 * 页面上的 base 要以真实状态为准，不能再靠模拟重放。
 */
async function refreshAfterRun(): Promise<void> {
  const id = repos.currentId;
  if (id === null) return;
  try {
    const snap = await readSnapshot(id);
    meta.value = snap.meta;
    base.value = snap.base;
    files.value = snap.files;
    remotes.value = snap.remotes;
    operation.value = snap.operation;
    // base 换成真实仓库的最新状态：展开缓存与备份都失效
    historyLoaded.value = new Set();
    dropExpandBackup();
    // 真执行过的操作已经进了仓库的历史，画布上的模拟记录清掉，避免重复叠加
    ops.value = [];
    const names = new Set(snap.meta.map((m) => m.name));
    nodes.value = nodes.value.filter((n) => names.has(n.key));
    queue.value = queue.value.filter((q) => names.has(q.from) && names.has(q.to));
    await loadTags(id);
  } catch {
    /* 刷新失败不影响已执行的结果 */
  }
}

/**
 * 冲突停下后点「重新检查并继续」。
 *
 * worktree 方案下失败即回滚，主工作区不会留下冲突，所以这里不读工作区状态，
 * 只用只读预演判断这一步现在还能不能跑：
 * - 已经合过（from 已在 into 历史里）→ 跳过，记为已解决
 * - 预演仍冲突 → 提示先去合并页选边，不清队列
 * - 其余（已干净 / 无法预演）→ 直接重跑这条
 */
async function resumeQueue(): Promise<void> {
  const op = queue.value.find((q) => q.id === blockedId.value);
  if (!op) {
    await runQueue();
    return;
  }
  const id = repos.currentId;
  if (id === null) return;
  sealHistory();
  runningId.value = op.id;
  await nextTick();
  try {
    const verdict = await checkResolvable(op);
    runningId.value = '';
    if (verdict === 'done') {
      // 目标分支上已经有了：不重跑，直接记成已解决
      solvedIds.value = [...solvedIds.value, op.id];
      finishQueued(op);
      blockedId.value = '';
      skippedIds.value = [];
      ElMessage.success('这一步的目标分支已包含该改动，跳过继续');
      await refreshAfterRun();
      await runQueue();
      return;
    }
    if (verdict === 'conflicts') {
      ElMessage.warning('这一步仍会冲突，请先在合并页预演并选边，再回来重试');
      return;
    }
    // 已干净或无法预演：直接重跑这条
    await runQueue();
  } catch {
    runningId.value = '';
    ElMessage.warning('预演失败，未继续');
  }
}

/**
 * 判断停下那一步现在能不能跑。
 * 只读预演，不碰任何工作区（worktree 失败已回滚，主工作区没有遗留冲突可查）。
 */
async function checkResolvable(op: CanvasEdge): Promise<'done' | 'conflicts' | 'unknown'> {
  const id = repos.currentId;
  if (id === null) return 'unknown';
  // 只对「合进本地分支」这类能预演的操作用预演判断
  if (op.kind !== 'merge' && op.kind !== 'pull') return 'unknown';
  if (metaOf(op.to)?.remote) return 'unknown';
  try {
    const res = await api.mergeRehearse(id, { into: op.to, from: op.from, fetch: false });
    if (res.alreadyUpToDate || res.situation === 'already_merged') return 'done';
    if (res.outcome === 'conflicts') return 'conflicts';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * 逐条执行队列。
 *
 * 冲突处理：遇冲突立即停，前面已成功的保留，
 * 剩余标「未执行」不清空；该步已回滚，可在合并页选边后点「重新检查并继续」。
 * 不自动跳过、不自动中止。
 */
async function runQueue(): Promise<void> {
  if (runningId.value) return;
  if (!queue.value.length) {
    ElMessage.warning('操作流是空的');
    return;
  }
  // 第一次点（没有卡住的）先总确认；冲突后续跑不再问
  if (!blockedId.value && !(await confirmQueueOnce())) return;
  sealHistory();

  // 整批前抓一次：来源若是 origin/* 才合得到最新；失败只警告，不阻断整批
  const repoId = repos.currentId;
  if (repoId !== null && remotes.value.length) {
    try {
      const remote = remotes.value.some((r) => r.name === fetchRemote.value)
        ? fetchRemote.value
        : (remotes.value[0]?.name ?? 'origin');
      const res = await api.runTool(repoId, 'git_fetch', { remote });
      if (!res.success) ElMessage.warning(`执行前抓取 ${remote} 失败，将按本地记录继续`);
    } catch {
      ElMessage.warning('执行前抓取失败，将按本地记录继续');
    }
  }

  const snapshot = [...queue.value];
  for (const op of snapshot) {
    if (!queue.value.some((q) => q.id === op.id)) continue;
    runningId.value = op.id;
    await nextTick();
    const result = await executeOne(op);
    runningId.value = '';
    if (result === 'conflict') {
      blockedId.value = op.id;
      const idx = queue.value.findIndex((q) => q.id === op.id);
      skippedIds.value = queue.value.slice(idx + 1).map((q) => q.id);
      ElMessage.warning('这一步有冲突，已回滚（目标分支未改动）。请在合并页预演并选边后重试');
      return;
    }
    if (result === 'failed') {
      // 失败与冲突不同：不标冲突、不清后续，只停留在这条让人处理
      blockedId.value = '';
      ElMessage.error('执行失败，已停下；请查看上方错误后重试');
      return;
    }
    finishQueued(op);
  }
  blockedId.value = '';
  skippedIds.value = [];
  await refreshAfterRun();
  ElMessage.success('操作流已全部执行');
}

/** 总确认：把队列里所有步骤摊成一段脚本，确认后才开跑 */
async function confirmQueueOnce(): Promise<boolean> {
  const total = queue.value.reduce((n, op) => n + stepsOfOp(op).length, 0);
  try {
    await ElMessageBox.confirm(scriptBody(), `确认执行 ${queue.value.length} 条操作（${total} 步）`, {
      confirmButtonText: '确认执行',
      cancelButtonText: '取消',
      closeOnClickModal: false,
      customClass: 'gc-script-box'
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 执行一条：逐步调 runTool。
 * 任一步冲突 → 整条标冲突并停；任一步失败 → 报错并停。
 */
async function executeOne(op: CanvasEdge): Promise<'ok' | 'conflict' | 'failed'> {
  const id = repos.currentId;
  if (id === null) {
    ElMessage.warning('没有打开仓库');
    return 'failed';
  }
  const steps = stepsOfOp(op);
  for (const st of steps) {
    try {
      const dry = await api.runTool(id, st.tool, { ...st.params, dryRun: true });
      if (!dry.success) {
        ElMessage.error(`${st.command}：${dry.error?.message ?? '预览失败'}`);
        return 'failed';
      }
      const res = await api.runTool(id, st.tool, st.params);
      if (!res.success) {
        if (isConflictError(res.error)) return 'conflict';
        ElMessage.error(`${st.command}：${res.error?.message ?? '执行失败'}`);
        return 'failed';
      }
    } catch (err) {
      ElMessage.error(`${st.command}：${err instanceof Error ? err.message : String(err)}`);
      return 'failed';
    }
  }
  return 'ok';
}

/** 老数据（没有 steps 的）兜底：按 kind 现算一遍 */
function fallbackSteps(op: CanvasEdge): QueuedStep[] {
  return stepsForQueued({
    from: op.from,
    to: op.to,
    kind: op.kind,
    label: op.label,
    commit: op.commit
  });
}

/** 队列项真正要跑的步骤：新数据直接读 steps，老数据按 kind 现算。执行与确认框共用这一份 */
function stepsOfOp(op: CanvasEdge): QueuedStep[] {
  return op.steps?.length ? op.steps : fallbackSteps(op);
}

/** 一个节点的注释：左栏操作用自己的标签，连线按 kind 写 */
function commentOfOp(op: CanvasEdge): string {
  if (op.kind === 'cherry_pick') return `# 把 ${op.commit ?? ''} 拣选到 ${op.to}`;
  if (op.kind === 'push') return `# 把 ${op.from} 推到 ${op.to}`;
  if (op.kind === 'pull') return `# 从 ${op.from} 拉取到 ${op.to}`;
  if (op.kind === 'rebase') return `# 把 ${op.from} 变基到 ${op.to}（重写 ${op.from} 的历史）`;
  return `# 把 ${op.from} 合并进 ${op.to}`;
}

/** 一个节点的命令：逐字取每步的 st.command，用 && 串起来（前一步失败即停，与执行一致） */
function commandOfOp(op: CanvasEdge): string {
  return stepsOfOp(op)
    .map((st) => st.command)
    .join(' && ');
}

/** 一行命令着色：每个 git + 子命令各一色，&& 连接符单独一色 */
function commandSpans(text: string): (VNode | string)[] {
  const out: (VNode | string)[] = [];
  const re = /(&&)|(\bgit\b)(\s+)([a-z-]+)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    if (m[1]) {
      out.push(h('span', { class: 'gc-sh-op' }, m[1]));
    } else {
      out.push(h('span', { class: 'gc-sh-git' }, m[2]));
      out.push(m[3] ?? '');
      out.push(h('span', { class: 'gc-sh-sub' }, m[4]));
    }
    last = at + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** 弹窗正文：一个节点一段（注释 + 一行命令），可整段选中复制 */
function scriptBody(): VNode {
  const rows: (VNode | string)[] = [];
  for (const [i, op] of queue.value.entries()) {
    if (i > 0) rows.push(h('div', { class: 'gc-sh-gap' }));
    rows.push(h('div', { class: 'gc-sh-line gc-sh-comment' }, commentOfOp(op)));
    rows.push(h('div', { class: 'gc-sh-line' }, commandSpans(commandOfOp(op))));
  }
  return h('pre', { class: 'gc-script' }, rows);
}

/** 真冲突：Git 的合并/拣选/拉取冲突类错误码 */
function isConflictError(err: { code?: string; message?: string } | undefined): boolean {
  if (!err) return false;
  const code = err.code ?? '';
  if (/CONFLICT/i.test(code)) return true;
  return /conflict|CONFLICT/i.test(err.message ?? '');
}

/* ---------------- 分支级一元操作：立即执行，不进画布 ---------------- */

/**
 * 分支级一元操作（检出 / 合并到当前 / 推送 / 拉取 / 抓取 / 删除 / 打标签 /
 * 新建分支 / 强制推送 / 硬重置 / 清理）作用域是「一条分支」或「整个仓库」，
 * 跟画布那种「跨分支关系」无关，所以**立即执行**：
 * dry-run 预览 → 确认 → runTool，一次一个确认框，不进操作流、不画线。
 *
 * 画布只负责二元关系（merge / rebase / push / pull / cherry-pick 的连线），
 * 那条路才排队。
 */
async function runDirect(label: string, tool: string, params: Record<string, unknown> = {}): Promise<void> {
  if (blockedByOperation()) return;
  const id = repos.currentId;
  if (id === null) {
    ElMessage.warning('没有打开仓库');
    return;
  }
  try {
    const dry = await api.runTool(id, tool, { ...params, dryRun: true });
    if (!dry.success) {
      ElMessage.error(`${label}：${dry.error?.message ?? '预览失败'}`);
      return;
    }
    const preview = (dry.preview ?? null) as { command?: string; risk?: string; note?: string } | null;
    // preview.command 已经是完整命令（含 git 前缀），不要再拼 args
    const cmd = preview?.command || tool.replace(/^git_/, 'git ').replace(/_/g, ' ');
    const risky = preview?.risk === 'high' || preview?.risk === 'dangerous';
    try {
      await ElMessageBox.confirm(
        h('div', { class: 'gc-script-box' }, [
          h('p', { style: 'margin:0 0 6px' }, label),
          h('pre', { class: 'mono', style: 'margin:0 0 6px;white-space:pre-wrap' }, cmd),
          preview?.note ? h('p', { style: 'margin:0;font-size:12px;opacity:.75' }, preview.note) : null,
          risky
            ? h(
                'p',
                { style: 'margin:6px 0 0;font-size:12px;color:var(--gc-red)' },
                '高风险操作，执行前会自动建 backup/pre-op-* 备份分支'
              )
            : null
        ]),
        '确认执行',
        { confirmButtonText: '执行', cancelButtonText: '取消', closeOnClickModal: false }
      );
    } catch {
      return;
    }
    const res = await api.runTool(id, tool, params);
    if (!res.success) {
      ElMessage.error(`${label}：${res.error?.message ?? '执行失败'}`);
      return;
    }
    ElMessage.success(res.backupCreated ? `${label} 完成（已备份）` : `${label} 完成`);
    await refreshAfterDirect();
  } catch (err) {
    ElMessage.error(`${label}：${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 一元操作执行完重读仓库。
 * 与 refreshAfterRun 的区别：那条是画布批量跑完后的收尾（会清 ops），
 * 这里只重读数据，不动画布上已放行的连线。
 */
async function refreshAfterDirect(): Promise<void> {
  const id = repos.currentId;
  if (id === null) return;
  try {
    const snap = await readSnapshot(id);
    meta.value = snap.meta;
    base.value = snap.base;
    files.value = snap.files;
    remotes.value = snap.remotes;
    operation.value = snap.operation;
    historyLoaded.value = new Set();
    dropExpandBackup();
    const names = new Set(snap.meta.map((m) => m.name));
    nodes.value = nodes.value.filter((n) => names.has(n.key));
    // 队列里只剩画布连线；分支被删了就把它相关的线一起清掉
    queue.value = queue.value.filter((q) => names.has(q.from) && names.has(q.to));
    await Promise.all([loadTags(id), loadRecords(), loadCommitLog()]);
  } catch {
    /* 刷新失败不影响已执行的结果 */
  }
}

/** 检出 */
function checkoutBranch(name: string): void {
  void runDirect(`检出 ${name}`, 'git_checkout', { branch: name });
}

/** 合并到当前分支：git_merge 恒作用于 HEAD */
function mergeIntoHead(fromName: string): void {
  void runDirect(`把 ${fromName} 合并进当前分支`, 'git_merge', { branch: fromName });
}

/** 推送：git_push 不改 HEAD */
function pushBranch(localName: string, remoteName: string): void {
  const remote = remoteName.split('/')[0] ?? 'origin';
  void runDirect(`把 ${localName} 推到 ${remoteName}`, 'git_push', { remote, branch: localName });
}

/** 拉取：直接把目标分支作为 into 传下去，核心层在 worktree 里执行，不需要先检出 */
function pullInto(localName: string, remoteName: string): void {
  const remote = remoteName.split('/')[0] ?? 'origin';
  const remoteBranch = remoteName.split('/').slice(1).join('/');
  void runDirect(`把 ${remoteName} 拉取到 ${localName}`, 'git_pull', {
    remote,
    branch: remoteBranch,
    into: localName
  });
}

/** 抓取：全仓级 */
function doFetch(remote: string): void {
  void runDirect(`抓取 ${remote}`, 'git_fetch', { remote });
}

/* ---------------- 右栏「工作区」：真实执行 ---------------- */

/**
 * 工作区执行完只刷新工作区数据，不动画布：
 * 提交会改 HEAD 的提交与 ahead，base 必须跟着变；
 * 卡片与队列属于画布那套状态，不能被工作区操作清掉。
 */
async function refreshWorkspace(): Promise<void> {
  const id = repos.currentId;
  if (id === null) return;
  try {
    const snap = await readSnapshot(id);
    meta.value = snap.meta;
    base.value = snap.base;
    files.value = snap.files;
    remotes.value = snap.remotes;
    operation.value = snap.operation;
    // base 换成真实仓库的最新状态：展开缓存与备份都失效
    historyLoaded.value = new Set();
    dropExpandBackup();
  } catch {
    /* 刷新失败不影响已执行的结果 */
  }
}
/** 确认后真执行，成功后重读工作区 */
async function onWorkspaceConfirmed(backupBranch?: boolean): Promise<void> {
  const tool = wsPending.value?.tool;
  const res = await wsExecuteConfirmed(backupBranch);
  if (!res?.success) return;
  // 暂存 / 取消暂存后，勾选里已经没有意义，清掉避免下一次整批拖带旧路径
  if (tool === 'git_add' || tool === 'git_unstage') pickedFiles.value = [];
  if (tool === 'git_commit') commitMessage.value = '';
  await refreshWorkspace();
  // 记录类操作会改动 stash / worktree / 备份，重读一份
  if (tool?.startsWith('git_stash') || tool?.startsWith('git_worktree')) await loadRecords();
  // 这些会改 HEAD 或历史，历史 Tab 也要重读
  if (tool === 'git_commit' || tool === 'git_checkout' || tool === 'git_clean' || tool === 'git_reset_hard') {
    await loadCommitLog();
  }
}

/** 文件换区：整批走 git_add / git_unstage */
function moveFiles(paths: string[], toStaged: boolean): void {
  if (!paths.length) return;
  void wsPreviewAndConfirm(toStaged ? 'git_add' : 'git_unstage', { paths });
}

/** 一键全部暂存 / 全部取消暂存，对齐状态页的 stageAll / unstageAll */
function stageAll(): void {
  if (!changedFiles.value.length) {
    ElMessage.info('没有可暂存的文件');
    return;
  }
  void wsPreviewAndConfirm('git_add', {});
}

function unstageAll(): void {
  if (!stagedFiles.value.length) {
    ElMessage.info('暂存区是空的');
    return;
  }
  void wsPreviewAndConfirm('git_unstage', { paths: stagedFiles.value.map((f) => f.path) });
}

/**
 * 提交：勾选了已暂存的文件就只提交这些，没勾就提交整个暂存区。
 * `git_commit` 的 `paths` 只对已暂存的内容生效，所以先按 staged 过滤，避免把未暂存路径传进去。
 */
function doCommit(): void {
  const msg = commitMessage.value.trim();
  if (!msg) {
    ElMessage.warning('先写提交信息');
    return;
  }
  if (!stagedFiles.value.length) {
    ElMessage.warning('暂存区是空的；先把文件拖到「暂存」');
    return;
  }
  const pickedStaged = pickedFiles.value.filter((p) => stagedFiles.value.some((f) => f.path === p));
  const params: Record<string, unknown> = { message: msg };
  if (pickedStaged.length) params.paths = pickedStaged;
  void wsPreviewAndConfirm('git_commit', params);
}

/**
 * Stash：勾选了文件就只 stash 这些（对齐状态页的选择性 stash），
 * 没勾就整仓 stash 并带上未跟踪文件。
 */
function doStash(): void {
  if (!files.value.length) {
    ElMessage.warning('工作区没有更改');
    return;
  }
  const picked = pickedFiles.value.filter((p) => changedFiles.value.some((f) => f.path === p));
  const params: Record<string, unknown> = {};
  if (picked.length) {
    params.paths = picked;
    if (files.value.some((f) => f.untracked && picked.includes(f.path))) params.includeUntracked = true;
  } else {
    params.includeUntracked = true;
  }
  void wsPreviewAndConfirm('git_stash', params);
}

/* ---------------- 分支级操作：立即执行（左栏右键 / 顶部「更多」） ---------------- */

/** 新建分支：起点可选，缺省 HEAD */
function createBranch(name: string, startPoint?: string): void {
  const params: Record<string, unknown> = { name };
  if (startPoint) params.startPoint = startPoint;
  void runDirect(`新建分支 ${name}${startPoint ? `（从 ${startPoint}）` : ''}`, 'git_branch_create', params);
}

/** 删除 / 强制删除分支 */
function deleteBranch(name: string, force: boolean): void {
  void runDirect(
    `${force ? '强制删除' : '删除'}分支 ${name}`,
    force ? 'git_branch_delete_force' : 'git_branch_delete',
    { name }
  );
}

/** 打标签：commit 指向被右键的那条分支，不是恒打 HEAD；可带附注消息 */
function createTag(name: string, branch: string, message?: string): void {
  const params: Record<string, unknown> = { name, commit: branch };
  if (message) params.message = message;
  void runDirect(`在 ${branch} 上打标签 ${name}`, 'git_tag_create', params);
}

/** 强制推送：高风险，dry-run 预览里能看到 --force-with-lease */
function pushBranchForce(localName: string, remoteName: string): void {
  const remote = remoteName.split('/')[0] ?? 'origin';
  void runDirect(`强制推送 ${localName} 到 ${remoteName}`, 'git_push_force', { remote, branch: localName });
}

/** 硬重置到某条分支 / 某个提交：高风险 */
function resetHardTo(target: string): void {
  void runDirect(`硬重置到 ${target}`, 'git_reset_hard', { target });
}

/** 清理未跟踪文件：全仓级，无参数 */
function cleanUntracked(): void {
  void runDirect('清理未跟踪文件', 'git_clean', {});
}

/** 顶栏「硬重置」：弹输入框，默认填当前分支，也可填任意提交 */
function openResetDialog(): void {
  const head = headBranch.value;
  askDialog.value = { open: true, kind: 'reset', branch: head?.name ?? '', value: head?.name ?? 'HEAD', extra: '' };
}

/** 一元操作统一入口：工作区卡在 merge / rebase / cherry-pick 时不让执行 */
function blockedByOperation(): boolean {
  if (operation.value === 'none') return false;
  ElMessage.warning(`工作区正在 ${operation.value}，先继续或中止，再执行新操作`);
  return true;
}

const askTitle = computed(() => {
  const d = askDialog.value;
  if (d.kind === 'tag') return `在 ${d.branch} 上打标签`;
  if (d.kind === 'worktree') return '添加 worktree';
  if (d.kind === 'reset') return '硬重置';
  return `从 ${d.branch} 新建分支`;
});

const askPlaceholder = computed(() => {
  const d = askDialog.value;
  if (d.kind === 'tag') return '标签名，如 v1.0.0';
  if (d.kind === 'worktree') return 'worktree 绝对路径，如 D:\\wt\\hotfix';
  if (d.kind === 'reset') return '重置到哪个提交或分支，如 HEAD~2 / origin/main';
  return '新分支名，如 feature/x';
});

function confirmAsk(): void {
  const d = askDialog.value;
  const v = d.value.trim();
  if (!v) {
    const hint =
      d.kind === 'tag'
        ? '请输入标签名'
        : d.kind === 'worktree'
          ? '请填写 worktree 的绝对路径'
          : d.kind === 'reset'
            ? '请输入要重置到的提交或分支'
            : '请输入分支名';
    ElMessage.warning(hint);
    return;
  }
  askDialog.value = { ...d, open: false };
  if (d.kind === 'tag') createTag(v, d.branch, d.extra.trim() || undefined);
  else if (d.kind === 'worktree') addWorktree(v, d.extra.trim());
  else if (d.kind === 'reset') resetHardTo(v);
  else createBranch(v, d.branch);
}

/** 添加 worktree：path 必填，起点可选（缺省 HEAD） */
function addWorktree(path: string, startPoint: string): void {
  const params: Record<string, unknown> = { path };
  if (startPoint) params.startPoint = startPoint;
  void wsPreviewAndConfirm('git_worktree_add', params);
}

/**
 * 卡片上属于这条分支的标签。
 * tag 的 commit 是完整 sha，卡片里是 7 位短 sha，用前缀匹配。
 */
function tagsOf(key: string): string[] {
  const commits = branchOf(key)?.commits ?? [];
  if (!commits.length) return [];
  return tags.value.filter((t) => commits.some((c) => t.commit.startsWith(c.sha))).map((t) => t.name);
}

/* ---------------- 冲突收尾横幅 ---------------- */

const operationLabel = computed(() => {
  if (operation.value === 'merge') return '工作区 merge 进行中';
  if (operation.value === 'rebase') return '工作区 rebase 进行中';
  if (operation.value === 'cherry-pick') return '工作区 cherry-pick 进行中';
  return '';
});

function abortTool(): string {
  if (operation.value === 'rebase') return 'git_rebase_abort';
  if (operation.value === 'cherry-pick') return 'git_cherry_pick_abort';
  return 'git_merge_abort';
}

function continueTool(): string {
  if (operation.value === 'rebase') return 'git_rebase_continue';
  if (operation.value === 'cherry-pick') return 'git_cherry_pick_continue';
  return 'git_merge_continue';
}

function doAbort(): void {
  void runDirect('中止当前操作', abortTool(), {});
}

function doContinue(): void {
  // 工作区冲突的收尾由人自己在编辑器里做完，这里不带 files
  void runDirect('完成冲突收尾并继续', continueTool(), {});
}

/** 左栏分支的右键菜单 */
const catMenuFor = ref('');
const catMenuPos = ref({ x: 0, y: 0 });

function openCatMenu(ev: MouseEvent, name: string): void {
  ev.preventDefault();
  ev.stopPropagation();
  const b = branchOf(name);
  if (!b) return;
  const items = b.remote ? 5 : b.tracking ? 13 : 12;  const w = 210;
  const h = items * 30 + 8;
  let x = ev.clientX;
  let y = ev.clientY;
  if (x + w > window.innerWidth) x = Math.max(4, window.innerWidth - w - 4);
  if (y + h > window.innerHeight) y = Math.max(4, window.innerHeight - h - 4);
  catMenuFor.value = name;
  catMenuPos.value = { x, y };
}

function closeCatMenu(): void {
  catMenuFor.value = '';
}

/** 左栏点一下：把它设为画布焦点；已在画布上则高亮那张卡 */
function onCatClick(name: string): void {
  selected.value = name;
  if (nodeKeys.value.has(name)) ensureNode(name);
}

function onCatMenu(cmd: string): void {
  const name = catMenuFor.value;
  closeCatMenu();
  const b = branchOf(name);
  if (!b) return;

  if (cmd === 'checkout') {
    checkoutBranch(b.name);
    return;
  }
  if (cmd === 'checkout-as') {
    // 远程分支检成本地同名分支：git_checkout 带 newBranch 就会建并跟踪
    const local = b.name.split('/').slice(1).join('/') || b.name;
    void runDirect(`把 ${b.name} 检出为本地分支 ${local}`, 'git_checkout', { branch: b.name, newBranch: local });
    return;
  }
  if (cmd === 'merge') {
    const head = headBranch.value;
    if (!head) {
      ElMessage.warning('仓库没有检出的本地分支');
      return;
    }
    ensureNode(b.name);
    ensureNode(head.name);
    mergeIntoHead(b.name);
    return;
  }
  if (cmd === 'push') {
    const tracking = b.tracking ?? `origin/${b.name}`;
    if (!branchOf(tracking)) {
      ElMessage.warning(`${b.name} 没有远程跟踪分支`);
      return;
    }
    ensureNode(b.name);
    ensureNode(tracking);
    pushBranch(b.name, tracking);
    return;
  }
  if (cmd === 'pull') {
    const tracking = b.tracking ?? `origin/${b.name}`;
    if (!branchOf(tracking)) {
      ElMessage.warning(`${b.name} 没有远程跟踪分支`);
      return;
    }
    ensureNode(b.name);
    ensureNode(tracking);
    void pullInto(b.name, tracking);
    return;
  }
  if (cmd === 'fetch') {
    const remote = b.remote ? b.name.split('/')[0] : (b.tracking?.split('/')[0] ?? 'origin');
    if (remote) doFetch(remote);
    return;
  }
  if (cmd === 'tag') {
    askDialog.value = { open: true, kind: 'tag', branch: b.name, value: '', extra: '' };
    return;
  }
  if (cmd === 'branch-new') {
    askDialog.value = { open: true, kind: 'branch', branch: b.name, value: '', extra: '' };
    return;
  }
  if (cmd === 'push-force') {
    const tracking = b.tracking ?? `origin/${b.name}`;
    if (!branchOf(tracking)) {
      ElMessage.warning(`${b.name} 没有远程跟踪分支`);
      return;
    }
    ensureNode(b.name);
    ensureNode(tracking);
    pushBranchForce(b.name, tracking);
    return;
  }
  if (cmd === 'rebase-onto') {
    const head = headBranch.value;
    if (!head) {
      ElMessage.warning('仓库没有检出的本地分支');
      return;
    }
    if (head.name === b.name) {
      ElMessage.warning('不能把当前分支变基到自己');
      return;
    }
    ensureNode(b.name);
    ensureNode(head.name);
    enqueueRebase(head.name, b.name);
    return;
  }
  if (cmd === 'reset-hard') {
    // 弹输入框而不是直接拿分支名：状态页能填 HEAD~2 / sha，画布也要能
    askDialog.value = { open: true, kind: 'reset', branch: b.name, value: b.name, extra: '' };
    return;
  }
  if (cmd === 'delete') {
    deleteBranch(b.name, false);
    return;
  }
  if (cmd === 'delete-force') {
    deleteBranch(b.name, true);
  }
}

/** 点别处收掉左栏菜单 */
function onWindowClickForCatMenu(ev: MouseEvent): void {
  if (!catMenuFor.value) return;
  const el = ev.target;
  if (el instanceof Element && el.closest('.card-menu')) return;
  closeCatMenu();
}

/* ---------------- 工具条（只剩全仓的 Fetch） ---------------- */

/**
 * 工具条 Fetch：一元操作，不依赖画布。
 * 抓哪个远程读真实 remote 列表：只有一个就直接用，多个用下拉里选中的那个。
 */
function quickFetch(): void {
  if (!remotes.value.length) {
    ElMessage.warning('这个仓库没有配置远程');
    return;
  }
  const remote =
    remotes.value.length === 1
      ? remotes.value[0]!.name
      : remotes.value.some((r) => r.name === fetchRemote.value)
        ? fetchRemote.value
        : remotes.value[0]!.name;
  fetchRemote.value = remote;
  doFetch(remote);
}

/* ---------------- HTML5 拖拽（候选入场、文件换区） ---------------- */

function onDragStart(ev: DragEvent, payload: Payload): void {
  if (!ev.dataTransfer) return;
  ev.dataTransfer.effectAllowed = 'move';
  ev.dataTransfer.setData('text/plain', JSON.stringify(payload));
  dragging.value = payload;
}

function onDragEnd(): void {
  dragging.value = null;
  over.value = '';
  if (marquee.value) endMarquee();
}

function onDragOver(ev: DragEvent, zone: string, ok: boolean): void {
  if (!dragging.value || !ok) return;
  ev.preventDefault();
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
  over.value = zone;
}

function onDragLeave(ev: DragEvent, zone: string): void {
  const el = ev.currentTarget as HTMLElement | null;
  const next = ev.relatedTarget as Node | null;
  if (el && next && el.contains(next)) return;
  if (over.value === zone) over.value = '';
}

function stageAccepts(p: Payload | null): boolean {
  return p?.kind === 'catalog';
}

function onDropStage(ev: DragEvent): void {
  ev.preventDefault();
  over.value = '';
  const p = dragging.value;
  dragging.value = null;
  if (!p || p.kind !== 'catalog') return;
  const r = stageEl.value?.getBoundingClientRect();
  if (!r) return;
  addNodeAt(p.name, ev.clientX - r.left - NODE_W / 2, ev.clientY - r.top - 18);
}

function onDropZone(ev: DragEvent, toStaged: boolean): void {
  ev.preventDefault();
  over.value = '';
  const p = dragging.value;
  dragging.value = null;
  if (!p || p.kind !== 'file' || p.staged === toStaged) return;
  moveFiles(p.paths, toStaged);
}

/* ---------------- 连线几何 ---------------- */

interface EdgeView {
  id: string;
  d: string;
  label: string;
  kind: EdgeKind;
  mx: number;
  my: number;
  /** 标签中心点：× 要避开这里 */
  labelAt: { x: number; y: number };
}

/**
 * 起点：与终点用同一套槽位规则——从卡片纵向中心对称排开。
 *
 * 不再「贴提交行」：那会让同一张卡发出的线一部分贴在行上、一部分居中均分，
 * 两侧间距对不上。哪条提交靠线上的标签识别。
 */
function sourceY(a: CanvasNode, from: string, slot: { k: number; total: number }): number {
  return slotY(a.y, nodeHeight(from), slot.k, slot.total);
}

/**
 * 一组线在卡片高度内的第 k 个落点。
 *
 * 以卡片中线为中心上下展开；间距夹在 [12, 26]：
 * 空间够就撑开（26px，标签不互相压），不够才收窄（12px，保证可分辨）。
 */
function slotY(nodeY: number, h: number, k: number, total: number): number {
  const center = nodeY + h / 2;
  if (total <= 1) return center;
  const usable = Math.max(0, h - 40);
  const step = Math.min(26, Math.max(12, usable / (total - 1)));
  return center + (k - (total - 1) / 2) * step;
}

/** 端点夹在卡片边界内 */
function clampY(y: number, nodeY: number, h: number): number {
  return Math.min(Math.max(y, nodeY + 6), nodeY + h - 6);
}

/**
 * 组内排序键：有提交的按提交在源分支列表里的位置，其余按加入顺序。
 * 两端必须用同一个顺序，否则必然交叉。
 */
function orderKey(e: CanvasEdge): number {
  if (e.commit) {
    const i = commitsOf(e.from).findIndex((c) => c.sha === e.commit);
    if (i >= 0) return i;
  }
  return 10000 + (Number(String(e.id).replace(/\D/g, '')) || 0);
}

/** 终点分槽：进入同一张卡的所有线一起均分（与起点按源卡对称） */
function targetGroupOf(e: CanvasEdge): string {
  return `dst:${e.to}`;
}

/**
 * 起点分槽用的分组：同一个源卡发出的线放在一起均分。
 *
 * 必须和终点用同一个组大小（同一张卡发出的线数相同），
 * 两侧的槽位序号才能一一对应、位置镜像。
 */
function sourceGroupOf(e: CanvasEdge): string {
  return `src:${e.from}`;
}

/** 给一组线按 orderKey 排序后分配槽位 */
function buildSlots(list: CanvasEdge[], keyOf: (e: CanvasEdge) => string): Map<string, { k: number; total: number }> {
  const groups = new Map<string, CanvasEdge[]>();
  for (const e of list) {
    const g = keyOf(e);
    const arr = groups.get(g) ?? [];
    arr.push(e);
    groups.set(g, arr);
  }
  const out = new Map<string, { k: number; total: number }>();
  for (const arr of groups.values()) {
    arr.sort((x, y) => orderKey(x) - orderKey(y));
    arr.forEach((e, k) => out.set(e.id, { k, total: arr.length }));
  }
  return out;
}

const edgeViews = computed<EdgeView[]>(() => {
  const out: EdgeView[] = [];
  const list = edges.value;
  // 起点与终点各用一套分组：起点看源卡，终点看目标对
  const slotForSource = buildSlots(list, sourceGroupOf);
  const slotForTarget = buildSlots(list, targetGroupOf);

  list.forEach((e) => {
    const a = nodeOf(e.from);
    const b = nodeOf(e.to);
    if (!a || !b) return;
    const sSlot = slotForSource.get(e.id) ?? { k: 0, total: 1 };
    const tSlot = slotForTarget.get(e.id) ?? { k: 0, total: 1 };

    const ha = nodeHeight(e.from);
    const hb = nodeHeight(e.to);
    // 起点：按源卡均分；终点：按目标对均分。两侧同序 → 位置镜像
    const ay = clampY(sourceY(a, e.from, sSlot), a.y, ha);
    const by = clampY(slotY(b.y, hb, tSlot.k, tSlot.total), b.y, hb);
    const aCenter = a.x + NODE_W / 2;
    const bCenter = b.x + NODE_W / 2;
    const rightward = bCenter >= aCenter;
    const ax = rightward ? a.x + NODE_W : a.x;
    const bx = rightward ? b.x : b.x + NODE_W;
    const dx = bx - ax;
    const dir = rightward ? 1 : -1;
    const c = Math.max(36, Math.min(110, Math.abs(dx) / 2)) * dir;
    // 曲线的两个控制点
    const p1x = ax + c;
    const p1y = ay;
    const p2x = bx - c - dir * 4;
    const p2y = by;
    const ex = bx - dir * 4;
    const ey = by;
    // 标签要落在曲线上：三次贝塞尔 t=0.5 的真实点，不能拿两端点中点凑
    const mx = (ax + 3 * p1x + 3 * p2x + ex) / 8;
    const my = (ay + 3 * p1y + 3 * p2y + ey) / 8;
    out.push({
      id: e.id,
      d: `M ${ax} ${ay} C ${p1x} ${p1y}, ${p2x} ${p2y}, ${ex} ${ey}`,
      label: e.commit ? `${e.label} ${e.commit.slice(0, 7)}` : e.label,
      kind: e.kind,
      mx,
      my,
      labelAt: { x: mx, y: my }
    });
  });
  return out;
});

/** 正在拉的这条线（虚线） */
const linkView = computed(() => {
  const l = link.value;
  if (!l || !l.armed) return null;
  if (l.pin) {
    // 待接状态：鼠标不动了，画一小段虚线表示「线在手上」
    const tip = l.sx + 28;
    return { d: `M ${l.sx} ${l.sy} L ${tip} ${l.sy}` };
  }
  const dx = l.x - l.sx;
  const c = Math.max(30, Math.min(110, Math.abs(dx) / 2)) * (dx >= 0 ? 1 : -1);
  return { d: `M ${l.sx} ${l.sy} C ${l.sx + c} ${l.sy}, ${l.x - c} ${l.y}, ${l.x} ${l.y}` };
});

/* ---------------- 尺寸 ---------------- */

function syncStageSize(): void {
  const el = stageEl.value;
  if (!el) return;
  stageW.value = el.clientWidth;
  stageH.value = el.clientHeight;
  // 卡片高度可能随内容/换行变化，先重测一遍再夹取位置
  for (const key of measuredEls.keys()) measureNode(key);
  for (const n of nodes.value) {
    n.x = clamp(n.x, 0, stageW.value - NODE_W);
    n.y = clamp(n.y, 0, stageH.value - nodeHeight(n.key));
  }
}

function onWindowResize(): void {
  syncStageSize();
}

/** 点画布空白 / 别处时收掉卡片菜单 */
onMounted(() => {
  void loadFromRepo();
  ro = new ResizeObserver(() => syncStageSize());
  window.addEventListener('resize', onWindowResize);
  window.addEventListener('click', onWindowClickForCatMenu, true);
  window.addEventListener('keydown', onCanvasKeydown);
  const el = stageEl.value;
  if (el) ro.observe(el);
});

onBeforeUnmount(() => {
  ro?.disconnect();
  ro = null;
  window.removeEventListener('resize', onWindowResize);
  window.removeEventListener('click', onWindowClickForCatMenu, true);
  window.removeEventListener('keydown', onCanvasKeydown);
  window.removeEventListener('pointermove', onNodeDragMove);
  window.removeEventListener('pointermove', onLinkMove);
  // 框选监听在切页时也要收掉，否则松手后会残留
  if (marquee.value) endMarquee();
});
</script>

<template>
  <div class="board">
    <header class="bar">
      <div class="who">
        <GcIcon name="repo" :size="14" />
        <span class="mono">{{ repos.current?.path || '未打开仓库' }}</span>
        <span v-if="loading" class="chip dim">读取中…</span>
      </div>
      <div class="bar-right">
        <el-button size="small" @click="loadFromRepo">
          <GcIcon name="refresh" :size="12" /><span class="btn-txt">重新读取</span>
        </el-button>
      </div>
    </header>

    <div class="quick">
      <div class="cur" title="仓库真实检出的分支（HEAD）。分支级操作在左栏右键里">
        <GcIcon name="commit" :size="13" />
        <span class="cur-label">当前分支</span>
        <span class="cur-name mono">{{ headBranch?.name || '未打开仓库' }}</span>
        <span v-if="headBranch" class="cur-ahead">↑{{ headBranch.ahead }}</span>
        <span v-if="headBranch && headBranch.behind" class="cur-behind">↓{{ headBranch.behind }}</span>
        <span v-if="headBranch && !headBranch.tracking" class="cur-untracked">无上游</span>
      </div>
      <span class="sep" />
      <div class="mode-switch">
        <button
          class="mode-btn"
          :class="{ on: mode === 'workspace' }"
          title="当前分支的工作区：更改 / 暂存 / 提交"
          @click="switchMode('workspace')"
        >
          <GcIcon name="layers" :size="12" />
          工作区
        </button>
        <button
          class="mode-btn"
          :class="{ on: mode === 'canvas' }"
          title="跨分支的连线与待执行队列"
          @click="switchMode('canvas')"
        >
          <GcIcon name="git-merge" :size="12" />
          画布
          <span v-if="queue.length" class="mode-count">{{ queue.length }}</span>
        </button>
      </div>
      <span class="sep" />
      <el-select
        v-if="remotes.length > 1"
        v-model="fetchRemote"
        size="small"
        class="remote-select"
        title="选择要抓取的远程"
      >
        <el-option v-for="r in remotes" :key="r.name" :label="r.name" :value="r.name" />
      </el-select>
      <el-button size="small" @click="quickFetch">
        <GcIcon name="remote" :size="12" /><span class="btn-txt">Fetch</span>
      </el-button>
      <span v-if="remotes.length === 1" class="remote-tag mono">{{ remotes[0]!.name }}</span>
      <span class="sep" />
      <!-- 全仓 / 当前分支级操作：直接露在工具条上，和 Fetch 并排 -->
      <el-button size="small" :disabled="!changedFiles.length" title="把「更改」里的文件全部暂存" @click="stageAll">
        <span class="btn-txt">暂存全部</span>
      </el-button>
      <el-button
        size="small"
        :disabled="!stagedFiles.length"
        title="把「暂存」里的文件全部取消暂存"
        @click="unstageAll"
      >
        <span class="btn-txt">取消暂存</span>
      </el-button>
      <el-button size="small" title="硬重置到任意提交，执行前自动备份" @click="openResetDialog()">
        <span class="btn-txt">硬重置</span>
      </el-button>
      <el-button size="small" title="清理未跟踪文件（git clean -fd）" @click="cleanUntracked">
        <span class="btn-txt">清理未跟踪</span>
      </el-button>
    </div>

    <!-- 冲突收尾横幅：工作区卡在 merge / rebase / cherry-pick 时才出现 -->
    <div v-if="operation !== 'none'" class="op-banner">
      <GcIcon name="shield" :size="12" />
      <b>{{ operationLabel }}</b>
      <span>选边由人自己在编辑器或合并页做；这里只负责继续或中止。</span>
      <span class="spacer" />
      <el-button size="small" @click="doAbort">中止</el-button>
      <el-button size="small" type="primary" @click="doContinue">完成收尾并继续</el-button>
    </div>

    <div class="main">
      <aside class="catalog gc-card" data-guide="catalog">
        <div class="col-head">
          <b>分支</b>
          <span class="muted">{{ catalogCount }}</span>
        </div>
        <el-input v-model="query" size="small" clearable placeholder="过滤分支" class="cat-search" />
        <div class="cat-list">
          <div v-for="g in catalogGroups" :key="g.key" class="cat-group">
            <div class="cat-title">{{ g.title }}</div>
            <div
              v-for="b in g.items"
              :key="b.name"
              class="cat-row"
              :class="{
                dim: nodeKeys.has(b.name),
                focused: selected === b.name,
                head: metaOf(b.name)?.isCurrent
              }"
              :draggable="!nodeKeys.has(b.name)"
              @dragstart="onDragStart($event, { kind: 'catalog', name: b.name, remote: b.remote })"
              @dragend="onDragEnd"
              @click.stop="onCatClick(b.name)"
              @contextmenu="openCatMenu($event, b.name)"
            >
              <GcIcon :name="b.remote ? 'remote' : 'branch'" :size="12" class="lane-ico" />
              <span class="lane-name mono">{{ b.name }}</span>
              <span v-if="metaOf(b.name)?.isCurrent" class="head-chip">当前</span>
              <span v-if="b.ahead" class="ahead">↑{{ b.ahead }}</span>
              <span v-if="b.behind" class="behind">↓{{ b.behind }}</span>
            </div>
          </div>
          <div v-if="!catalogGroups.length" class="log-empty">没有匹配的分支</div>
        </div>
      </aside>

      <!-- 工作区模式：没有画布，只有当前分支的更改 / 暂存 / 提交 -->
      <template v-if="mode === 'workspace'">
        <section class="files gc-card ws-files">
          <div class="col-head">
            <b>更改与暂存</b>
            <span class="muted">当前分支 {{ headBranch?.name || '—' }}</span>
          </div>

          <!-- 冲突：核心层已把 conflicted 从 unstaged 排除，不单列就两处都看不到 -->
          <template v-if="conflictedFiles.length">
            <div class="zone-label danger">
              <span>冲突（{{ conflictedFiles.length }}）</span>
              <span class="zone-ctl"><span class="muted">在编辑器改完后拖到「暂存」标记已解决</span></span>
            </div>
            <div class="drop-zone ws-zone conflict-zone">
              <div
                v-for="f in conflictedFiles"
                :key="'ws-x-' + f.path"
                class="file-row conflict"
                :class="{ picked: isPicked(f.path) }"
                :data-file-path="f.path"
                draggable="true"
                @click="pickOnly(f.path)"
                @dragstart="onDragStart($event, { kind: 'file', paths: [f.path], staged: false })"
                @dragend="onDragEnd"
              >
                <span class="badge conflict">U</span>
                <span class="f-path mono">{{ f.path }}</span>
              </div>
            </div>
          </template>

          <div class="zone-label">
            <span>暂存</span>
            <span class="zone-ctl">
              <button class="pick-all" :disabled="!stagedFiles.length" @click="togglePickAll(true)">
                {{ pickCountOf(true) && pickCountOf(true) === stagedFiles.length ? '取消全选' : '全选' }}
              </button>
              <button class="pick-all" :disabled="!stagedFiles.length" title="取消暂存全部" @click="unstageAll">
                全部取消暂存
              </button>
              <span class="muted">{{ stagedFiles.length }}</span>
            </span>
          </div>
          <div
            :ref="(el) => setZoneRef('stage', el)"
            class="drop-zone ws-zone"
            :class="{ hot: over === 'stage', armed: dragging?.kind === 'file' && !dragging.staged }"
            @pointerdown="onZonePointerDown($event, true, $event.currentTarget)"
            @contextmenu.prevent
            @dragover="onDragOver($event, 'stage', dragging?.kind === 'file' && !dragging.staged)"
            @dragleave="onDragLeave($event, 'stage')"
            @drop="onDropZone($event, true)"
          >
            <div
              v-for="f in stagedFiles"
              :key="'ws-s-' + f.path"
              class="file-row"
              :class="{ picked: isPicked(f.path) }"
              :data-file-path="f.path"
              draggable="true"
              :title="`${f.path}（双击看差异）`"
              @click="pickOnly(f.path)"
              @dblclick.stop="showFileDiff(f.path, true)"
              @dragstart="onDragStart($event, { kind: 'file', ...filesToDrag(f.path, true) })"
              @dragend="onDragEnd"
            >
              <input type="checkbox" class="file-pick" :checked="isPicked(f.path)" @click.stop="togglePick(f.path)" />
              <span class="badge add">{{ f.status }}</span>
              <span class="f-path mono">{{ f.path }}</span>
            </div>
            <div v-if="!stagedFiles.length" class="drop-hint">没有暂存的文件</div>
            <div v-if="isMarqueeing(true)" class="marquee" :style="marqueeStyle()" />
          </div>

          <div class="zone-label">
            <span>更改</span>
            <span class="zone-ctl">
              <button class="pick-all" :disabled="!changedFiles.length" @click="togglePickAll(false)">
                {{ pickCountOf(false) && pickCountOf(false) === changedFiles.length ? '取消全选' : '全选' }}
              </button>
              <button class="pick-all" :disabled="!changedFiles.length" title="暂存全部" @click="stageAll">
                全部暂存
              </button>
              <span class="muted">{{ changedFiles.length }}</span>
            </span>
          </div>
          <div
            :ref="(el) => setZoneRef('change', el)"
            class="drop-zone ws-zone grow"
            :class="{ hot: over === 'unstage', armed: dragging?.kind === 'file' && dragging.staged }"
            @pointerdown="onZonePointerDown($event, false, $event.currentTarget)"
            @contextmenu.prevent
            @dragover="onDragOver($event, 'unstage', dragging?.kind === 'file' && dragging.staged)"
            @dragleave="onDragLeave($event, 'unstage')"
            @drop="onDropZone($event, false)"
          >
            <div
              v-for="f in changedFiles"
              :key="'ws-c-' + f.path"
              class="file-row"
              :class="{ picked: isPicked(f.path) }"
              :data-file-path="f.path"
              draggable="true"
              :title="`${f.path}（双击看差异）`"
              @click="pickOnly(f.path)"
              @dblclick.stop="showFileDiff(f.path, false)"
              @dragstart="onDragStart($event, { kind: 'file', ...filesToDrag(f.path, false) })"
              @dragend="onDragEnd"
            >
              <input type="checkbox" class="file-pick" :checked="isPicked(f.path)" @click.stop="togglePick(f.path)" />
              <span class="badge" :class="{ new: f.status === '?' }">{{ f.status }}</span>
              <span class="f-path mono">{{ f.path }}</span>
            </div>
            <div v-if="!changedFiles.length" class="drop-hint">工作区干净</div>
            <div v-if="isMarqueeing(false)" class="marquee" :style="marqueeStyle()" />
          </div>

          <p v-if="pickCountOf(true) || pickCountOf(false)" class="pick-hint">
            已勾选 {{ pickCountOf(true) + pickCountOf(false) }} 个；拖任意一个已勾选的文件即整批移动。
          </p>
        </section>

        <aside class="side">
          <section class="work gc-card">
            <div class="col-head">
              <b>工作区</b>
              <span class="muted">提交 / Stash</span>
            </div>
            <p v-if="!headBranch" class="panel-empty">仓库没有检出的本地分支。</p>
            <template v-else>
              <p class="scope-note">文件来自真实工作区，提交只包含暂存区。</p>
              <el-input
                v-model="commitMessage"
                size="small"
                type="textarea"
                :rows="3"
                resize="none"
                placeholder="提交信息（只提交暂存区）"
                class="commit-input"
              />
              <div class="work-actions">
                <el-button
                  size="small"
                  type="primary"
                  :disabled="!stagedFiles.length"
                  :title="
                    pickCountOf(true)
                      ? `只提交勾选的 ${pickCountOf(true)} 个已暂存文件`
                      : '提交整个暂存区'
                  "
                  @click="doCommit"
                >
                  提交 {{ stagedFiles.length ? `(${pickCountOf(true) || stagedFiles.length})` : '' }}
                </el-button>
                <el-button size="small" :disabled="!files.length" @click="doStash">Stash</el-button>
              </div>
              <p v-if="pickCountOf(true)" class="pick-hint">
                已勾选 {{ pickCountOf(true) }} 个暂存文件，提交只包含它们。
              </p>
            </template>
          </section>

          <!-- 差异 / 记录 / 历史：取代状态页右栏，状态页废弃后这些是唯一入口 -->
          <section class="records gc-card">
            <div class="rec-tabs">
              <button
                v-for="t in [
                  { key: 'diff', label: '差异' },
                  { key: 'records', label: '记录' },
                  { key: 'history', label: '历史' }
                ]"
                :key="t.key"
                class="rec-tab"
                :class="{ on: sideTab === t.key }"
                @click="sideTab = t.key as typeof sideTab"
              >
                {{ t.label }}
              </button>
            </div>

            <!-- 差异 -->
            <div v-if="sideTab === 'diff'" class="rec-body">
              <div v-if="!diffState.title" class="panel-empty">
                双击「暂存」或「更改」里的文件看差异；点「历史」里的提交也能看。
              </div>
              <template v-else>
                <div class="diff-head">
                  <span class="mono ellipsis" :title="diffState.title">{{ diffState.title }}</span>
                  <span v-if="diffState.insertions" class="diff-add">+{{ diffState.insertions }}</span>
                  <span v-if="diffState.deletions" class="diff-del">-{{ diffState.deletions }}</span>
                </div>
                <p v-if="diffState.loading" class="panel-empty">读取中…</p>
                <template v-else-if="diffState.patch">
                  <!-- 真 diff 交给 DiffViewer（行号 / 增删着色 / 折叠）；预演结果和报错是纯文本 -->
                  <DiffViewer v-if="!diffState.plain" :patch="diffState.patch" class="diff-viewer" />
                  <pre v-else class="diff-body mono">{{ diffState.patch }}</pre>
                </template>
                <p v-else class="panel-empty">无差异</p>
              </template>
            </div>

            <!-- 记录：stash / 备份 / worktree / reflog -->
            <div v-else-if="sideTab === 'records'" class="rec-body">
              <div class="rec-tabs sub">
                <button
                  v-for="t in [
                    { key: 'stash', label: `Stash ${stashes.length}` },
                    { key: 'worktree', label: `Worktree ${worktrees.length}` },
                    { key: 'backup', label: `备份 ${backups.branches.length + backups.stashes.length}` },
                    { key: 'reflog', label: `Reflog ${reflog.length}` }
                  ]"
                  :key="t.key"
                  class="rec-tab"
                  :class="{ on: recordTab === t.key }"
                  @click="recordTab = t.key as typeof recordTab"
                >
                  {{ t.label }}
                </button>
              </div>

              <template v-if="recordTab === 'stash'">
                <p v-if="!stashes.length" class="panel-empty">没有 stash 记录</p>
                <div v-for="s in stashes" :key="s.ref" class="rec-row">
                  <span class="rec-main">
                    <span class="mono rec-ref">{{ s.ref }}</span>
                    <span class="rec-msg ellipsis" :title="s.message">{{ s.message.split('\n')[0] || '（无说明）' }}</span>
                  </span>
                  <span class="rec-acts">
                    <button class="rec-btn" @click="showStashDiff(s)">差异</button>
                    <button class="rec-btn" @click="applyStash(s)">应用</button>
                    <button class="rec-btn" @click="popStash(s)">弹出</button>
                    <button class="rec-btn danger" @click="dropStash(s)">删除</button>
                  </span>
                </div>
              </template>

              <template v-else-if="recordTab === 'worktree'">
                <div class="rec-top">
                  <span class="muted">{{ worktrees.length }} 个</span>
                  <button class="rec-btn" @click="openAddWorktree">添加 worktree</button>
                </div>
                <p v-if="!worktrees.length" class="panel-empty">没有 worktree 记录</p>
                <div v-for="w in worktrees" :key="w.path" class="rec-row">
                  <span class="rec-main">
                    <span class="rec-msg ellipsis mono" :title="w.path">{{ w.path }}</span>
                    <span v-if="w.head" class="mono rec-ref">{{ w.head.slice(0, 7) }}</span>
                  </span>
                  <span class="rec-acts">
                    <button v-if="!w.isMain" class="rec-btn danger" @click="removeWorktree(w)">移除</button>
                  </span>
                </div>
              </template>

              <template v-else-if="recordTab === 'backup'">
                <p v-if="!backups.branches.length && !backups.stashes.length" class="panel-empty">
                  高危操作前会自动建 backup/pre-op-* 分支；工作区不干净时还会 stash
                </p>
                <div v-for="b in backups.branches" :key="'b-' + b" class="rec-row">
                  <span class="rec-main">
                    <span class="mono rec-ref">{{ b }}</span>
                    <span class="rec-msg">检出不会把工作区恢复成操作前</span>
                  </span>
                  <span class="rec-acts">
                    <button class="rec-btn" @click="checkoutFromRecord(b)">检出</button>
                  </span>
                </div>
                <div v-for="s in backups.stashes" :key="'s-' + s" class="rec-row">
                  <span class="rec-main">
                    <span class="mono rec-ref">{{ s }}</span>
                    <span class="rec-msg">应用不会重置当前分支</span>
                  </span>
                  <span class="rec-acts">
                    <button class="rec-btn" @click="applyBackupStash(s)">应用</button>
                  </span>
                </div>
              </template>

              <template v-else>
                <p v-if="!reflog.length" class="panel-empty">没有 reflog 记录</p>
                <div v-for="e in reflog" :key="e.selector + e.hash" class="rec-row">
                  <span class="rec-main">
                    <span class="mono rec-ref">{{ e.hash.slice(0, 7) }}</span>
                    <span class="rec-msg ellipsis" :title="e.message">
                      {{ e.selector }} · {{ e.message.split('\n')[0] }}
                    </span>
                  </span>
                  <span class="rec-acts">
                    <button class="rec-btn" @click="checkoutFromRecord(e.hash)">检出</button>
                  </span>
                </div>
              </template>
            </div>

            <!-- 历史 -->
            <div v-else class="rec-body">
              <div class="rec-top">
                <span class="muted">最近 {{ commitLog.length }} 条</span>
                <button class="rec-btn" @click="loadCommitLog">刷新</button>
              </div>
              <p v-if="!commitLog.length" class="panel-empty">没有提交</p>
              <div
                v-for="c in commitLog"
                :key="c.hash"
                class="rec-row clickable"
                role="button"
                tabindex="0"
                :title="`${c.hash}（点击看差异）`"
                @click="showCommitDiff(c.hash)"
                @keydown.enter="showCommitDiff(c.hash)"
              >
                <span class="rec-main">
                  <span class="mono rec-ref">{{ c.shortHash || c.hash.slice(0, 7) }}</span>
                  <span class="rec-msg ellipsis">{{ c.subject || c.message.split('\n')[0] }}</span>
                </span>
              </div>
            </div>
          </section>
        </aside>
      </template>

      <!-- 画布模式：连线入队，右侧是操作流（两者都属于画布模式，工作区模式不渲染） -->
      <template v-else>
        <section class="canvas gc-card">
          <div class="canvas-head">
            <b>操作画布</b>
            <el-button size="small" class="canvas-clear" @click="clearBoard">清空画布</el-button>
          </div>

          <div
            ref="stageEl"
            class="stage"
            data-guide="stage"
            :class="{
              armed: stageAccepts(dragging),
              hot: over === 'stage',
              linking: Boolean(link?.armed),
              picking: pendingLink()
            }"
            @dragover="onDragOver($event, 'stage', stageAccepts(dragging))"
            @dragleave="onDragLeave($event, 'stage')"
            @drop="onDropStage"
            @pointerdown="onStagePointerDown"
          >
            <svg class="edges" aria-hidden="true">
              <defs>
                <marker
                  id="drag-arrow"
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" />
                </marker>
              </defs>
              <path
                v-for="e in edgeViews"
                :key="e.id"
                :d="e.d"
                class="edge"
                :class="[e.kind, { hot: hoverEdgeId === e.id }]"
                marker-end="url(#drag-arrow)"
              />
              <!-- 透明加宽的命中路径：线本身太细，直接命中很难点中 -->
              <path
                v-for="e in edgeViews"
                :key="'hit-' + e.id"
                :d="e.d"
                class="edge-hit"
                @pointerenter="onEdgeHover(e.id)"
                @pointermove="onEdgeHover(e.id)"
                @pointerleave="onEdgeLeave"
              />
              <path v-if="linkView" :d="linkView.d" class="edge-link" marker-end="url(#drag-arrow)" />
            </svg>

            <!--
            线中点的标签。悬停这条线时原地换成 ×，点它撤掉这一步。
            位置固定取曲线 t=0.5 的真实点，不跟随鼠标。
          -->
            <template v-for="e in edgeViews" :key="'lab-' + e.id">
              <button
                v-if="hoverEdgeId === e.id && !link?.armed"
                class="edge-label edge-del"
                :style="{ left: e.mx + 'px', top: e.my + 'px' }"
                @pointerenter="onDeleteHover(e.id)"
                @click.stop="onDeleteClick(e.id)"
              >
                ×
              </button>
              <div v-else class="edge-label" :class="e.kind" :style="{ left: e.mx + 'px', top: e.my + 'px' }">
                {{ e.label }}
              </div>
            </template>

            <article
              v-for="n in nodes"
              :key="n.key"
              class="node"
              :class="{
                remote: branchOf(n.key)?.remote,
                head: metaOf(n.key)?.isCurrent,
                focused: selected === n.key,
                moving: movingKey === n.key,
                'link-ok': linkOk(n.key),
                'link-hover': link?.hover === n.key,
                'link-bad': linkBad(n.key)
              }"
              :style="{ left: n.x + 'px', top: n.y + 'px' }"
              :data-node-key="n.key"
              :ref="(el) => setNodeEl(n.key, el)"
              @click.stop="onNodeClick(n.key)"
            >
              <header class="node-head" @pointerdown="beginNodeDrag($event, n)">
                <GcIcon :name="branchOf(n.key)?.remote ? 'remote' : 'branch'" :size="12" class="lane-ico" />
                <span class="lane-name mono">{{ n.key }}</span>
                <span v-if="branchOf(n.key)?.ahead" class="ahead">↑{{ branchOf(n.key)?.ahead }}</span>
                <span v-if="branchOf(n.key)?.behind" class="behind">↓{{ branchOf(n.key)?.behind }}</span>
                <span v-if="metaOf(n.key)?.isCurrent" class="cur-tag">当前</span>
                <span v-if="receivedLabel(n.key)" class="op-flag">{{ receivedLabel(n.key) }}</span>
                <span v-if="queuedCountOf(n.key)" class="pending-flag">+{{ queuedCountOf(n.key) }} 待执行</span>
                <button
                  v-if="!branchOf(n.key)?.remote"
                  class="node-preview"
                  title="预演：把这条分支合并进当前分支（只读，不改仓库）"
                  @pointerdown.stop
                  @click.stop="previewMergeInto(n.key)"
                >
                  预演
                </button>
                <button class="node-x" title="移出画布" @click.stop="removeNode(n.key)">×</button>
              </header>
              <div v-if="tagsOf(n.key).length" class="node-tags">
                <span v-for="t in tagsOf(n.key)" :key="t" class="tag-chip">tag {{ t }}</span>
              </div>
              <div class="node-commits">
                <div
                  v-for="c in commitsOf(n.key)"
                  :key="c.sha"
                  class="commit-row"
                  :title="`${c.sha} ${c.subject}（双击看差异）`"
                  @pointerdown.stop="beginLink($event, n.key, c)"
                  @dblclick.stop="showCommitDiff(c.sha)"
                  @click.stop
                >
                  <span class="dot" />
                  <code class="c-sha">{{ c.sha }}</code>
                  <span class="c-sub">{{ c.subject }}</span>
                </div>
                <div class="commit-foot">
                  <button
                    v-if="depthOf(n.key) > COMMIT_PAGE"
                    class="commit-more"
                    @pointerdown.stop
                    @click.stop="collapseCommits(n.key)"
                  >
                    收起
                  </button>
                  <button
                    v-if="!historyExhausted(n.key)"
                    class="commit-more"
                    :disabled="expandingKey === n.key"
                    @pointerdown.stop
                    @click.stop="expandCommits(n.key)"
                  >
                    {{
                      expandingKey === n.key
                        ? '读取中…'
                        : remainingCommits(n.key) === null
                          ? '展开更多提交'
                          : `展开更多（还有 ${remainingCommits(n.key)} 条）`
                    }}
                  </button>
                  <span v-else class="commit-end">已到分支起点</span>
                </div>
              </div>
              <span
                class="port"
                :class="{ live: pendingLink() && link?.from === n.key }"
                @pointerdown.stop="beginLink($event, n.key)"
                @click.stop
              />
            </article>

            <div v-if="!nodes.length" class="canvas-empty">
              <GcIcon name="drag" :size="18" />
              <b>从左侧把分支拖进来</b>
              <span class="canvas-empty-tip">
                本地→本地 = 合并（按住 Shift 起线 = 变基）；本地→远程 = 推送；远程→本地 = 拉取；提交行拖过去 = 拣选
              </span>
            </div>

            <div v-if="pendingLink()" class="stage-hint">
              {{ link?.rebase ? `已拿起 ${link?.from} 的变基线（重写它）` : `已拿起 ${link?.from} 的线` }} ·
              点一张卡片接上 · 点空白处取消
            </div>
          </div>
        </section>

        <aside class="side" data-guide="queue">
          <section class="log gc-card">
            <div class="col-head">
              <b>操作流</b>
              <span class="muted">待执行 {{ queue.length }} 条 · 已执行 {{ logs.length }} 条</span>
            </div>

            <div class="queue-pane">
              <div v-if="queue.length" class="queue-list">
                <div
                  v-for="(q, i) in queue"
                  :key="q.id"
                  class="queue-row"
                  :class="{
                    running: runningId === q.id,
                    blocked: blockedId === q.id,
                    skipped: skippedIds.includes(q.id),
                    dragging: queueDragId === q.id,
                    'drag-over': queueDragOver === i && queueDragId !== q.id
                  }"
                  :draggable="!runningId"
                  @dragstart="onQueueDragStart($event, q.id)"
                  @dragover="onQueueDragOver($event, i)"
                  @drop="onQueueDrop(i)"
                  @dragend="onQueueDragEnd"
                >
                  <span class="q-index">{{ i + 1 }}</span>
                  <span class="q-body">
                    <span class="q-label">
                      <b>{{ q.label }}</b>
                      <span class="mono">{{ q.from }} → {{ q.to }}</span>
                    </span>
                    <span v-for="(st, si) in q.steps ?? []" :key="si" class="q-cmd mono">
                      {{ si + 1 }}. {{ st.command }}
                    </span>
                    <span v-if="!q.steps?.length" class="q-cmd mono">{{ q.command }}</span>
                    <span v-if="blockedId === q.id" class="q-state danger">冲突，已回滚</span>
                    <span v-else-if="runningId === q.id" class="q-state">执行中…</span>
                    <span v-else-if="skippedIds.includes(q.id)" class="q-state muted">未执行</span>
                    <span v-else-if="solvedIds.includes(q.id)" class="q-state ok">已包含，已跳过</span>
                  </span>
                  <span class="q-actions">
                    <button
                      class="danger"
                      title="移出队列（不动仓库）"
                      draggable="false"
                      @pointerdown.stop
                      @click.stop="removeQueued(q.id)"
                    >
                      ×
                    </button>
                  </span>
                </div>
              </div>
              <p v-else class="queue-empty">画布上连一条线就会加到这里。连完一批再点「执行全部」，中途不逐步执行。</p>

              <!-- 冲突停下：该步已回滚，主工作区与被操作分支均未改动 -->
              <div v-if="blockedId" class="queue-conflict">
                <b>第 {{ queue.findIndex((q) => q.id === blockedId) + 1 }} 项有冲突，已停下。</b>
                <span>这一步已回滚，目标分支未改动。可在合并页预演并选边后，点「重新检查并继续」。</span>
                <div class="queue-conflict-actions">
                  <el-button size="small" type="primary" @click="resumeQueue">重新检查并继续</el-button>
                  <el-button size="small" @click="clearQueue">放弃剩余</el-button>
                </div>
              </div>

              <!-- 已执行记录和队列同处一个滚动区，右栏只有一条滚动条 -->
              <div class="log-list">
                <div v-for="l in logs" :key="l.id" class="log-row">
                  <span class="l-time mono">{{ l.time }}</span>
                  <span class="l-body">
                    <span class="l-label">{{ l.label }}</span>
                    <span class="l-cmd mono">{{ l.tool }} · {{ l.command }}</span>
                    <span class="l-detail">{{ l.detail }}</span>
                  </span>
                  <button v-if="l.edgeId" class="log-x" @click.stop="removeEdge(l.edgeId)">×</button>
                </div>
              </div>
            </div>

            <div class="log-foot">
              <div class="queue-actions">
                <el-button
                  size="small"
                  type="primary"
                  :disabled="!queue.length || Boolean(runningId)"
                  @click="runQueue"
                >
                  执行全部 {{ queue.length ? `(${queue.length})` : '' }}
                </el-button>
                <el-button size="small" :disabled="!queue.length || Boolean(runningId)" @click="clearQueue">
                  清空队列
                </el-button>
              </div>

              <p class="scope-note">
                这里只放跨分支的连线（合并 / 变基 / 推送 / 拉取 / 拣选）。检出、删除、打标签、强制推送、硬重置、清理这些分支级操作是立即执行的，走左栏右键或顶部「更多」，不进这个队列。
              </p>

              <!-- 队列构成统计；队列空时整块隐藏 -->
              <div v-if="queueSummary.length" class="covered" title="这批要执行的操作构成">
                <span class="covered-label">这批</span>
                <span v-for="c in queueSummary" :key="c.label" class="cov on">{{ c.label }} {{ c.n }}</span>
              </div>
            </div>
          </section>
        </aside>
      </template>
    </div>

    <footer class="note-bar">
      <GcIcon name="shield" :size="12" />
      <span class="note-idle">
        画布上的连线是待执行的脚本：点「执行全部」并确认后才会真的改动仓库；待执行队列不保存，离开页面会丢失。
      </span>
      <span class="spacer" />
      <span v-if="mode === 'canvas'" class="note-keys">Ctrl+Z 撤销 · Ctrl+Y 重做</span>
    </footer>

    <!-- 工作区写操作的确认框 -->
    <ConfirmDialog
      v-model:visible="wsConfirmVisible"
      :tool="wsPending?.tool ?? ''"
      :preview="wsPending?.preview ?? null"
      :note="'确认后真的执行，完成后重读工作区。'"
      @confirm="onWorkspaceConfirmed"
      @cancel="wsCancel"
    />

    <!-- 左栏分支右键菜单 -->
    <Teleport to="body">
      <ul
        v-if="catMenuFor"
        class="card-menu"
        :style="{ left: catMenuPos.x + 'px', top: catMenuPos.y + 'px' }"
        @click.stop
      >
        <template v-if="metaOf(catMenuFor)?.isCurrent">
          <li @click="onCatMenu('pull')">拉取<span class="menu-cmd mono">pull</span></li>
          <li @click="onCatMenu('push')">推送<span class="menu-cmd mono">push</span></li>
          <li class="danger" @click="onCatMenu('push-force')">
            强制推送<span class="menu-cmd mono">push --force-with-lease</span>
          </li>
          <li @click="onCatMenu('fetch')">抓取<span class="menu-cmd mono">fetch --prune</span></li>
          <li @click="onCatMenu('tag')">打标签…<span class="menu-cmd mono">tag</span></li>
        </template>
        <template v-else-if="branchOf(catMenuFor)?.remote">
          <li @click="onCatMenu('checkout-as')">检出为本地分支<span class="menu-cmd mono">switch -c</span></li>
          <li @click="onCatMenu('merge')">合并到当前分支<span class="menu-cmd mono">merge</span></li>
          <li @click="onCatMenu('fetch')">抓取<span class="menu-cmd mono">fetch --prune</span></li>
          <li @click="onCatMenu('pull')">拉取到本地分支<span class="menu-cmd mono">pull</span></li>
          <li @click="onCatMenu('tag')">打标签…<span class="menu-cmd mono">tag</span></li>
        </template>
        <template v-else>
          <li @click="onCatMenu('checkout')">检出（设为当前）<span class="menu-cmd mono">switch</span></li>
          <li @click="onCatMenu('merge')">合并到当前分支<span class="menu-cmd mono">merge</span></li>
          <li @click="onCatMenu('rebase-onto')">把当前分支变基到它<span class="menu-cmd mono">rebase</span></li>
          <li @click="onCatMenu('push')">推送<span class="menu-cmd mono">push</span></li>
          <li class="danger" @click="onCatMenu('push-force')">
            强制推送<span class="menu-cmd mono">push --force-with-lease</span>
          </li>
          <li @click="onCatMenu('pull')">拉取<span class="menu-cmd mono">pull</span></li>
          <li @click="onCatMenu('fetch')">抓取<span class="menu-cmd mono">fetch --prune</span></li>
          <li @click="onCatMenu('tag')">打标签…<span class="menu-cmd mono">tag</span></li>
          <li @click="onCatMenu('branch-new')">从这里新建分支…<span class="menu-cmd mono">switch -c</span></li>
          <li class="danger" @click="onCatMenu('reset-hard')">
            硬重置…<span class="menu-cmd mono">reset --hard</span>
          </li>
          <li class="danger" @click="onCatMenu('delete')">删除<span class="menu-cmd mono">branch -d</span></li>
          <li class="danger" @click="onCatMenu('delete-force')">
            强制删除<span class="menu-cmd mono">branch -D</span>
          </li>
        </template>
      </ul>
    </Teleport>

    <!-- 新建分支 / 打标签 / 添加 worktree / 硬重置 的输入 -->
    <el-dialog v-model="askDialog.open" :title="askTitle" width="420px" append-to-body>
      <div class="ask-body">
        <el-input
          v-model="askDialog.value"
          size="default"
          :placeholder="askPlaceholder"
          @keyup.enter="confirmAsk"
        />
        <el-input
          v-if="askDialog.kind === 'tag'"
          v-model="askDialog.extra"
          size="default"
          placeholder="附注消息（可空；填了就是 annotated tag）"
          class="ask-extra"
        />
        <el-input
          v-if="askDialog.kind === 'worktree'"
          v-model="askDialog.extra"
          size="default"
          placeholder="检出起点（可空，缺省 HEAD）"
          class="ask-extra"
        />
        <p v-if="askDialog.kind === 'reset'" class="ask-warn">
          硬重置会丢弃工作区与暂存区的改动，执行前会自动建 backup/pre-op-* 备份分支。可填分支名、<code
            class="mono"
            >HEAD~2</code
          >、<code class="mono">origin/main</code> 或任意提交 sha。
        </p>
        <p v-if="askDialog.kind === 'worktree'" class="ask-warn">
          路径必须是绝对路径，且不能落在主工作区内。
        </p>
      </div>
      <template #footer>
        <el-button size="small" @click="askDialog.open = false">取消</el-button>
        <el-button size="small" type="primary" @click="confirmAsk">确定</el-button>
      </template>
    </el-dialog>

    <CanvasGuide v-if="mode === 'canvas'" />
  </div>
</template>

<style scoped>
.board {
  display: flex;
  flex-direction: column;
  gap: var(--gc-gap);
  min-height: 0;
  height: 100%;
}
.bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--gc-gap);
}
.who {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.who .mono {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--gc-text-2);
}
.bar-right {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
}
.chip {
  font-size: var(--gc-fs-meta);
  padding: 1px 6px;
  border-radius: 4px;
  color: var(--gc-accent-text);
  background: var(--gc-accent-weak);
}
.chip.dim {
  color: var(--gc-text-3);
  background: var(--gc-line-weak);
}
.btn-txt {
  margin-left: 4px;
}
.quick {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border: 1px solid var(--gc-line);
  border-radius: 6px;
  background: var(--gc-card);
  min-height: 40px;
  /* 按钮变多后窄屏会挤：允许换行，不裁掉 */
  flex-wrap: wrap;
  row-gap: 4px;
}
/* 顶栏这排按钮不要撑得太开 */
.quick :deep(.el-button + .el-button) {
  margin-left: 0;
}
.cur {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.cur-label {
  color: var(--gc-text-3);
  font-size: var(--gc-fs-meta);
}
.cur-name {
  color: var(--gc-text);
}
.cur-ahead {
  font-size: var(--gc-fs-meta);
  color: var(--gc-amber);
}
.sep {
  width: 1px;
  height: 18px;
  background: var(--gc-line);
  flex: none;
}
.remote-select {
  flex: none;
  width: 96px;
}
.remote-tag {
  flex: none;
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  padding: 0 2px;
}
.main {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr) 340px;
  gap: var(--gc-gap);
  overflow: hidden;
}

/* 左栏候选 */
.catalog {
  display: flex;
  flex-direction: column;
  min-height: 0;
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--gc-line);
  border-radius: 6px;
  background: var(--gc-card);
}
.cat-search {
  flex: none;
}
.cat-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cat-group {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.cat-title {
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  letter-spacing: 0.04em;
  padding: 2px 4px;
}
.cat-row {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 3px 5px;
  border-radius: 4px;
  cursor: grab;
  min-height: 22px;
  /* 拖分支时不要先选中文字，否则会抢走拖拽 */
  user-select: none;
}
.cat-row:hover {
  background: var(--gc-line-weak);
}
.cat-row:active {
  cursor: grabbing;
}
.cat-row.dim {
  opacity: 0.4;
  cursor: default;
}
.lane-ico {
  color: var(--gc-text-3);
  flex: none;
}
.lane-name {
  color: var(--gc-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: 'JetBrains Mono', Consolas, monospace;
  font-size: var(--gc-fs-meta);
}
.ahead {
  margin-left: auto;
  font-size: var(--gc-fs-micro);
  color: var(--gc-amber);
  flex: none;
}
/* 落后上游：紧跟在 ↑ 后面，不要再吃 auto 边距 */
.behind {
  margin-left: 3px;
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  flex: none;
}
.cur-behind {
  font-size: var(--gc-fs-meta);
  color: var(--gc-text-3);
}

/* 画布 */
.canvas {
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 8px;
  border: 1px solid var(--gc-line);
  border-radius: 6px;
  background: var(--gc-card);
  overflow: hidden;
}
.canvas-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--gc-line-weak);
}
/* 画布专属操作：清空画布，靠右放 */
.canvas-clear {
  margin-left: auto;
  flex: none;
}
.muted {
  color: var(--gc-text-3);
  font-size: var(--gc-fs-meta);
}
.stage {
  position: relative;
  flex: 1;
  min-height: 0;
  margin-top: 6px;
  border: 1px dashed transparent;
  border-radius: 6px;
  overflow: hidden;
  user-select: none;
  transition:
    border-color 0.12s,
    background 0.12s;
}
.stage.picking {
  cursor: pointer;
}
.stage.armed {
  border-color: var(--gc-accent);
}
.stage.hot {
  border-color: var(--gc-accent);
  background: var(--gc-accent-weak);
}
.stage.linking {
  cursor: crosshair;
}
.edges {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  overflow: visible;
}
.edge {
  fill: none;
  stroke-width: 1.6;
  opacity: 0.9;
  transition:
    stroke-width 0.12s,
    opacity 0.12s;
}
.edge.hot {
  stroke-width: 2.6;
  opacity: 1;
}
/* 透明加宽命中区：线本身 1.6px 太细，不放大几乎点不到 */
.edge-hit {
  fill: none;
  stroke: transparent;
  stroke-width: 14;
  pointer-events: stroke;
  cursor: pointer;
}
.edge.merge {
  stroke: var(--gc-purple);
}
.edge.push {
  stroke: var(--gc-accent);
}
.edge.pull {
  stroke: var(--gc-green);
}
.edge.cherry_pick {
  stroke: var(--gc-amber);
}
/* 变基：会重写 from 的历史，用红色与其余四种区分 */
.edge.rebase {
  stroke: var(--gc-red);
  stroke-dasharray: 6 3;
}
.edge-link {
  fill: none;
  stroke: var(--gc-accent);
  stroke-width: 1.6;
  stroke-dasharray: 5 4;
}
.edge-label {
  position: absolute;
  /* 压在卡片之上：两者都是 absolute 且卡片在 DOM 里更靠后，
     不设层级的话点击会被卡片抢走，× 就点不动 */
  z-index: 3;
  /* 水平靠 translateX 居中（宽度随文字变）；垂直用固定行高的负 margin，
     避免 translateY(-50%) 在 16.5 这类半像素行高上取整后偏位 */
  transform: translateX(-50%);
  margin-top: -9px;
  padding: 0 6px;
  border-radius: 999px;
  font-size: var(--gc-fs-micro);
  line-height: 16px;
  background: var(--gc-card);
  border: 1px solid var(--gc-line);
  color: var(--gc-text-2);
  pointer-events: none;
  white-space: nowrap;
}
/**
 * 悬停时标签原地变成的 ×：沿用 .edge-label 的位置与居中方式，
 * 只把尺寸收紧成一个圆，免得换成按钮后位置跳一下。
 */
.edge-del {
  z-index: 4;
  width: 18px;
  height: 18px;
  margin-top: -9px;
  padding: 0;
  display: grid;
  place-items: center;
  border-radius: 50%;
  border-color: var(--gc-red);
  background: var(--gc-card);
  color: var(--gc-red);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  pointer-events: auto;
  box-shadow: 0 2px 8px rgb(0 0 0 / 0.35);
}
.edge-del:hover {
  background: var(--gc-red-weak);
}
.edge-label.merge {
  color: var(--gc-purple);
  border-color: var(--gc-purple-weak);
  background: var(--gc-purple-weak);
}
.edge-label.push {
  color: var(--gc-accent-text);
  border-color: var(--gc-accent-weak);
  background: var(--gc-accent-weak);
}
.edge-label.pull {
  color: var(--gc-green);
  border-color: var(--gc-green-weak);
  background: var(--gc-green-weak);
}
.edge-label.cherry_pick {
  color: var(--gc-amber);
  border-color: var(--gc-amber-weak);
  background: var(--gc-amber-weak);
}
.edge-label.rebase {
  color: var(--gc-red);
  border-color: var(--gc-red-weak);
  background: var(--gc-red-weak);
}

/* 卡片 */
.node {
  position: absolute;
  width: 240px;
  border: 1px solid var(--gc-line);
  border-radius: 6px;
  background: var(--gc-overlay);
  box-shadow: 0 2px 10px rgb(0 0 0 / 0.18);
  transition:
    border-color 0.12s,
    box-shadow 0.12s,
    opacity 0.12s;
}
.node.remote {
  background: color-mix(in srgb, var(--gc-accent) 6%, var(--gc-overlay));
}
/* 仓库真实检出的分支：只有这一张卡该有「当前」标识 */
.node.head {
  border-color: var(--gc-accent-weak-strong);
}
/* 画布上点选的那张（只影响视觉焦点，不代表当前分支） */
.node.focused {
  box-shadow: 0 0 0 1px var(--gc-line-strong) inset;
}
.node.moving {
  box-shadow: var(--gc-glow-sm);
  border-color: var(--gc-accent);
}
.node.link-ok {
  border-color: var(--gc-accent);
}
.node.link-hover {
  border-color: var(--gc-accent);
  box-shadow: var(--gc-glow-sm);
  background: var(--gc-accent-weak);
}
.node.link-bad {
  opacity: 0.45;
}
.node-head {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 6px;
  border-bottom: 1px solid var(--gc-line-weak);
  cursor: grab;
}
.node-head:active {
  cursor: grabbing;
}
.cur-tag {
  font-size: var(--gc-fs-micro);
  padding: 0 5px;
  border-radius: 3px;
  color: var(--gc-accent-text);
  border: 1px solid var(--gc-accent-weak-strong);
  background: var(--gc-accent-weak);
  flex: none;
}
.op-flag {
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  flex: none;
}
.node-x {
  margin-left: auto;
  border: 0;
  background: transparent;
  color: var(--gc-text-3);
  cursor: pointer;
  font-size: 13px;
  line-height: 1;
  padding: 0 2px;
  border-radius: 3px;
  flex: none;
}
.node-x:hover {
  color: var(--gc-red);
  background: var(--gc-red-weak);
}
/* 卡片上的「预演」：只读 merge-tree 预演，不改仓库 */
.node-preview {
  border: 0;
  background: transparent;
  color: var(--gc-text-3);
  cursor: pointer;
  font-size: var(--gc-fs-micro);
  line-height: 1;
  padding: 1px 4px;
  border-radius: 3px;
  flex: none;
}
.node-preview:hover {
  color: var(--gc-accent-text);
  background: var(--gc-accent-weak);
}
/* 卡片上的「+n 待执行」：队列里还有几条与它相关的操作没跑 */
.pending-flag {
  font-size: var(--gc-fs-micro);
  color: var(--gc-amber);
  background: var(--gc-amber-weak);
  border-radius: 3px;
  padding: 0 5px;
  line-height: 15px;
  flex: none;
}
.node-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 3px 6px;
  border-bottom: 1px solid var(--gc-line-weak);
  height: 20px;
  align-items: center;
  overflow: hidden;
}
.tag-chip {
  font-size: var(--gc-fs-micro);
  color: var(--gc-amber);
  background: var(--gc-amber-weak);
  border-radius: 3px;
  padding: 0 5px;
  line-height: 15px;
  white-space: nowrap;
}
/* 卡片右键菜单：挂 body，避免被画布 overflow 裁掉 */
.card-menu {
  position: fixed;
  z-index: 3000;
  margin: 0;
  padding: 4px 0;
  list-style: none;
  width: 200px;
  background: var(--gc-card);
  border: 1px solid var(--gc-line);
  border-radius: 6px;
  box-shadow: 0 8px 24px rgb(0 0 0 / 0.4);
}
.card-menu li {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--gc-s2);
  padding: 6px 12px;
  font-size: var(--gc-fs-meta);
  color: var(--gc-text-2);
  cursor: pointer;
}
/* 菜单项右侧的 git 子命令简称 */
.menu-cmd {
  flex: none;
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  white-space: nowrap;
}
.card-menu li:hover {
  background: var(--gc-accent-weak);
  color: var(--gc-accent-text);
}
.card-menu li.danger {
  color: var(--gc-red);
}
.card-menu li.danger:hover {
  background: var(--gc-red-weak);
}
.card-menu li.disabled {
  color: var(--gc-text-3);
  cursor: default;
}
.card-menu li.disabled:hover {
  background: transparent;
  color: var(--gc-text-3);
}
/* 冲突收尾横幅 */
.op-banner {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid var(--gc-amber-weak);
  border-radius: 6px;
  background: var(--gc-amber-weak);
  color: var(--gc-amber);
  font-size: var(--gc-fs-meta);
}
.op-banner b {
  color: var(--gc-text);
}
.op-banner span {
  color: var(--gc-text-3);
}
/* 右栏「工作区」 */
.work {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--gc-line);
  border-radius: 6px;
  background: var(--gc-card);
}
.commit-input :deep(.el-textarea__inner) {
  font-family: inherit;
  font-size: var(--gc-fs-meta);
}
.work-actions {
  display: flex;
  gap: 6px;
}
.node-commits {
  padding: 0 0 7px;
  /* 展开后只在这里滚：卡片高度封顶，不会把画布撑满把别的卡挤走 */
  max-height: var(--commit-list-max, 264px);
  overflow-y: auto;
  overscroll-behavior: contain;
}
/* 「展开更多 / 收起」：卡片底部的提交分页入口 */
.commit-foot {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin: 3px 6px 0;
}
.commit-more {
  display: block;
  width: 100%;
  margin: 0;
  padding: 2px 0;
  border: 1px dashed var(--gc-line);
  border-radius: 4px;
  background: transparent;
  color: var(--gc-text-3);
  font: inherit;
  font-size: var(--gc-fs-micro);
  cursor: pointer;
}
.commit-more:hover:not(:disabled) {
  border-color: var(--gc-accent-weak-strong);
  color: var(--gc-accent-text);
}
.commit-more:disabled {
  cursor: default;
  opacity: 0.6;
}
.commit-end {
  display: block;
  margin: 0;
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  text-align: center;
}
.commit-row {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 6px;
  font-size: var(--gc-fs-meta);
  cursor: crosshair;
}
.commit-row:hover {
  background: var(--gc-line-weak);
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--gc-text-3);
  flex: none;
}
.commit-row:first-child .dot {
  background: var(--gc-accent);
  box-shadow: var(--gc-glow-sm);
}
.c-sha {
  font-family: 'JetBrains Mono', Consolas, monospace;
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  flex: none;
}
.c-sub {
  color: var(--gc-text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.port {
  position: absolute;
  right: -6px;
  top: 50%;
  transform: translateY(-50%);
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--gc-card);
  border: 2px solid var(--gc-accent);
  cursor: crosshair;
}
.port:hover {
  background: var(--gc-accent);
}
.port.live {
  background: var(--gc-accent);
  box-shadow: var(--gc-glow-sm);
}
.stage-hint {
  position: absolute;
  left: 50%;
  bottom: 8px;
  transform: translateX(-50%);
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--gc-accent-weak);
  border: 1px solid var(--gc-accent-weak-strong);
  color: var(--gc-accent-text);
  font-size: var(--gc-fs-meta);
  pointer-events: none;
  white-space: nowrap;
}
.canvas-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 18px;
  color: var(--gc-text-3);
  text-align: center;
  font-size: var(--gc-fs-meta);
  pointer-events: none;
}
.canvas-empty b {
  color: var(--gc-text-2);
  font-size: var(--gc-fs-body);
}
.canvas-empty-tip {
  max-width: 320px;
  text-align: center;
  color: var(--gc-text-3);
  font-size: var(--gc-fs-micro);
  line-height: 1.6;
}

/* 右栏 */
.side {
  display: flex;
  flex-direction: column;
  gap: var(--gc-gap);
  min-height: 0;
  overflow: hidden;
}
/* 顶部模式切换：工作区 / 画布（整页两套布局，不是右栏 Tab） */
.mode-switch {
  display: flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--gc-line);
  border-radius: 6px;
  background: var(--gc-card);
  flex: none;
}
.mode-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 0;
  border-radius: 4px;
  padding: 3px 10px;
  background: transparent;
  color: var(--gc-text-3);
  font: inherit;
  font-size: var(--gc-fs-meta);
  cursor: pointer;
}
.mode-btn:hover {
  color: var(--gc-text-2);
}
.mode-btn.on {
  background: var(--gc-accent-weak);
  color: var(--gc-accent-text);
}
.mode-count {
  font-size: var(--gc-fs-micro);
  padding: 0 5px;
  border-radius: 999px;
  background: var(--gc-amber-weak);
  color: var(--gc-amber);
}
/* 队列、冲突提示、已执行记录共处一个滚动区：右栏只有这一条滚动条 */
.queue-pane {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: var(--gc-gap);
  /* 给滚动条让位，卡片右边不被压住 */
  padding-right: var(--gc-s1);
}
.queue-list {
  display: flex;
  flex-direction: column;
  gap: var(--gc-gap);
  margin: 0;
}
.queue-row {
  display: flex;
  align-items: flex-start;
  gap: var(--gc-s1);
  padding: var(--gc-s1) var(--gc-s2);
  border: 1px solid var(--gc-line);
  border-radius: var(--gc-radius);
  background: var(--gc-overlay);
  user-select: none;
  cursor: grab;
}
.queue-row:active {
  cursor: grabbing;
}
.queue-row.dragging {
  opacity: 0.45;
}
.queue-row.running {
  border-color: var(--gc-accent);
  box-shadow: var(--gc-glow-sm);
  cursor: default;
}
.queue-row.blocked {
  border-color: var(--gc-red);
  background: var(--gc-red-weak);
}
.queue-row.skipped {
  opacity: 0.5;
}
.queue-row.drag-over {
  border-color: var(--gc-accent);
  background: var(--gc-accent-weak);
}
.q-index {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: var(--gc-fs-micro);
  background: var(--gc-line-weak);
  color: var(--gc-text-3);
  flex: none;
}
.q-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--gc-s1);
}
.q-label {
  display: flex;
  align-items: baseline;
  gap: var(--gc-s1);
  font-size: var(--gc-fs-meta);
  color: var(--gc-text);
  overflow: hidden;
}
.q-label b {
  flex: none;
  color: var(--gc-accent-text);
  font-weight: 500;
}
.q-label .mono {
  font-family: var(--gc-font-mono);
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.q-cmd {
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.q-state {
  font-size: var(--gc-fs-micro);
  color: var(--gc-accent-text);
}
.q-state.danger {
  color: var(--gc-red);
}
.q-state.muted {
  color: var(--gc-text-3);
}
.q-state.ok {
  color: var(--gc-green);
}
.q-actions {
  display: flex;
  gap: var(--gc-s1);
  flex: none;
}
.q-actions button {
  border: 0;
  background: transparent;
  color: var(--gc-text-3);
  cursor: pointer;
  font-size: var(--gc-fs-meta);
  line-height: 1;
  padding: 0 var(--gc-s1);
  border-radius: var(--gc-r-tag);
}
.q-actions button:hover {
  background: var(--gc-line-weak);
  color: var(--gc-text-2);
}
.q-actions button.danger:hover {
  background: var(--gc-red-weak);
  color: var(--gc-red);
}
.queue-empty {
  margin: 0;
  font-size: var(--gc-fs-meta);
  color: var(--gc-text-3);
  line-height: var(--gc-lh-body);
}
.queue-conflict {
  display: flex;
  flex-direction: column;
  gap: var(--gc-s1);
  margin: 0;
  padding: var(--gc-gap);
  border: 1px solid var(--gc-red);
  border-radius: var(--gc-radius);
  background: var(--gc-red-weak);
  font-size: var(--gc-fs-meta);
}
.queue-conflict b {
  color: var(--gc-red);
}
.queue-conflict span {
  color: var(--gc-text-2);
  line-height: var(--gc-lh-body);
}
.queue-conflict-actions {
  display: flex;
  gap: var(--gc-gap);
}
.queue-actions {
  display: flex;
  gap: var(--gc-gap);
}
/* 工作区模式的两栏 */
.ws-files {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-height: 0;
  padding: 10px;
  border: 1px solid var(--gc-line);
  border-radius: 6px;
  background: var(--gc-card);
}
.ws-zone {
  min-height: 80px;
}
.zone-ctl {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.pick-all {
  border: 0;
  background: transparent;
  color: var(--gc-accent-text);
  font: inherit;
  font-size: var(--gc-fs-micro);
  cursor: pointer;
  padding: 0 2px;
  border-radius: 3px;
}
.pick-all:hover:not(:disabled) {
  background: var(--gc-accent-weak);
}
.pick-all:disabled {
  color: var(--gc-text-3);
  cursor: default;
}
.file-pick {
  width: 12px;
  height: 12px;
  margin: 0;
  flex: none;
  accent-color: var(--gc-accent);
  cursor: pointer;
}
.file-row.picked {
  background: var(--gc-accent-weak);
}
.pick-hint {
  margin: 4px 0 0;
  font-size: var(--gc-fs-micro);
  color: var(--gc-accent-text);
}
.scope-note {
  margin: 0 0 6px;
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  line-height: var(--gc-lh-body);
}
.panel-empty {
  margin: 0;
  font-size: var(--gc-fs-meta);
  color: var(--gc-text-3);
}
.cur-untracked {
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
}
/* 左栏里标出「当前」分支，与画布焦点区分 */
.head-chip {
  font-size: var(--gc-fs-micro);
  color: var(--gc-accent-text);
  background: var(--gc-accent-weak);
  border-radius: 3px;
  padding: 0 4px;
  line-height: 14px;
  flex: none;
}
.cat-row.focused {
  background: var(--gc-line-weak);
}
.cat-row.head .lane-name {
  color: var(--gc-accent-text);
}
.pad {
  flex: none;
  padding: 8px;
  border: 1px dashed var(--gc-line-strong);
  border-radius: 6px;
  background: var(--gc-card);
  transition:
    border-color 0.12s,
    background 0.12s;
}
.pad.armed {
  border-color: var(--gc-accent);
}
.pad.hot {
  border-color: var(--gc-accent);
  background: var(--gc-accent-weak);
}
.pad-head {
  display: flex;
  align-items: center;
  gap: 5px;
}
.pad-hint {
  margin: 4px 0 0;
  font-size: var(--gc-fs-meta);
  color: var(--gc-text-3);
  line-height: 1.5;
}
.files {
  flex: none;
  display: flex;
  flex-direction: column;
  padding: 8px;
  border: 1px solid var(--gc-line);
  border-radius: 6px;
  background: var(--gc-card);
}
.col-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 5px;
  border-bottom: 1px solid var(--gc-line-weak);
}
.zone-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: var(--gc-fs-meta);
  color: var(--gc-text-2);
  margin: 6px 0 3px;
}
.drop-zone {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-height: 52px;
  padding: 3px;
  border: 1px dashed var(--gc-line);
  border-radius: 4px;
  transition:
    border-color 0.12s,
    background 0.12s;
}
/* 框选框：在列表空白处按住左键拉出来的矩形 */
.marquee {
  position: absolute;
  z-index: 3;
  border: 1px solid var(--gc-accent);
  background: var(--gc-accent-weak);
  border-radius: 2px;
  pointer-events: none;
}
/* 框选时不要顺带选中文字 */
.drop-zone :deep(*) {
  user-select: none;
}
.drop-zone.grow {
  flex: 1;
  min-height: 72px;
  overflow: auto;
}
.drop-zone.armed {
  border-color: var(--gc-accent);
}
.drop-zone.hot {
  border-color: var(--gc-accent);
  background: var(--gc-accent-weak);
}
.drop-hint {
  font-size: var(--gc-fs-meta);
  color: var(--gc-text-3);
  padding: 10px 4px;
}
.file-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--gc-overlay);
  cursor: grab;
  min-height: 22px;
}
.file-row:active {
  cursor: grabbing;
}
.f-path {
  font-size: var(--gc-fs-meta);
  color: var(--gc-text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.badge {
  width: 15px;
  height: 15px;
  border-radius: 3px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--gc-fs-micro);
  color: var(--gc-amber);
  background: var(--gc-amber-weak);
  flex: none;
}
.badge.add {
  color: var(--gc-green);
  background: var(--gc-green-weak);
}
.badge.new {
  color: var(--gc-accent-text);
  background: var(--gc-accent-weak);
}

/* 冲突分区：核心层已把 conflicted 从 unstaged 排除，这里必须单列 */
.zone-label.danger {
  color: var(--gc-red);
}
.conflict-zone {
  flex: none;
  max-height: 132px;
}
.file-row.conflict {
  border-color: var(--gc-red-weak);
  background: color-mix(in srgb, var(--gc-red) 8%, var(--gc-overlay));
}
.badge.conflict {
  color: var(--gc-red);
  background: var(--gc-red-weak);
}

/* 右栏「差异 / 记录 / 历史」：取代状态页右栏 */
.records {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: var(--gc-s2);
  border: 1px solid var(--gc-line);
  border-radius: var(--gc-radius);
  background: var(--gc-card);
}
.rec-tabs {
  flex: none;
  display: flex;
  gap: 4px;
}
.rec-tabs.sub {
  margin-bottom: 2px;
  flex-wrap: wrap;
}
.rec-tab {
  border: 1px solid var(--gc-line);
  background: transparent;
  color: var(--gc-text-3);
  font: inherit;
  font-size: var(--gc-fs-micro);
  padding: 2px 8px;
  border-radius: 4px;
  cursor: pointer;
  line-height: 16px;
}
.rec-tab:hover {
  color: var(--gc-text);
}
.rec-tab.on {
  color: var(--gc-accent-text);
  border-color: var(--gc-accent-weak);
  background: var(--gc-accent-weak);
}
.rec-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.rec-top {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 2px 0 4px;
  font-size: var(--gc-fs-micro);
}
.rec-row {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 4px;
  border-radius: 4px;
  font-size: var(--gc-fs-meta);
}
.rec-row:hover {
  background: var(--gc-overlay);
}
.rec-row.clickable {
  cursor: pointer;
}
.rec-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 6px;
}
.rec-ref {
  flex: none;
  font-size: var(--gc-fs-micro);
  color: var(--gc-accent-text);
}
.rec-msg {
  flex: 1;
  min-width: 0;
  color: var(--gc-text-2);
  font-size: var(--gc-fs-micro);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rec-acts {
  flex: none;
  display: flex;
  gap: 2px;
}
.rec-btn {
  border: 0;
  background: transparent;
  color: var(--gc-text-3);
  font: inherit;
  font-size: var(--gc-fs-micro);
  padding: 1px 5px;
  border-radius: 3px;
  cursor: pointer;
  line-height: 15px;
}
.rec-btn:hover {
  color: var(--gc-text);
  background: var(--gc-overlay);
}
.rec-btn.danger:hover {
  color: var(--gc-red);
  background: var(--gc-red-weak);
}
.diff-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 0 4px;
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-2);
}
.diff-add {
  color: var(--gc-green);
  flex: none;
}
.diff-del {
  color: var(--gc-red);
  flex: none;
}
.diff-body {
  flex: 1;
  min-height: 0;
  margin: 0;
  overflow: auto;
  font-size: var(--gc-fs-micro);
  line-height: var(--gc-lh-row);
  color: var(--gc-text-2);
  white-space: pre-wrap;
  word-break: break-all;
}
/* DiffViewer 自带滚动区，这里只让它撑满剩余高度 */
.diff-viewer {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ask-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ask-extra {
  margin-top: 2px;
}
.ask-warn {
  margin: 0;
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  line-height: 1.5;
}
.log {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--gc-gap);
  /* 与同行的 .canvas / .catalog / .work 保持同一内边距（--gc-s2 = 8px） */
  padding: var(--gc-s2);
  border: 1px solid var(--gc-line);
  border-radius: var(--gc-radius);
  background: var(--gc-card);
}
/* 底部操作区：与队列拉开距离，并用一条细分隔线和列表分层 */
.log-foot {
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  gap: var(--gc-gap);
  padding-top: var(--gc-gap);
  border-top: 1px solid var(--gc-line-weak);
}
.covered {
  display: flex;
  flex-wrap: wrap;
  gap: var(--gc-s1);
  margin: 0;
}
.cov {
  font-size: var(--gc-fs-micro);
  padding: 0 var(--gc-s1);
  border-radius: var(--gc-r-tag);
  color: var(--gc-text-3);
  border: 1px solid var(--gc-line);
}
.cov.on {
  color: var(--gc-accent-text);
  border-color: var(--gc-accent-weak-strong);
  background: var(--gc-accent-weak);
}
.covered-label {
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  line-height: var(--gc-lh-tag);
}
/* 已执行记录：不单独滚动，跟着 .queue-pane 一起滚，避免两条滚动条 */
.log-list {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: var(--gc-s1);
}
.log-row {
  display: flex;
  align-items: flex-start;
  gap: var(--gc-s1);
  padding: var(--gc-s1);
  border-radius: var(--gc-r-tag);
  background: var(--gc-overlay);
}
.l-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.l-time {
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  flex: none;
}
.l-label {
  color: var(--gc-text);
  font-size: var(--gc-fs-meta);
}
.l-cmd {
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.l-detail {
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
}
/* 日志行尾的撤掉按钮：只出现在来自连线的行上 */
.log-x {
  margin-left: auto;
  flex: none;
  align-self: center;
  width: 16px;
  height: 16px;
  display: grid;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--gc-text-3);
  font: inherit;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}
.log-x:hover {
  color: var(--gc-red);
  background: var(--gc-red-weak);
}
.log-empty {
  font-size: var(--gc-fs-meta);
  color: var(--gc-text-3);
  line-height: 1.6;
  padding: 6px 2px;
}
.note-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border: 1px solid var(--gc-line);
  border-radius: 6px;
  background: var(--gc-card);
  min-height: 32px;
}
.note-idle {
  color: var(--gc-text-3);
  font-size: var(--gc-fs-meta);
}
.note-keys {
  flex: none;
  color: var(--gc-text-3);
  font-size: var(--gc-fs-micro);
  white-space: nowrap;
}
.spacer {
  flex: 1;
}
</style>
