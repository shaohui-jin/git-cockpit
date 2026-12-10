<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { version as pageVersion } from '../package.json';
import { getDesktopBridge, type DesktopUpdateState } from '@/desktopBridge';
import { useReposStore } from '@/stores/repos';
import { useSettingsStore } from '@/stores/settings';
import { useBranchesStore } from '@/stores/branches';
import { useMergeSessionStore } from '@/stores/mergeSession';
import { useJobsStore } from '@/stores/jobs';
import { ApiError, shutdownService, subscribeEvents } from '@/api/client';
import { useRevision } from '@/composables/revision';
import { jobLine, notifyJobEnded } from '@/utils/jobNotify';

type DockItem = { path: string; label: string; icon: string };

const repos = useReposStore();
const settings = useSettingsStore();
const branches = useBranchesStore();
const mergeSession = useMergeSessionStore();
const jobs = useJobsStore();
const route = useRoute();
const router = useRouter();
const { bump } = useRevision();

/** 顶栏页标题：仅声明了 meta 的页面启用，其余页面保留页内 page-head */
const PAGE_META: Record<string, { title: string; sub: string }> = {
  '/dashboard': { title: '工作台', sub: '本地 Git 仓库的驾驶舱' },
  '/status': { title: '仓库状态', sub: '工作区与历史' },
  '/drag': { title: '画布', sub: '连线排成操作流，确认后才执行' },
  '/settings': { title: '设置', sub: '本机保存，不上传' },
  '/merge': { title: '合并', sub: '预演与矩阵 · 只读合并不碰工作区' },
  '/jobs': { title: '任务', sub: '写操作排队执行，进度实时推送' },
  '/logs': { title: '操作日志', sub: 'Agent 与本机的每一次工具调用都留痕' }
};
const pageMeta = computed(() => PAGE_META[route.path] ?? null);

const workItems: DockItem[] = [
  { path: '/dashboard', label: '工作台', icon: 'gauge' },
  { path: '/status', label: '状态', icon: 'activity' },
  { path: '/drag', label: '画布', icon: 'drag' },
  { path: '/merge', label: '合并', icon: 'git-merge' }
];
const systemItems: DockItem[] = [
  { path: '/jobs', label: '任务', icon: 'layers' },
  { path: '/logs', label: '日志', icon: 'scroll' },
  { path: '/settings', label: '设置', icon: 'sliders' }
];
const dockItems = [...workItems, ...systemItems];

const liveJob = computed(() => jobs.jobs.find((j) => j.status === 'running') ?? null);
const liveJobTitle = computed(() => (liveJob.value ? jobLine(liveJob.value) : ''));

const desktop = ref<DesktopUpdateState>({
  version: '',
  latest: null,
  updateAvailable: false,
  downloaded: false,
  percent: null,
  installMode: 'none',
  jobId: null
});
const backendVersion = computed(() => repos.serverVersion || pageVersion);
const backendConnected = computed(() => repos.healthOk === true);
const desktopVersion = computed(() => desktop.value.version || pageVersion);
const desktopConnected = computed(() => Boolean(desktop.value.version));
const backendChecked = ref(false);
const desktopLoading = ref(false);
/** 连接三态：ok / connecting（琥珀呼吸）/ failed（红点）——驾驶舱仪表灯 */
const backendState = computed<'ok' | 'connecting' | 'failed'>(() => {
  if (!backendChecked.value) return 'connecting';
  return backendConnected.value ? 'ok' : 'failed';
});
const desktopState = computed<'ok' | 'connecting' | 'failed'>(() => {
  if (desktopConnected.value) return 'ok';
  return desktopLoading.value ? 'connecting' : 'failed';
});
let unsubscribeDesktop: (() => void) | null = null;

function applyDesktopState(state: DesktopUpdateState): void {
  desktop.value = state;
}

async function onServiceUpdate(): Promise<void> {
  if (!repos.serviceUpdateAvailable || !repos.serviceUpdateCommand) return;
  if (jobs.runningCount > 0) {
    ElMessage.warning('有任务进行中，请先等任务结束再升级服务');
    return;
  }
  const bridge = getDesktopBridge();
  if (!bridge) {
    await ElMessageBox.alert(`当前页面不能自动停服。可以手动执行：\n${repos.serviceUpdateCommand}`, '服务可更新');
    return;
  }
  try {
    await ElMessageBox.confirm(
      `当前 ${repos.serverVersion || pageVersion} → ${repos.serviceLatest ?? ''}。确认后将停止服务、安装并重启。`,
      '升级服务',
      { confirmButtonText: '升级', cancelButtonText: '稍后', closeOnClickModal: false }
    );
  } catch {
    return;
  }
  const result = await bridge.upgradeService();
  if (!result.ok && result.error) ElMessage.error(result.error);
}

