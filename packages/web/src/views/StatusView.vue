<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import * as api from '@/api/client';
import { useReposStore } from '@/stores/repos';
import { useMergeSessionStore } from '@/stores/mergeSession';
import { useToolAction } from '@/composables/useToolAction';
import { useRevision } from '@/composables/revision';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import CommitHistory from '@/components/CommitHistory.vue';
import BranchTreeSelect from '@/components/BranchTreeSelect.vue';
import ConflictResolvePanel from '@/components/ConflictResolvePanel.vue';
import { useBranchesStore } from '@/stores/branches';
import type { BranchTreeNode } from '@/utils/branchTree';
import { buildChangeTree, treeFilePaths, type ChangeTreeNode } from '@/utils/changeTree';
import type {
  BackupList,
  BranchInfo,
  DiffResult,
  FileStatus,
  ReflogEntry,
  RepoStatus,
  StashInfo,
  ToolExecResult,
  WorktreeInfo,
  WorkspaceConflicts
} from '@/api/types';

const DiffViewer = defineAsyncComponent(() => import('@/components/DiffViewer.vue'));

const repos = useReposStore();
const branchStore = useBranchesStore();
const mergeSession = useMergeSessionStore();
const router = useRouter();
const { revision } = useRevision();
const repoId = (): number | null => repos.currentId;

const status = ref<RepoStatus | null>(null);
const stashes = ref<StashInfo[]>([]);
const worktrees = ref<WorktreeInfo[]>([]);
const loading = ref(false);
const loadError = ref('');
const contentMode = ref<'workspace' | 'history'>('workspace');
const historyPanel = ref<{ refresh: () => Promise<void>; loading: boolean } | null>(null);
const workspaceConflicts = ref<WorkspaceConflicts | null>(null);
const workspacePanel = ref<{ buildFiles: () => Array<{ path: string; resolvedContent: string }> } | null>(null);
const backups = ref<BackupList>({ branches: [], stashes: [] });
const reflog = ref<ReflogEntry[]>([]);
const historyTab = ref<'stash' | 'backup' | 'reflog' | 'worktree'>('stash');
const branchMenu = reactive<{ visible: boolean; x: number; y: number; node: BranchTreeNode | null }>({
  visible: false,
  x: 0,
  y: 0,
  node: null
});

/** 右侧差异监视器（点文件 / Stash「差异」写入这里，不再开抽屉） */
const monitor = reactive<{
  path: string;
  title: string;
  diff: DiffResult | null;
  patch: string;
  loading: boolean;
}>({
  path: '',
  title: '',
  diff: null,
  patch: '',
  loading: false
});

function resetMonitor(): void {
  monitor.path = '';
  monitor.title = '';
  monitor.diff = null;
  monitor.patch = '';
  monitor.loading = false;
}

/** 参数录入对话框 */
const commitVisible = ref(false);
const commitMessage = ref('');
const branchVisible = ref(false);
const branchName = ref('');
const branchStart = ref('');
const stashVisible = ref(false);
const stashMessage = ref('');
const stashIncludeUntracked = ref(false);
const worktreeVisible = ref(false);
const worktreePath = ref('');
const worktreeBranch = ref('');
const worktreeStart = ref('');
const resetVisible = ref(false);
const resetTarget = ref('');
const checkoutAsVisible = ref(false);
const checkoutStart = ref('');
const checkoutLocalName = ref('');
const mergeVisible = ref(false);
const mergeBranch = ref('');
const tagVisible = ref(false);
const tagName = ref('');
const tagMessage = ref('');
const rebaseVisible = ref(false);
const rebaseOnto = ref('');

/** 更改文件勾选集合：既用于行内选择，也作为 stash 的选择文件来源 */
const checkedFiles = reactive<Set<string>>(new Set());
const checkedCount = computed(() => checkedFiles.size);

const activeTab = ref<'staged' | 'changes' | 'conflicted'>('changes');

const { confirmVisible, pending, canRun, previewAndConfirm, executeConfirmed, cancel } = useToolAction(repoId);

const currentPath = computed(() => repos.current?.path ?? '');
const currentBranch = computed(() => status.value?.currentShort ?? status.value?.current ?? '');
const ahead = computed(() => status.value?.ahead ?? 0);
const behind = computed(() => status.value?.behind ?? 0);
const branchPanes = computed(() => branchStore.panes);

/* 分支搜索：按名称过滤树（保留命中节点的祖先链） */
const branchQuery = ref('');
interface BranchNodeLike {
  label?: string;
  fullName?: string;
  branch?: unknown;
  children?: BranchNodeLike[];
}
function filterTree(nodes: BranchNodeLike[], q: string): BranchNodeLike[] {
  const out: BranchNodeLike[] = [];
  for (const n of nodes) {
    const hit = `${n.label ?? ''} ${n.fullName ?? ''}`.toLowerCase().includes(q);
    const kids = n.children ? filterTree(n.children, q) : [];
    if (hit) out.push(n);
    else if (kids.length) out.push({ ...n, children: kids });
  }
  return out;
}
const filteredPanes = computed(() => {
  const q = branchQuery.value.trim().toLowerCase();
  if (!q) return branchPanes.value;
  return branchPanes.value.map((p) => ({ ...p, tree: filterTree(p.tree as BranchNodeLike[], q) }));
});

/* 「更多」菜单命令 */
function onMoreCommand(cmd: string | number | object): void {
  const c = String(cmd);
  if (c === 'fetch') fetchRemote();
  else if (c === 'merge') mergeVisible.value = true;
  else if (c === 'tag') tagVisible.value = true;
  else if (c === 'unstage') unstageAll();
  else if (c === 'reset') resetVisible.value = true;
  else if (c === 'clean') void run('git_clean');
  else if (c === 'rebase') rebaseVisible.value = true;
  else if (c === 'push-force') void run('git_push_force');
  else if (c === 'refresh') void refresh();
}
/** 各标签页文件列表（untracked 转成 FileStatus 统一渲染） */
const tabLists = computed(() => {
  const s = status.value;
  if (!s) {
    return {
      unstaged: [] as FileStatus[],
      staged: [] as FileStatus[],
      untracked: [] as FileStatus[],
      all: [] as FileStatus[],
      changes: [] as FileStatus[],
      conflicted: [] as FileStatus[]
    };
  }
  const untracked: FileStatus[] = s.untracked.map((p) => ({
    path: p,
    status: '??',
    indexStatus: '?',
    workTreeStatus: '?',
    staged: false,
    untracked: true,
    conflicted: false
  }));
  const merged: FileStatus[] = [...s.staged, ...s.unstaged, ...untracked];
  const seen = new Set<string>();
  const all = merged.filter((f) => {
    if (seen.has(f.path)) return false;
    seen.add(f.path);
    return f.path !== '';
  });
  // 更改 = 未暂存 + 未跟踪；冲突单列
  const changes = [...s.unstaged, ...untracked];
  const conflicted = all.filter((f) => f.conflicted);
  return { unstaged: s.unstaged, staged: s.staged, untracked, all, changes, conflicted };
});

const tabs = computed(() => [
  { key: 'staged' as const, label: '暂存', hint: '已 git add，未提交', count: tabLists.value.staged.length },
  { key: 'changes' as const, label: '更改', hint: '已修改或未跟踪，未 git add', count: tabLists.value.changes.length },
  { key: 'conflicted' as const, label: '冲突', hint: '冲突未解决', count: tabLists.value.conflicted.length }
]);

const activeList = computed<FileStatus[]>(() => tabLists.value[activeTab.value] ?? []);
const totalFiles = computed(() => tabLists.value.all.length);

function syncText(b?: BranchInfo): string {
  if (!b || b.remote || !b.upstream) return '';
  const parts: string[] = [];
  if ((b.ahead ?? 0) > 0) parts.push(`↑${b.ahead}`);
  if ((b.behind ?? 0) > 0) parts.push(`↓${b.behind}`);
  return parts.join(' ');
}

async function loadStatus(): Promise<void> {
  const id = repoId();
  if (id === null) return;
  loading.value = true;
  loadError.value = '';
  try {
    status.value = await api.getStatus(id);
    await loadWorkspaceConflicts();
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : String(err);
    status.value = null;
  } finally {
    loading.value = false;
  }
}

async function loadBranches(): Promise<void> {
  await branchStore.load();
}

async function loadStashes(): Promise<void> {
  const id = repoId();
  if (id === null) return;
  try {
    stashes.value = await api.listStashes(id);
  } catch {
    /* stash 列表失败不阻塞状态页 */
  }
}

async function loadWorktrees(): Promise<void> {
  const id = repoId();
  if (id === null) return;
  try {
    const { worktrees: rows } = await api.listWorktrees(id);
    worktrees.value = rows;
  } catch {
    worktrees.value = [];
  }
}

async function loadWorkspaceConflicts(): Promise<void> {
  const id = repoId();
  const op = status.value?.operation;
  if (id === null || !op || op === 'none') {
    workspaceConflicts.value = null;
    return;
  }
  try {
    workspaceConflicts.value = await api.getWorkspaceConflicts(id);
  } catch {
    workspaceConflicts.value = null;
  }
}

function goMergePreview(into: string, from: string): void {
  mergeSession.pairInto = into;
  mergeSession.pairFrom = from;
  mergeSession.mode = 'pair';
  void router.push('/merge');
}

async function loadBackupsAndReflog(): Promise<void> {
  const id = repoId();
  if (id === null) return;
  try {
    const [b, r] = await Promise.all([api.listBackups(id), api.getReflog(id, 40)]);
    backups.value = b;
    reflog.value = r;
  } catch {
    /* 备份/reflog 失败不阻塞状态页 */
  }
}

async function refresh(): Promise<void> {
  if (contentMode.value === 'history') {
    await Promise.all([loadStatus(), loadBranches(), historyPanel.value?.refresh() ?? Promise.resolve()]);
    return;
  }
  await Promise.all([loadStatus(), loadBranches(), loadStashes(), loadWorktrees(), loadBackupsAndReflog()]);
}

/** 通用写流程：dry-run 预览 → ConfirmDialog → 真实执行 → 刷新 */
async function run(tool: string, params: Record<string, unknown> = {}): Promise<void> {
  await previewAndConfirm(tool, params);
}

async function onConfirmed(backupBranch?: boolean): Promise<void> {
  const tool = pending.value?.tool;
  const res = await executeConfirmed(backupBranch);
  const conflict = res?.error?.code === 'CHERRY_PICK_CONFLICT';
  if (res?.success || conflict) await refresh();
  if (tool === 'git_cherry_pick' && status.value?.operation === 'cherry-pick') {
    contentMode.value = 'workspace';
  }
}

/** 文件行内操作 */
function stageFile(f: FileStatus): void {
  void run('git_add', { paths: [f.path] });
}
function unstageFile(f: FileStatus): void {
  void run('git_unstage', { paths: [f.path] });
}
function rowAction(f: FileStatus): void {
  if (f.staged) unstageFile(f);
  else stageFile(f);
}
function stageAll(): void {
  void run('git_add', {});
}
function unstageAll(): void {
  const all = status.value?.staged.map((f) => f.path) ?? [];
  if (all.length === 0) {
    ElMessage.info('没有已暂存的文件');
    return;
  }
  void run('git_unstage', { paths: all });
}

function fillMonitor(opts: { path: string; title: string }): void {
  monitor.path = opts.path;
  monitor.title = opts.title;
  monitor.diff = null;
  monitor.patch = '';
  monitor.loading = true;
}

/** 查看单个文件差异（右侧监视器） */
async function showDiff(f: FileStatus): Promise<void> {
  const id = repoId();
  if (id === null) return;
  fillMonitor({
    path: f.path,
    title: `${f.path}（${f.staged ? '已 git add' : '工作区修改'}）`
  });
  try {
    monitor.diff = await api.getDiff(id, { path: f.path, staged: f.staged });
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : String(err));
    monitor.path = '';
    monitor.title = '';
  } finally {
    monitor.loading = false;
  }
}

/** 查看一条 stash 的差异（只读工具，直接执行） */
async function showStashDiff(s: StashInfo): Promise<void> {
  const id = repoId();
  if (id === null) return;
  fillMonitor({ path: s.ref, title: `${s.ref} · ${s.message || '（无说明）'}` });
  try {
    const exec: ToolExecResult = await api.runTool(id, 'git_stash_show', { index: s.index });
    if (exec.success) {
      const r = (exec.result as { patch?: string } | undefined) ?? {};
      monitor.patch = r.patch ?? '';
    } else {
      ElMessage.error(exec.error?.message ?? '查看差异失败');
      monitor.path = '';
      monitor.title = '';
    }
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : String(err));
    monitor.path = '';
    monitor.title = '';
  } finally {
    monitor.loading = false;
  }
}

/** 勾选交互 */
function toggleChecked(p: string): void {
  if (checkedFiles.has(p)) checkedFiles.delete(p);
  else checkedFiles.add(p);
}
function isChecked(p: string): boolean {
  return checkedFiles.has(p);
}
function clearChecked(): void {
  checkedFiles.clear();
}
function checkAllCurrentTab(): void {
  for (const f of activeList.value) checkedFiles.add(f.path);
}

function folderChecked(node: ChangeTreeNode): boolean {
  const paths = treeFilePaths(node);
  return paths.length > 0 && paths.every((p) => checkedFiles.has(p));
}

function folderIndeterminate(node: ChangeTreeNode): boolean {
  const paths = treeFilePaths(node);
  const n = paths.filter((p) => checkedFiles.has(p)).length;
  return n > 0 && n < paths.length;
}

function toggleFolder(node: ChangeTreeNode): void {
  const paths = treeFilePaths(node);
  if (paths.every((p) => checkedFiles.has(p))) {
    for (const p of paths) checkedFiles.delete(p);
  } else {
    for (const p of paths) checkedFiles.add(p);
  }
}
/** stash 可选文件：未暂存 + 未跟踪 */
const stashCandidates = computed<string[]>(() => {
  const s = status.value;
  if (!s) return [];
  const seen = new Set<string>();
  return [...s.unstaged.map((f) => f.path), ...s.untracked].filter((p) => {
    if (seen.has(p)) return false;
    seen.add(p);
    return p !== '';
  });
});

function openStashDialog(): void {
  stashVisible.value = true;
}
function confirmStash(): void {
  const candidates = stashCandidates.value;
  const selected = [...checkedFiles].filter((p) => candidates.includes(p));
  const hasUntracked = selected.some((p) => status.value?.untracked.includes(p) ?? false);
  const params: Record<string, unknown> = {};
  if (stashMessage.value.trim()) params.message = stashMessage.value.trim();
  if (selected.length) params.paths = selected;
  if (stashIncludeUntracked.value || hasUntracked) params.includeUntracked = true;
  stashVisible.value = false;
  checkedFiles.clear();
  void run('git_stash', params);
}

/** stash 行内操作 */
function applyStash(s: StashInfo): void {
  void run('git_stash_apply', { index: s.index });
}
function popStash(s: StashInfo): void {
  void run('git_stash_pop', { index: s.index });
}
function dropStash(s: StashInfo): void {
  ElMessageBox.confirm(`确定删除 ${s.ref} 吗？删除后不可直接恢复。`, '删除 stash', {
    type: 'warning',
    confirmButtonText: '继续',
    cancelButtonText: '取消',
    closeOnClickModal: false
  })
    .then(() => void run('git_stash_drop', { index: s.index }))
    .catch(() => undefined);
}