async function confirmStop(running: number): Promise<boolean> {
  const message =
    running > 0 ? `有 ${running} 个任务进行中。退出会停下这些任务。` : '退出后当前后端进程结束，标签变为未连接。';
  try {
    await ElMessageBox.confirm(message, '退出后端服务', {
      confirmButtonText: '确定',
      cancelButtonText: '取消',
      closeOnClickModal: false,
      type: 'warning'
    });
    return true;
  } catch {
    return false;
  }
}

async function onServiceStop(): Promise<void> {
  if (!backendConnected.value) return;
  await jobs.load().catch(() => undefined);
  const force = jobs.runningCount > 0;
  if (!(await confirmStop(jobs.runningCount))) return;
  try {
    await shutdownService({ force });
  } catch (err) {
    const blocked = err instanceof ApiError && err.status === 409;
    if (!blocked) {
      ElMessage.error(err instanceof Error ? err.message : String(err));
      return;
    }
    await jobs.load().catch(() => undefined);
    if (!(await confirmStop(Math.max(jobs.runningCount, 1)))) return;
    try {
      await shutdownService({ force: true });
    } catch (again) {
      ElMessage.error(again instanceof Error ? again.message : String(again));
      return;
    }
  }
  repos.healthOk = false;
  ElMessage.success('后端已退出');
}

async function onDesktopUpdate(): Promise<void> {
  const bridge = getDesktopBridge();
  if (!bridge || !desktop.value.updateAvailable) return;
  if (desktop.value.installMode === 'zip') {
    await bridge.openRelease();
    return;
  }
  const result = await bridge.download();
  if (!result.ok) {
    if (result.error) ElMessage.error(result.error);
    return;
  }
  if (result.jobId) {
    await jobs.load();
    await router.push({ path: '/jobs', query: { id: result.jobId } });
  }
}

function pageActive(path: string): boolean {
  if (path === '/logs') return route.path === '/logs';
  return route.path === path;
}

function goMenu(p: string): void {
  if (p === route.path) return;
  void router.push(p).catch(() => undefined);
}

let unsubscribe: (() => void) | null = null;

onMounted(async () => {
  await repos.checkHealth();
  backendChecked.value = true;
  void repos.refreshServiceUpdate();
  const bridge = getDesktopBridge();
  if (bridge) {
    desktopLoading.value = true;
    try {
      applyDesktopState(await bridge.getState());
    } catch {
      /* 壳子还没准备好时保持「未知」 */
    }
    desktopLoading.value = false;
    unsubscribeDesktop = bridge.onState(applyDesktopState);
  }
  await repos.load();
  await Promise.all([settings.load(repos.currentId).catch(() => undefined), branches.load(), jobs.load()]);
  unsubscribe = subscribeEvents({
    onRepoChanged: (payload) => {
      bump();
      mergeSession.onRepoChanged(payload.repoPath);
    },
    onLog: () => bump(),
    onJobProgress: (payload) => {
      jobs.onProgress(payload);
      notifyJobEnded(payload, router);
      if (payload.status === 'ok') {
        void repos.load().finally(() => bump());
      }
    },
    onError: () => {
      // SSE 断开会由浏览器自动重连；这里仅静默
    }
  });
});

watch(
  () => repos.currentId,
  () => {
    void branches.load();
    void settings.load(repos.currentId).catch(() => undefined);
  }
);

onUnmounted(() => {
  unsubscribe?.();
  unsubscribeDesktop?.();
});
</script>