function openWorktreeDialog(): void {
  worktreePath.value = '';
  worktreeBranch.value = '';
  worktreeStart.value = '';
  worktreeVisible.value = true;
}

function confirmAddWorktree(): void {
  const dest = worktreePath.value.trim();
  if (!dest) {
    ElMessage.warning('请填写 worktree 绝对路径');
    return;
  }
  const params: Record<string, unknown> = { path: dest };
  if (worktreeBranch.value.trim()) params.branch = worktreeBranch.value.trim();
  if (worktreeStart.value.trim()) params.startPoint = worktreeStart.value.trim();
  worktreeVisible.value = false;
  void run('git_worktree_add', params);
}

function removeWorktree(w: WorktreeInfo): void {
  if (w.isMain) {
    ElMessage.warning('不能移除主工作区');
    return;
  }
  ElMessageBox.confirm(
    `确定移除 worktree ${w.path}？不会删除主仓库。不要在 linked worktree 里当第二套工作区做 merge。`,
    '移除 worktree',
    { type: 'warning', confirmButtonText: '继续', cancelButtonText: '取消', closeOnClickModal: false }
  )
    .then(() => void run('git_worktree_remove', { path: w.path }))
    .catch(() => undefined);
}

/** 分支树节点操作 */
function checkoutNode(n: BranchTreeNode): void {
  if (n.branch) void run('git_checkout', { branch: n.branch.name });
}
function onBranchDblclick(n: BranchTreeNode): void {
  if (!n.branch || n.branch.current) return;
  if (n.branch.remote) openCheckoutAs(n);
  else checkoutNode(n);
}
function defaultLocalName(remoteName: string): string {
  const slash = remoteName.indexOf('/');
  return slash === -1 ? remoteName : remoteName.slice(slash + 1);
}
function openCheckoutAs(n: BranchTreeNode): void {
  if (!n.branch?.remote) return;
  checkoutStart.value = n.branch.name;
  checkoutLocalName.value = defaultLocalName(n.branch.name);
  checkoutAsVisible.value = true;
}
function confirmCheckoutAs(): void {
  const name = checkoutLocalName.value.trim();
  const start = checkoutStart.value;
  if (!name || !start) {
    ElMessage.warning('请输入本地分支名');
    return;
  }
  checkoutAsVisible.value = false;
  void run('git_checkout', { branch: start, newBranch: name });
}
function mergeNode(n: BranchTreeNode): void {
  if (!n.branch || n.branch.current) return;
  void run('git_merge', { branch: n.branch.name });
}
function pull(): void {
  void run('git_pull');
}
function fetchRemote(): void {
  void run('git_fetch');
}
function push(): void {
  void run('git_push');
}

function workspaceContinue(): void {
  const op = status.value?.operation;
  if (op !== 'merge' && op !== 'rebase' && op !== 'cherry-pick') return;
  const files = workspacePanel.value?.buildFiles() ?? [];
  const tool =
    op === 'merge' ? 'git_merge_continue' : op === 'rebase' ? 'git_rebase_continue' : 'git_cherry_pick_continue';
  void run(tool, files.length ? { files } : {});
}

function workspaceAbort(): void {
  const op = status.value?.operation;
  if (op !== 'merge' && op !== 'rebase' && op !== 'cherry-pick') return;
  const tool = op === 'merge' ? 'git_merge_abort' : op === 'rebase' ? 'git_rebase_abort' : 'git_cherry_pick_abort';
  void run(tool);
}

function cherryPickCommit(hash: string): void {
  void run('git_cherry_pick', { commit: hash });
}

function operationTitle(op: string): string {
  if (op === 'merge') return '工作区 merge 进行中';
  if (op === 'rebase') return '工作区 rebase 进行中';
  return '工作区 cherry-pick 进行中';
}
function onBranchCommand(cmd: string | number | object, n: BranchTreeNode): void {
  const c = String(cmd);
  if (c === 'pull') pull();
  else if (c === 'push') push();
  else if (c === 'fetch') fetchBranch(n);
  else if (c === 'checkout') checkoutNode(n);
  else if (c === 'checkout-as') openCheckoutAs(n);
  else if (c === 'merge') mergeNode(n);
  else if (c === 'delete') deleteBranch(n, false);
  else if (c === 'delete-force') deleteBranch(n, true);
}

/**
 * 右键节点 → 抓取它的远程。
 * `git_fetch` 只吃远程名（`git fetch --prune --no-tags <remote>`），不带分支：
 * 远程节点取名字的第一段（origin/feature/x → origin）；本地节点优先用 upstream 的第一段。
 * 都没有可识别的远程时，退回默认 origin。
 */
function fetchBranch(n: BranchTreeNode): void {
  const b = n.branch;
  if (!b) return;
  const fromRemoteBranch = b.remote ? b.name.split('/')[0] : '';
  const fromUpstream = (b.upstream ?? '').split('/')[0];
  const remote = fromRemoteBranch || fromUpstream || 'origin';
  void run('git_fetch', { remote });
}

const branchMenuCanDelete = computed(() =>
  Boolean(branchMenu.node?.branch && !branchMenu.node.branch.current && !branchMenu.node.remote)
);
let branchMenuOpenedAt = 0;

function closeBranchMenu(): void {
  branchMenu.visible = false;
  branchMenu.node = null;
}

function openBranchMenu(ev: MouseEvent, n: BranchTreeNode): void {
  ev.preventDefault();
  ev.stopPropagation();
  const w = 168;
  const items = n.branch?.current ? 3 : n.remote ? 3 : 5;
  const h = items * 32 + 8;
  let x = ev.clientX;
  let y = ev.clientY;
  if (x + w > window.innerWidth) x = Math.max(4, window.innerWidth - w - 4);
  if (y + h > window.innerHeight) y = Math.max(4, window.innerHeight - h - 4);
  branchMenu.node = n;
  branchMenu.x = x;
  branchMenu.y = y;
  branchMenu.visible = true;
  branchMenuOpenedAt = Date.now();
}

function runBranchMenu(cmd: string): void {
  const n = branchMenu.node;
  closeBranchMenu();
  if (n) onBranchCommand(cmd, n);
}

function onWinClick(ev: MouseEvent): void {
  if (!branchMenu.visible || ev.button !== 0) return;
  if (Date.now() - branchMenuOpenedAt < 80) return;
  const el = ev.target;
  if (el instanceof Element && el.closest('.gc-branch-menu')) return;
  closeBranchMenu();
}

function onWinContext(ev: MouseEvent): void {
  if (!branchMenu.visible) return;
  const el = ev.target;
  if (el instanceof Element && el.closest('.branch-node')) return;
  closeBranchMenu();
}
function deleteBranch(n: BranchTreeNode, force: boolean): void {
  if (!n.branch || n.branch.current || n.remote) return;
  const name = n.branch.name;
  if (force) {
    ElMessageBox.confirm(`强制删除本地分支 ${name}？（不检查是否已合并；高风险，执行前会备份）`, '强制删除分支', {
      type: 'warning',
      confirmButtonText: '继续',
      cancelButtonText: '取消',
      closeOnClickModal: false
    })
      .then(() => void run('git_branch_delete_force', { name }))
      .catch(() => undefined);
    return;
  }
  void run('git_branch_delete', { name });
}
function checkoutBackup(name: string): void {
  void run('git_checkout', { branch: name });
}
function applyBackupStash(ref: string): void {
  const m = /stash@\{(\d+)\}/.exec(ref);
  if (!m) return;
  void run('git_stash_apply', { index: Number(m[1]) });
}
function checkoutReflog(hash: string): void {
  void run('git_checkout', { branch: hash });
}

/** 参数对话框确认 */
function confirmCommit(): void {
  const msg = commitMessage.value.trim();
  if (!msg) {
    ElMessage.warning('请输入提交信息');
    return;
  }
  commitVisible.value = false;
  void run('git_commit', { message: msg });
}
function confirmCreateBranch(): void {
  const name = branchName.value.trim();
  if (!name) {
    ElMessage.warning('请输入分支名');
    return;
  }
  branchVisible.value = false;
  void run('git_branch_create', branchStart.value.trim() ? { name, startPoint: branchStart.value.trim() } : { name });
}
function confirmReset(): void {
  const target = resetTarget.value.trim() || 'HEAD';
  resetVisible.value = false;
  resetTarget.value = '';
  void run('git_reset_hard', { target });
}
function confirmWorkspaceMerge(): void {
  const branch = mergeBranch.value.trim();
  if (!branch) {
    ElMessage.warning('请选择要合入当前分支的来源');
    return;
  }
  mergeVisible.value = false;
  void run('git_merge', { branch });
}
function confirmTag(): void {
  const name = tagName.value.trim();
  if (!name) {
    ElMessage.warning('请输入标签名');
    return;
  }
  tagVisible.value = false;
  const message = tagMessage.value.trim();
  void run('git_tag_create', message ? { name, message } : { name });
  tagName.value = '';
  tagMessage.value = '';
}
function confirmRebase(): void {
  const branch = rebaseOnto.value.trim();
  if (!branch) {
    ElMessage.warning('请选择变基目标');
    return;
  }
  rebaseVisible.value = false;
  void run('git_rebase', { branch });
}

function statusLetter(f: FileStatus): string {
  if (f.untracked) return '?';
  return f.staged ? f.indexStatus || 'M' : f.workTreeStatus || 'M';
}
function statusClass(f: FileStatus): string {
  if (f.untracked) return 'new';
  if (f.conflicted) return 'conflict';
  return f.staged ? 'add' : 'mod';
}
function formatDate(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}
function firstLine(msg: string): string {
  return msg.split('\n')[0] ?? '';
}

watch(repoId, () => {
  resetMonitor();
  checkedFiles.clear();
  closeBranchMenu();
  void refresh();
});
watch(revision, () => {
  void refresh();
});
watch(contentMode, () => {
  closeBranchMenu();
});

onMounted(() => {
  void refresh();
  window.addEventListener('click', onWinClick, true);
  window.addEventListener('contextmenu', onWinContext, true);
  window.addEventListener('scroll', closeBranchMenu, true);
});
onUnmounted(() => {
  window.removeEventListener('click', onWinClick, true);
  window.removeEventListener('contextmenu', onWinContext, true);
  window.removeEventListener('scroll', closeBranchMenu, true);
});
</script>