<template>
  <div class="app-shell">
    <header class="top">
      <div class="brand">
        <span class="brand-mark"><GcIcon name="logo" /></span>
      </div>
      <div v-if="pageMeta" class="page-meta">
        <h1 class="pm-title">{{ pageMeta.title }}</h1>
        <span class="pm-sub">{{ pageMeta.sub }}</span>
      </div>
      <div class="top-end">
        <button v-if="liveJob" type="button" class="pulse-count" :title="liveJobTitle" @click="goMenu('/jobs')">
          <i /><span>{{ jobs.runningCount }} 进行中</span>
        </button>
        <span class="conn-tag is-ok">
          <i class="dot" /><span class="lbl">页面已连接</span><span class="val">{{ pageVersion }}</span>
        </span>
        <span class="conn-tag" :class="backendState">
          <i class="dot" /><span class="lbl">后端{{ backendConnected ? '已连接' : '未连接' }}</span
          ><span class="val">{{ backendVersion }}</span>
          <button
            v-if="repos.serviceUpdateAvailable"
            type="button"
            class="tag-up"
            :title="repos.serviceUpdateCommand || '升级服务'"
            @click.stop="onServiceUpdate"
          >
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <path d="M6 1.5 10 6.2H7.6V10.5H4.4V6.2H2L6 1.5Z" fill="currentColor" />
            </svg>
          </button>
          <button
            v-if="backendConnected"
            type="button"
            class="tag-off"
            title="退出后端服务"
            @click.stop="onServiceStop"
          >
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <path
                d="M6 1.3v3.5M3.2 3.05a4 4 0 1 0 5.6 0"
                fill="none"
                stroke="currentColor"
                stroke-width="1.4"
                stroke-linecap="round"
              />
            </svg>
          </button>
        </span>
        <span class="conn-tag" :class="desktopState">
          <i class="dot" /><span class="lbl">桌面{{ desktopConnected ? '已连接' : '未连接' }}</span
          ><span class="val">{{ desktopVersion }}</span>
          <button
            v-if="desktop.updateAvailable"
            type="button"
            class="tag-up"
            :title="desktop.installMode === 'zip' ? '打开 Release 页面' : '下载桌面安装包'"
            @click.stop="onDesktopUpdate"
          >
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <path d="M6 1.5 10 6.2H7.6V10.5H4.4V6.2H2L6 1.5Z" fill="currentColor" />
            </svg>
          </button>
        </span>
      </div>
    </header>
    <div v-if="liveJob" class="pulsebar" :title="liveJobTitle" @click="goMenu('/jobs')">
      <i class="fill" /><i class="scan" />
    </div>

    <main class="main-content">
      <router-view v-slot="{ Component }">
        <div class="route-view">
          <component :is="Component" />
        </div>
      </router-view>
    </main>

    <nav class="dock" aria-label="主导航">
      <button
        v-for="m in dockItems"
        :key="m.path"
        type="button"
        class="dock-btn"
        :class="{ on: pageActive(m.path) }"
        @click="goMenu(m.path)"
      >
        <GcIcon :name="m.icon" class="dock-ico" />
        <span class="dock-label">{{ m.label }}</span>
        <span v-if="m.path === '/jobs' && jobs.runningCount" class="dock-count">{{ jobs.runningCount }}</span>
      </button>
    </nav>
  </div>
</template>

<style scoped>
.app-shell {
  height: 100%;
  position: relative;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--gc-page);
}
.top {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--gc-pad);
  height: 44px;
  padding: 0 var(--gc-pad);
  border-bottom: 1px solid var(--gc-line);
  background: var(--gc-page);
  z-index: 10;
}
.brand {
  display: flex;
  align-items: center;
  flex: none;
}
.brand-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  color: var(--gc-accent);
}
/* 顶栏页标题（仅声明 meta 的页面）：标题 + 副题，与 logo 同排 */
.page-meta {
  display: flex;
  align-items: baseline;
  gap: var(--gc-gap);
  flex: none;
  min-width: 0;
  margin-left: var(--gc-gap);
  padding-left: var(--gc-gap);
  border-left: 1px solid var(--gc-line-weak);
}
.page-meta .pm-title {
  margin: 0;
  font-size: var(--gc-fs-body);
  font-weight: 600;
  color: var(--gc-text);
  line-height: 1;
  white-space: nowrap;
}
.page-meta .pm-sub {
  font-size: var(--gc-fs-meta);
  color: var(--gc-text-3);
  line-height: 1;
  white-space: nowrap;
}
.top-end {
  display: flex;
  align-items: center;
  gap: var(--gc-gap);
  margin-left: auto;
  min-width: 0;
}