<template>
  <div class="page status-page">
    <!-- 工具栏：模式 + 分支信息 + 主操作（其余收进「更多」） -->
    <div class="st-toolbar">
      <el-radio-group v-model="contentMode" size="small">
        <el-radio-button value="workspace">工作区</el-radio-button>
        <el-radio-button value="history">历史</el-radio-button>
      </el-radio-group>
      <span class="st-branch">
        <GcIcon name="branch" :size="12" />
        {{ currentBranch || '—' }}
        <span v-if="status?.tracking" class="st-track mono">{{ status.tracking }}</span>
        <span v-if="ahead" class="st-sync up">↑{{ ahead }}</span>
        <span v-if="behind" class="st-sync down">↓{{ behind }}</span>
      </span>
      <span v-if="status" class="st-dirty" :class="{ clean: status.isClean }">
        {{ status.isClean ? '工作区干净' : `${totalFiles} 处更改` }}
      </span>
      <span class="st-path mono" :title="currentPath">{{ currentPath }}</span>
      <span class="spacer" />
      <template v-if="contentMode === 'workspace'">
        <el-button type="primary" size="small" @click="commitVisible = true">提交 Commit</el-button>
        <el-button size="small" @click="stageAll">暂存全部</el-button>
        <el-badge :value="checkedCount" :hidden="checkedCount === 0" :offset="[2, 4]">
          <el-button size="small" @click="openStashDialog">Stash</el-button>
        </el-badge>
        <el-button size="small" @click="pull">拉取</el-button>
        <el-dropdown trigger="click" @command="onMoreCommand">
          <el-button size="small" aria-label="更多操作"><GcIcon name="more" :size="14" /></el-button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="fetch">Fetch（--prune）</el-dropdown-item>
              <el-dropdown-item command="merge">工作区合并</el-dropdown-item>
              <el-dropdown-item command="tag">打标签</el-dropdown-item>
              <el-dropdown-item command="unstage" :disabled="(status?.staged.length ?? 0) === 0"
                >取消暂存全部</el-dropdown-item
              >
              <el-dropdown-item command="reset" divided>硬重置</el-dropdown-item>
              <el-dropdown-item command="clean">清理未跟踪</el-dropdown-item>
              <el-dropdown-item command="rebase">变基</el-dropdown-item>
              <el-dropdown-item command="push-force">强制推送</el-dropdown-item>
              <el-dropdown-item command="refresh" divided>刷新</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </template>
    </div>

    <el-alert v-if="loadError" :title="loadError" type="error" :closable="false" show-icon class="mb" />
    <div v-if="!canRun" class="empty-tip">请先在工作台打开仓库</div>

    <div v-else class="status-layout">
      <!-- 左：分支树 -->
      <el-card
        v-if="contentMode === 'workspace'"
        shadow="never"
        class="branch-panel gc-card gc-card-fill gc-card-fill--tight"
      >
        <div class="panel-top">
          <el-input v-model="branchQuery" size="small" clearable placeholder="搜索分支">
            <template #prefix><GcIcon name="search" :size="12" /></template>
          </el-input>
        </div>
        <div class="group-head">
          <b>分支</b>
          <span class="spacer" />
          <button type="button" class="icon-btn" title="新建分支" @click="branchVisible = true">
            <GcIcon name="plus" :size="12" />
          </button>
          <button type="button" class="icon-btn" title="刷新" @click="loadBranches">
            <GcIcon name="refresh" :size="12" />
          </button>
        </div>
        <div class="tree-scroll">
          <template v-for="pane in filteredPanes" :key="pane.key">
            <div class="group-label">{{ pane.title }}</div>
            <el-tree
              v-if="pane.tree.length"
              :data="pane.tree"
              :props="{ label: 'label', children: 'children' }"
              node-key="key"
              default-expand-all
              :indent="14"
              class="branch-tree gc-tree gc-tree-compact"
            >
              <template #default="{ data }">
                <span v-if="!data.branch" class="tree-dir" :title="data.fullName || data.label">{{ data.label }}</span>
                <div
                  v-else
                  class="branch-node"
                  :class="{ current: data.branch?.current, remote: data.remote }"
                  :title="`${data.fullName}（右键操作）`"
                  @dblclick="onBranchDblclick(data)"
                  @contextmenu="openBranchMenu($event, data)"
                >
                  <span class="node-name">{{ data.label }}</span>
                  <span
                    v-if="!data.remote"
                    class="node-sync"
                    :class="{ clean: !syncText(data.branch) && data.branch?.upstream }"
                    >{{ syncText(data.branch) }}</span
                  >
                </div>
              </template>
            </el-tree>
            <div v-else class="pane-empty">暂无分支</div>
          </template>
          <el-empty v-if="branchPanes.length === 0" description="暂无分支" :image-size="60" />
        </div>
      </el-card>

      <!-- 右：工作区 / 分支图 / 提交 -->
      <div class="status-content">
        <div v-if="contentMode === 'history'" class="history-pane">
          <CommitHistory
            ref="historyPanel"
            :operation="status?.operation ?? 'none'"
            @pick="cherryPickCommit"
            @merge-preview="goMergePreview"
          />
        </div>

        <template v-else>
          <!-- 工具栏 -->
          <el-alert
            v-if="status?.operation && status.operation !== 'none'"
            :title="operationTitle(status.operation)"
            :description="
              (status.conflicted.length ? `还有 ${status.conflicted.length} 个冲突文件。` : '冲突已处理，可以继续。') +
              ' 选边写回当前工作区后点继续；或中止这次操作。不是底栏「合并」的 merge-tree 预演。'
            "
            type="error"
            :closable="false"
            show-icon
            class="mb"
          >
            <template #default>
              <div class="ws-conflict-actions">
                <el-button type="primary" size="small" @click="workspaceContinue">完成选边并继续</el-button>
                <el-button type="danger" plain size="small" @click="workspaceAbort">中止</el-button>
              </div>
            </template>
          </el-alert>
          <el-alert
            v-else-if="status?.conflicted.length"
            title="存在合并冲突，请先解决冲突（修改文件后重新 git add 并提交）"
            type="error"
            :closable="false"
            show-icon
            class="mb"
          />

          <ConflictResolvePanel
            v-if="workspaceConflicts && workspaceConflicts.operation !== 'none' && workspaceConflicts.files.length"
            ref="workspacePanel"
            :files="workspaceConflicts.files"
            :repo-id="repoId()"
            :into="workspaceConflicts.into"
            :from="workspaceConflicts.from"
            :left-label="workspaceConflicts.oursLabel"
            :right-label="workspaceConflicts.theirsLabel"
            class="mb"
          />

          <div class="workspace-body">
            <!-- 更改文件 -->
            <el-card shadow="never" class="changes-card gc-card gc-card-fill gc-card-fill--flush">
              <template #header>
                <div class="group-head">
                  <b>更改</b>
                  <span class="card-count">{{ totalFiles }}</span>
                  <span class="spacer" />
                  <div class="card-actions gc-gap-btns">
                    <el-tag v-if="checkedCount" size="small" type="primary" effect="plain"
                      >已选 {{ checkedCount }}</el-tag
                    >
                    <el-button size="small" text @click="checkAllCurrentTab">全选本组</el-button>
                    <button type="button" class="icon-btn" title="全部暂存" @click="stageAll">
                      <GcIcon name="plus" :size="12" />
                    </button>
                    <el-button v-if="checkedCount" size="small" text type="danger" @click="clearChecked"
                      >清除选择</el-button
                    >
                  </div>
                </div>
              </template>
              <div class="ctabs">
                <button
                  v-for="t in tabs"
                  :key="t.key"
                  type="button"
                  :class="{ on: activeTab === t.key }"
                  @click="activeTab = t.key"
                >
                  {{ t.label }}<span class="n">{{ t.count }}</span>
                </button>
              </div>
              <div class="chg-list">
                <div v-if="!activeList.length" class="file-empty">
                  <span>没有{{ tabs.find((t) => t.key === activeTab)?.label }}的文件</span>
                  <span class="file-empty-hint">「{{ tabs.find((t) => t.key === activeTab)?.hint }}」</span>
                </div>
                <div
                  v-for="f in activeList"
                  :key="f.path"
                  class="chg-row"
                  :class="{ on: monitor.path === f.path }"
                  @click="showDiff(f)"
                >
                  <el-checkbox :model-value="isChecked(f.path)" @click.stop @change="toggleChecked(f.path)" />
                  <span class="file-status" :class="statusClass(f)">{{ statusLetter(f) }}</span>
                  <span class="file-path mono" :title="f.path">{{ f.path }}</span>
                  <el-button v-if="f.conflicted" size="small" text type="warning" @click.stop="stageFile(f)"
                    >标记已解决(git add)</el-button
                  >
                  <el-button
                    v-else
                    size="small"
                    text
                    :type="f.staged ? 'warning' : 'success'"
                    @click.stop="rowAction(f)"
                  >
                    {{ f.staged ? '取消暂存' : '暂存' }}
                  </el-button>
                </div>
              </div>
            </el-card>

            <div class="right-stack">
              <el-card shadow="never" class="monitor-card gc-card gc-card-fill gc-card-fill--flush">
                <template #header>
                  <div v-if="monitor.title" class="file-head">
                    <GcIcon name="file" :size="12" />
                    <span class="fp mono">{{ monitor.title }}</span>
                    <span class="chip amber sm">MODIFIED</span>
                    <span class="spacer" />
                    <span v-if="monitor.diff" class="monitor-stat">
                      <span class="add">+{{ monitor.diff.insertions }}</span>
                      <span class="del">-{{ monitor.diff.deletions }}</span>
                      <span v-if="monitor.diff.truncated" class="warn">（已截断）</span>
                    </span>
                  </div>
                  <div v-else class="group-head">
                    <b>差异监视器</b>
                  </div>
                </template>
                <div v-loading="monitor.loading" class="monitor-body">
                  <DiffViewer v-if="monitor.diff?.rawPatch" :patch="monitor.diff.rawPatch" />
                  <DiffViewer v-else-if="monitor.patch" :patch="monitor.patch" />
                  <p v-else-if="monitor.diff" class="file-empty">无差异</p>
                  <p v-else class="file-empty">点文件看红绿差异。Stash 的「差异」也会显示在这里。</p>
                </div>
              </el-card>

              <el-card shadow="never" class="history-card gc-card gc-card-fill gc-card-fill--flush">
                <template #header>
                  <div class="group-head">
                    <b>记录 Records</b>
                    <div class="card-actions gc-gap-btns">
                      <el-button size="small" text @click="openWorktreeDialog">添加 worktree</el-button>
                      <el-button
                        size="small"
                        text
                        @click="
                          loadStashes();
                          loadWorktrees();
                          loadBackupsAndReflog();
                        "
                        >刷新</el-button
                      >
                    </div>
                  </div>
                </template>
                <el-tabs v-model="historyTab" class="history-tabs gc-tabs-fill">
                  <el-tab-pane name="stash">
                    <template #label>Stash（{{ stashes.length }}）</template>
                    <div v-if="stashes.length === 0" class="file-empty">没有暂存的更改</div>
                    <div v-else class="stash-list mono">
                      <div v-for="s in stashes" :key="s.ref" class="stash-row" :class="{ on: monitor.path === s.ref }">
                        <div class="stash-main">
                          <span class="stash-ref">{{ s.ref }}</span>
                          <span class="stash-msg" :title="s.message">{{ firstLine(s.message) || '（无说明）' }}</span>
                          <span v-if="s.date" class="stash-date">{{ formatDate(s.date) }}</span>
                        </div>
                        <div class="stash-actions">
                          <el-button size="small" text type="primary" @click="showStashDiff(s)">差异</el-button>
                          <el-button size="small" text type="success" @click="applyStash(s)">应用</el-button>
                          <el-button size="small" text type="warning" @click="popStash(s)">恢复</el-button>
                          <el-button size="small" text type="danger" @click="dropStash(s)">删除</el-button>
                        </div>
                      </div>
                    </div>
                  </el-tab-pane>
                  <el-tab-pane name="backup">
                    <template #label>备份（{{ backups.branches.length + backups.stashes.length }}）</template>
                    <div v-if="!backups.branches.length && !backups.stashes.length" class="file-empty">
                      高危操作前会自动建 backup/pre-op-* 分支；工作区不干净时还会 stash
                    </div>
                    <div v-else class="stash-list mono">
                      <div v-for="b in backups.branches" :key="'b-' + b" class="stash-row">
                        <div class="stash-main">
                          <span class="stash-ref">{{ b }}</span>
                          <span class="stash-msg">检出不会把工作区自动恢复成操作前，也不会执行 reset --hard</span>
                        </div>
                        <div class="stash-actions">
                          <el-button size="small" text type="primary" @click="checkoutBackup(b)">检出</el-button>
                        </div>
                      </div>
                      <div v-for="s in backups.stashes" :key="'s-' + s" class="stash-row">
                        <div class="stash-main">
                          <span class="stash-ref">{{ s }}</span>
                          <span class="stash-msg">应用不会重置当前分支</span>
                        </div>
                        <div class="stash-actions">
                          <el-button size="small" text type="success" @click="applyBackupStash(s)">应用</el-button>
                        </div>
                      </div>
                    </div>
                  </el-tab-pane>
                  <el-tab-pane name="worktree">
                    <template #label>Worktree（{{ worktrees.length }}）</template>
                    <div v-if="worktrees.length === 0" class="file-empty">
                      没有 worktree。可点记录卡片上的「添加 worktree」。
                    </div>
                    <div v-else class="stash-list mono">
                      <div v-for="w in worktrees" :key="w.path" class="stash-row">
                        <div class="stash-main">
                          <span class="stash-ref">{{
                            w.isMain ? '主区' : w.detached ? 'detached' : w.branch || 'worktree'
                          }}</span>
                          <span class="stash-msg" :title="w.path">{{ w.path }}</span>
                          <span v-if="w.head" class="stash-date">{{ w.head.slice(0, 7) }}</span>
                        </div>
                        <div class="stash-actions">
                          <el-button v-if="!w.isMain" size="small" text type="danger" @click="removeWorktree(w)">
                            移除
                          </el-button>
                        </div>
                      </div>
                    </div>
                  </el-tab-pane>
                  <el-tab-pane name="reflog">
                    <template #label>Reflog（{{ reflog.length }}）</template>
                    <div v-if="reflog.length === 0" class="file-empty">没有 reflog 记录</div>
                    <div v-else class="stash-list mono">
                      <div v-for="e in reflog" :key="e.selector + e.hash" class="stash-row">
                        <div class="stash-main">
                          <span class="stash-ref">{{ e.hash.slice(0, 7) }}</span>
                          <span class="stash-msg" :title="e.message"
                            >{{ e.selector }} · {{ firstLine(e.message) }}</span
                          >
                          <span v-if="e.date" class="stash-date">{{ formatDate(e.date) }}</span>
                        </div>
                        <div class="stash-actions">
                          <el-button size="small" text type="primary" @click="checkoutReflog(e.hash)">检出</el-button>
                        </div>
                      </div>
                    </div>
                  </el-tab-pane>
                </el-tabs>
              </el-card>
            </div>
          </div>
        </template>
      </div>
    </div>

    <Teleport to="body">
      <ul
        v-if="branchMenu.visible && branchMenu.node"
        class="el-dropdown-menu gc-branch-menu"
        :style="{ left: branchMenu.x + 'px', top: branchMenu.y + 'px' }"
        @click.stop
      >
        <template v-if="branchMenu.node.branch?.current">
          <li class="el-dropdown-menu__item" @click="runBranchMenu('pull')">拉取</li>
          <li class="el-dropdown-menu__item" @click="runBranchMenu('push')">推送</li>
          <li class="el-dropdown-menu__item" @click="runBranchMenu('fetch')">抓取</li>
        </template>
        <template v-else>
          <li v-if="branchMenu.node.remote" class="el-dropdown-menu__item" @click="runBranchMenu('checkout-as')">
            检出为本地分支
          </li>
          <li v-else class="el-dropdown-menu__item" @click="runBranchMenu('checkout')">切换</li>
          <li class="el-dropdown-menu__item" @click="runBranchMenu('merge')">合并到当前分支</li>
          <li class="el-dropdown-menu__item" @click="runBranchMenu('fetch')">抓取</li>
        </template>
        <template v-if="branchMenuCanDelete">
          <li class="el-dropdown-menu__item el-dropdown-menu__item--divided" @click="runBranchMenu('delete')">删除</li>
          <li class="el-dropdown-menu__item gc-danger" @click="runBranchMenu('delete-force')">强制删除</li>
        </template>
      </ul>
    </Teleport>

    <!-- 写操作确认对话框 -->
    <ConfirmDialog
      v-model:visible="confirmVisible"
      :tool="pending?.tool ?? ''"
      :preview="pending?.preview ?? null"
      @confirm="onConfirmed"
      @cancel="cancel"
    />

    <!-- 提交 -->
    <el-dialog
      v-model="commitVisible"
      title="提交 Commit"
      width="520px"
      :close-on-click-modal="false"
      @closed="commitMessage = ''"
    >
      <el-input
        v-model="commitMessage"
        type="textarea"
        :rows="5"
        placeholder="输入提交信息（message）"
        @keydown.ctrl.enter="confirmCommit"
      />
      <template #footer>
        <el-button @click="commitVisible = false">取消</el-button>
        <el-button type="primary" @click="confirmCommit">下一步（dry-run 预览）</el-button>
      </template>
    </el-dialog>

    <!-- 新建分支 -->
    <el-dialog
      v-model="branchVisible"
      title="新建分支"
      width="480px"
      :close-on-click-modal="false"
      @closed="
        branchName = '';
        branchStart = '';
      "
    >
      <el-form label-width="100px">
        <el-form-item label="分支名">
          <el-input v-model="branchName" placeholder="feature/xxx" />
        </el-form-item>
        <el-form-item label="起点（可选）">
          <el-input v-model="branchStart" placeholder="默认当前 HEAD，如 main 或 commit hash" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="branchVisible = false">取消</el-button>
        <el-button type="primary" @click="confirmCreateBranch">下一步（dry-run 预览）</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="worktreeVisible"
      title="添加 worktree"
      width="560px"
      :close-on-click-modal="false"
      @closed="
        worktreePath = '';
        worktreeBranch = '';
        worktreeStart = '';
      "
    >
      <el-alert
        class="stash-tip"
        title="在独立目录检出，不切换主工作区。不要把 linked worktree 当成第二套工作区做 merge。"
        type="info"
        :closable="false"
        show-icon
      />
      <el-form label-width="100px">
        <el-form-item label="绝对路径">
          <el-input v-model="worktreePath" placeholder="例如 D:\work\repo-feat 或 /tmp/repo-feat" />
        </el-form-item>
        <el-form-item label="新分支">
          <el-input v-model="worktreeBranch" placeholder="可选，对应 git worktree add -b" />
        </el-form-item>
        <el-form-item label="起点">
          <el-input v-model="worktreeStart" placeholder="可选，分支或提交，缺省 HEAD" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="worktreeVisible = false">取消</el-button>
        <el-button type="primary" @click="confirmAddWorktree">下一步（dry-run 预览）</el-button>
      </template>
    </el-dialog>

    <!-- stash：说明与未跟踪；文件范围来自左侧更改列表的勾选 -->
    <el-dialog
      v-model="stashVisible"
      title="Stash"
      width="520px"
      :close-on-click-modal="false"
      @closed="
        stashMessage = '';
        stashIncludeUntracked = false;
      "
    >
      <el-alert
        class="stash-tip"
        :title="
          checkedCount
            ? `将暂存左侧已勾选的 ${checkedCount} 个文件。`
            : '左侧未勾选文件，将暂存全部更改。要只暂存一部分，请先在更改列表勾选。'
        "
        type="info"
        :closable="false"
        show-icon
      />
      <el-form label-width="100px">
        <el-form-item label="说明（可选）">
          <el-input v-model="stashMessage" placeholder="留空则使用默认说明（WIP on 分支: 提交）" />
        </el-form-item>
        <el-form-item label="包含未跟踪">
          <el-checkbox v-model="stashIncludeUntracked"
            >包含未跟踪文件（-u）。勾选文件后会自动包含其中的未跟踪文件</el-checkbox
          >
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="stashVisible = false">取消</el-button>
        <el-button type="primary" @click="confirmStash">下一步（dry-run 预览）</el-button>
      </template>
    </el-dialog>

    <!-- 硬重置 -->
    <el-dialog
      v-model="resetVisible"
      title="硬重置（高风险）"
      width="480px"
      :close-on-click-modal="false"
      @closed="resetTarget = ''"
    >
      <el-alert
        title="将丢弃索引与工作区所有更改（不可逆），执行前会自动创建备份"
        type="error"
        :closable="false"
        show-icon
        class="mb"
      />
      <el-input v-model="resetTarget" placeholder="重置目标，默认 HEAD，如 HEAD~1 / commit hash / main" />
      <template #footer>
        <el-button @click="resetVisible = false">取消</el-button>
        <el-button type="danger" @click="confirmReset">下一步（dry-run 预览）</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="checkoutAsVisible"
      title="检出为本地分支"
      width="480px"
      :close-on-click-modal="false"
      @closed="
        checkoutLocalName = '';
        checkoutStart = '';
      "
    >
      <el-alert
        class="mb"
        :title="`从 ${checkoutStart} 新建并检出本地分支，并跟踪该远程。`"
        type="info"
        :closable="false"
        show-icon
      />
      <el-input v-model="checkoutLocalName" placeholder="本地分支名" />
      <template #footer>
        <el-button @click="checkoutAsVisible = false">取消</el-button>
        <el-button type="primary" @click="confirmCheckoutAs">下一步（dry-run 预览）</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="mergeVisible"
      title="工作区合并"
      width="480px"
      :close-on-click-modal="false"
      @closed="mergeBranch = ''"
    >
      <el-alert
        class="mb"
        title="会把所选分支合并进当前检出分支，可能产生冲突。只想预演、不改工作区请用底栏「合并」。"
        type="warning"
        :closable="false"
        show-icon
      />
      <el-form label-width="100px">
        <el-form-item label="来源分支">
          <BranchTreeSelect v-model="mergeBranch" placeholder="选择要合进来的分支" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="mergeVisible = false">取消</el-button>
        <el-button type="primary" @click="confirmWorkspaceMerge">下一步（dry-run 预览）</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="tagVisible"
      title="打标签"
      width="480px"
      :close-on-click-modal="false"
      @closed="
        tagName = '';
        tagMessage = '';
      "
    >
      <el-form label-width="100px">
        <el-form-item label="标签名">
          <el-input v-model="tagName" placeholder="v1.0.0" />
        </el-form-item>
        <el-form-item label="说明（可选）">
          <el-input v-model="tagMessage" placeholder="填写则创建附注标签" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="tagVisible = false">取消</el-button>
        <el-button type="primary" @click="confirmTag">下一步（dry-run 预览）</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="rebaseVisible"
      title="变基（高风险）"
      width="480px"
      :close-on-click-modal="false"
      @closed="rebaseOnto = ''"
    >
      <el-alert
        title="将把当前分支变基到所选目标，可能改写历史；执行前会自动备份"
        type="error"
        :closable="false"
        show-icon
        class="mb"
      />
      <el-form label-width="100px">
        <el-form-item label="变基到">
          <BranchTreeSelect v-model="rebaseOnto" placeholder="选择目标分支" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="rebaseVisible = false">取消</el-button>
        <el-button type="danger" @click="confirmRebase">下一步（dry-run 预览）</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.page-title {
  margin: 0;
}
.empty-tip {
  padding: 40px 0;
  text-align: center;
  color: var(--el-text-color-secondary);
  border: 1px dashed var(--el-border-color);
  border-radius: 8px;
}

/* 整体三栏：左分支 · 中更改 · 右监视器+记录 */
.status-page {
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--gc-gap);
  overflow: hidden;
}
/* 效率敏感区：实底卡（禁玻璃），靠表面三级 + 边框分层 */
.page-head {
  display: flex;
  align-items: center;
  gap: var(--gc-gap);
  flex: none;
}
.head-actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--gc-gap);
}
.head-branch {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  overflow: hidden;
}
.branch-tag {
  flex: none;
}
.tracking {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sync {
  font-size: 12px;
  flex: none;
}
.sync.ahead {
  color: var(--gc-green);
}
.sync.behind {
  color: var(--gc-amber);
}
.repo-path {
  font-size: 12px;
  color: var(--el-text-color-regular);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.status-layout {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: var(--gc-gap);
}

/* 左：分支树（内部滚动，占满高度） */
.branch-panel {
  width: 220px;
  flex: none;
  display: flex;
  flex-direction: column;
  height: 100%;
}
.panel-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.panel-title {
  font-weight: 600;
  font-size: 13px;
}
.panel-actions {
  display: flex;
}
.tree-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.group-label {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  padding: 8px 8px 4px;
}
/* 分支树（el-tree）紧凑适配 */
.branch-tree {
  background: transparent;
}
.tree-dir {
  font-size: var(--gc-fs-body);
  font-weight: 600;
  color: var(--el-text-color-regular);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pane-empty {
  padding: 8px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.branch-node {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--gc-gap);
  height: var(--gc-control);
  padding: 0 8px;
  border-radius: var(--gc-radius);
  cursor: pointer;
  user-select: none;
}
.branch-node:hover {
  background: var(--el-fill-color-light);
}
.branch-node.current {
  background: var(--gc-accent-weak);
  box-shadow: inset 2px 0 0 var(--gc-accent);
}
.branch-node.remote .node-name {
  color: var(--el-text-color-secondary);
}
.node-name {
  flex: 1;
  min-width: 0;
  font-size: var(--gc-fs-body);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: 'JetBrains Mono', 'Cascadia Code', Consolas, monospace;
}
.branch-node.current .node-name {
  font-weight: 600;
  color: var(--gc-accent-text);
}
.node-sync {
  flex: none;
  font-size: 11px;
  color: var(--gc-accent-text);
}
.node-sync.clean {
  color: var(--gc-text-3);
}

/* 右：垂直弹性布局 */
/* 顶部工具栏（页头并入） */
.st-toolbar {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--gc-s2);
  min-width: 0;
  font-size: var(--gc-fs-meta);
}
.st-toolbar .spacer {
  flex: 1;
}
.st-branch {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: var(--gc-control);
  padding: 0 9px;
  border-radius: var(--gc-radius);
  border: 1px solid var(--gc-line);
  background: var(--gc-card);
  font-family: var(--gc-font-mono);
  font-size: var(--gc-fs-meta);
  color: var(--gc-text);
  white-space: nowrap;
}
.st-branch .ico {
  color: var(--gc-accent-text);
}
.st-track {
  color: var(--gc-text-3);
  font-size: var(--gc-fs-micro);
}
.st-sync.up {
  color: var(--gc-amber);
}
.st-sync.down {
  color: var(--gc-red);
}
.st-dirty {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: var(--gc-r-tag);
  background: var(--gc-amber-weak);
  color: var(--gc-amber);
  font-size: var(--gc-fs-meta);
  white-space: nowrap;
}
.st-dirty.clean {
  background: var(--gc-green-weak);
  color: var(--gc-green);
}
.st-path {
  min-width: 0;
  max-width: 360px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--gc-text-3);
  font-size: var(--gc-fs-micro);
}
.branch-tree :deep(.el-tree-node__content) {
  height: var(--gc-row);
  padding-left: 8px;
}
.file-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px 0 10px;
  background: var(--gc-page);
  border-bottom: 1px solid var(--gc-line-weak);
  font-size: var(--gc-fs-meta);
  color: var(--gc-text-2);
}
.file-head .fp {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-head .spacer {
  flex: 1;
}
.monitor-card :deep(.el-card__header) {
  padding: 0;
  border-bottom: 0;
}
.panel-top {
  flex: none;
  padding: var(--gc-s2);
  border-bottom: 1px solid var(--gc-line-weak);
}
.group-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px 0 10px;
  background: var(--gc-page);
  border-bottom: 1px solid var(--gc-line-weak);
}
.group-head b {
  font-size: var(--gc-fs-meta);
  font-weight: 500;
  color: var(--gc-text-2);
}
.group-head .spacer {
  flex: 1;
}
.history-pane {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
}
.status-content {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--gc-gap);
}
.graph-pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--gc-gap);
  padding: var(--gc-pad);
}
.log-pane {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.lineage-bar {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--gc-gap);
  min-height: var(--gc-row-lg);
}
.lineage-bar .field-label {
  color: var(--el-text-color-secondary);
  white-space: nowrap;
}
.lineage-meta {
  flex: none;
  margin: 0;
  color: var(--el-text-color-secondary);
  line-height: var(--gc-control);
}
.ws-conflict-actions {
  margin-top: var(--gc-gap);
  display: flex;
  gap: var(--gc-gap);
}
.toolbar-card {
  flex: none;
}
.toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
}
.toolbar-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--gc-gap);
}