/* ---------- 连接 tag ×3（正常 teal 点 / 连接中琥珀呼吸 / 失败红点红边） ---------- */
.conn-tag {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 20px;
  padding: 0 8px;
  border-radius: var(--gc-r-tag);
  background: var(--gc-overlay);
  border: 1px solid var(--gc-line);
  font-size: var(--gc-fs-meta);
  font-weight: 500;
  line-height: var(--gc-lh-tag);
  color: var(--gc-text-2);
  white-space: nowrap;
}
.conn-tag .dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--gc-accent);
  box-shadow: var(--gc-glow-sm);
}
.conn-tag .val {
  color: var(--gc-text-3);
  font-variant-numeric: tabular-nums;
}
.conn-tag.is-connecting .dot {
  background: var(--gc-amber);
  box-shadow: none;
  animation: gc-breath var(--gc-t-breath) var(--gc-ease) infinite;
}
.conn-tag.is-failed {
  border-color: rgba(255, 133, 133, 0.4);
}
.conn-tag.is-failed .dot {
  background: var(--gc-red);
  box-shadow: none;
}
.conn-tag.is-failed .val {
  color: var(--gc-red);
}
@keyframes gc-breath {
  0%,
  100% {
    opacity: 0.4;
  }
  50% {
    opacity: 1;
  }
}

/* ---------- 任务脉冲计数 chip（点击跳任务页） ---------- */
.pulse-count {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 20px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--gc-r-tag);
  background: var(--gc-accent-weak);
  color: var(--gc-accent-text);
  font: inherit;
  font-size: var(--gc-fs-meta);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
}
.pulse-count i {
  flex: none;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--gc-accent);
  box-shadow: var(--gc-glow-sm);
}

/* ---------- 任务脉冲条（2px 通长，纯色扫描段，禁渐变） ---------- */
.pulsebar {
  flex: none;
  position: relative;
  height: 2px;
  background: var(--gc-accent-weak);
  overflow: hidden;
  cursor: pointer;
}
.pulsebar .fill {
  position: absolute;
  inset: 0 auto 0 0;
  width: 40%;
  background: var(--gc-signal-bar);
  box-shadow: var(--gc-glow-bar);
}
.pulsebar .scan {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 72px;
  background: var(--gc-signal-scan);
  opacity: 0.9;
  animation: gc-scan 1800ms linear infinite;
}
@keyframes gc-scan {
  from {
    transform: translateX(-72px);
  }
  to {
    transform: translateX(calc(100vw + 72px));
  }
}

/* tag 内嵌操作钮（升级 / 停服） */
.tag-up,
.tag-off {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 12px;
  margin-left: 2px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
  flex: none;
}
.tag-up {
  border-radius: 50%;
  background: var(--gc-amber-strong);
  color: #fff;
}
.tag-off {
  color: var(--gc-red);
}
.tag-up svg,
.tag-off svg {
  width: 12px;
  height: 12px;
}
.main-content {
  flex: 1;
  min-height: 0;
  padding: var(--gc-pad);
  width: 100%;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.route-view {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.route-view > * {
  flex: 1;
  min-height: 0;
  min-width: 0;
}
/* ---------- Dock（44px 实底通栏，禁玻璃；激活项顶部 2px 指示条） ---------- */
.dock {
  flex: none;
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  padding: 0 var(--gc-pad);
  background: var(--gc-page);
  border-top: 1px solid var(--gc-line);
  z-index: 25;
}
.dock-btn {
  position: relative;
  border: 0;
  background: transparent;
  color: var(--gc-text-3);
  width: 64px;
  height: 36px;
  border-radius: var(--gc-radius);
  cursor: pointer;
  font: inherit;
  font-size: var(--gc-fs-meta);
  font-weight: 500;
  line-height: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  transition:
    background var(--gc-t-micro) var(--gc-ease),
    color var(--gc-t-micro) var(--gc-ease);
}
.dock-ico {
  width: 16px;
  height: 16px;
}
.dock-btn:hover {
  background: rgba(255, 255, 255, 0.05);
  color: var(--gc-text-2);
}
.dock-btn.on {
  background: var(--gc-accent-weak);
  color: var(--gc-accent-text);
}
.dock-btn.on::before {
  content: '';
  position: absolute;
  top: 0;
  left: 50%;
  transform: translateX(-50%);
  width: 24px;
  height: 2px;
  border-radius: 0 0 2px 2px;
  background: var(--gc-accent);
}
.dock-count {
  position: absolute;
  top: 2px;
  right: 8px;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: 7px;
  background: var(--gc-red-strong);
  color: #fff;
  font-size: 10px;
  line-height: 14px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
</style>