/* 中更改 | 右监视器+记录 */
.workspace-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(240px, 0.95fr) minmax(280px, 1.25fr);
  gap: var(--gc-gap);
}
.right-stack {
  min-width: 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: var(--gc-gap);
}

/* 更改卡片：弹性占位，Tab 内容内部滚动 */
.changes-card {
  min-width: 0;
  min-height: 0;
  height: 100%;
}
.card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.card-title {
  font-weight: 600;
  font-size: 13px;
}
.card-actions {
  display: flex;
  align-items: center;
  gap: var(--gc-gap);
}
.changes-tabs {
  flex: 1;
  min-height: 0;
}
.tab-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.tab-badge {
  margin-right: 2px;
}
.tab-hint {
  flex: none;
  font-size: 12px;
  color: var(--el-text-color-placeholder);
  padding: 4px 2px 8px;
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.file-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: var(--el-text-color-secondary);
  font-size: var(--gc-fs-body);
  padding: var(--gc-pad) 0;
}
.file-empty-hint {
  font-size: 12px;
  color: var(--el-text-color-placeholder);
}
.change-tree {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

/* 更改卡：标题计数 + 三档 ctabs + 平铺行 */

/* 记录卡 tab：分段样式（对齐设计稿） */
.history-tabs :deep(.el-tabs__header) {
  margin: 0;
  padding: 0 var(--gc-pad);
}
.history-tabs :deep(.el-tabs__nav-wrap::after) {
  display: none;
}
.history-tabs :deep(.el-tabs__active-bar) {
  display: none;
}
.history-tabs :deep(.el-tabs__nav) {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--gc-r);
  background: var(--gc-page);
  border: 1px solid var(--gc-line);
  width: 100%;
}
.history-tabs :deep(.el-tabs__item) {
  flex: 1;
  height: 22px;
  line-height: 22px;
  padding: 0 6px !important;
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  text-align: center;
  border-radius: var(--gc-r-tag);
}
.history-tabs :deep(.el-tabs__item.is-active) {
  background: var(--gc-accent-weak);
  color: var(--gc-accent-text);
}

.changes-card :deep(.el-card__header),
.history-card :deep(.el-card__header) {
  padding: 0;
  border-bottom: 0;
}
.card-count {
  font-family: var(--gc-font-mono);
  font-size: var(--gc-fs-meta);
  color: var(--gc-text-3);
  font-variant-numeric: tabular-nums;
}
.ctabs {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--gc-s2);
  padding: 4px 8px 2px;
}
.ctabs button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: var(--gc-r-tag);
  background: transparent;
  color: var(--gc-text-3);
  font: inherit;
  font-size: var(--gc-fs-meta);
  cursor: pointer;
}
.ctabs button.on {
  background: var(--gc-card);
  border-color: var(--gc-line);
  color: var(--gc-text);
}
.ctabs .n {
  font-family: var(--gc-font-mono);
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  font-variant-numeric: tabular-nums;
}
.chg-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 2px 4px 8px;
}
.chg-row {
  display: flex;
  align-items: center;
  gap: 6px;
  height: var(--gc-row);
  padding: 0 8px;
  border-radius: var(--gc-r-tag);
  cursor: pointer;
  min-width: 0;
}
.chg-row:hover {
  background: var(--gc-btn-hover);
}
.chg-row.on {
  background: var(--gc-accent-weak);
  box-shadow: inset 2px 0 0 var(--gc-accent);
}
.chg-row .file-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--gc-fs-meta);
  color: var(--gc-text-2);
}

.change-file,
.change-dir {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--gc-gap);
  height: var(--gc-row-lg);
  padding: 0 4px;
  border-radius: var(--gc-radius);
}
.change-file {
  cursor: pointer;
}
.change-file.on {
  background: var(--gc-accent-weak);
  box-shadow: inset 2px 0 0 var(--gc-accent);
}
.dir-name {
  flex: 1;
  min-width: 0;
  font-size: var(--gc-fs-body);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dir-count {
  flex: none;
  font-size: var(--gc-fs-body);
  color: var(--el-text-color-secondary);
}
.file-list.compact {
  flex: none;
  max-height: 180px;
  overflow-y: auto;
}
.file-row {
  display: flex;
  align-items: center;
  gap: var(--gc-gap);
  height: var(--gc-row-lg);
  padding: 0 var(--gc-pad);
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.file-row:last-child {
  border-bottom: none;
}
.file-status {
  width: 16px;
  height: 16px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: 600;
  font-family: 'JetBrains Mono', 'Cascadia Code', Consolas, monospace;
  flex: none;
}
.file-status.add {
  color: var(--gc-green);
  background: var(--gc-green-weak);
}
.file-status.mod {
  color: var(--gc-amber);
  background: var(--gc-amber-weak);
}
.file-status.new {
  color: var(--gc-accent-text);
  background: var(--gc-accent-weak);
}
.file-status.conflict {
  color: var(--gc-red);
  background: var(--gc-red-weak);
}
.file-path {
  flex: 1;
  min-width: 0;
  font-size: var(--gc-fs-body);
  font-family: 'JetBrains Mono', 'Cascadia Code', Consolas, monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

/* 差异监视器 */
.monitor-card {
  flex: 1.55 1 0;
  min-height: 0;
}
.monitor-stat {
  display: flex;
  align-items: center;
  gap: var(--gc-gap);
  font-size: var(--gc-fs-body);
  color: var(--el-text-color-secondary);
}
.monitor-stat .add {
  color: var(--gc-green);
}
.monitor-stat .del {
  color: var(--gc-red);
}
.monitor-stat .warn {
  color: var(--gc-amber);
}
.monitor-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 0 0 var(--gc-gap);
  background: var(--gc-page);
}

/* 记录：stash / 备份 / reflog / worktree，叠在监视器下面 */
.history-card {
  flex: 0.85 1 0;
  min-height: 140px;
}
.history-tabs {
  flex: 1;
  min-height: 0;
}
.stash-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.stash-row {
  display: flex;
  align-items: center;
  gap: var(--gc-gap);
  height: var(--gc-row-lg);
  padding: 0 2px;
  box-sizing: border-box;
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.stash-row:last-child {
  border-bottom: none;
}
.stash-row.on {
  background: var(--gc-accent-weak);
  box-shadow: inset 2px 0 0 var(--gc-accent);
  border-radius: var(--gc-radius);
}
.stash-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--gc-gap);
  height: var(--gc-row-lg);
  overflow: hidden;
}
.stash-ref {
  flex: none;
  color: var(--gc-accent-text);
  font-weight: 600;
  line-height: var(--gc-row-lg);
}
.stash-msg {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  line-height: var(--gc-row-lg);
}
.stash-date {
  flex: none;
  font-size: 11px;
  color: var(--el-text-color-secondary);
}
.stash-actions {
  flex: none;
  display: flex;
}

/* stash 弹窗 */
.stash-tip {
  margin-bottom: var(--gc-gap);
}
</style>
