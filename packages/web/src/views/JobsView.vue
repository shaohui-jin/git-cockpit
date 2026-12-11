<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { useJobsStore } from '@/stores/jobs';
import * as api from '@/api/client';
import CloneDialog from '@/components/CloneDialog.vue';
import { jobLine, kindLabel, notifyJobStarted, statusLabel } from '@/utils/jobNotify';
import { repoLeaf } from '@/utils/repoPath';
import { relTime } from '@/utils/time';
import { getDesktopBridge } from '@/desktopBridge';
import type { CloneJobSummary } from '@/api/types';

const BATCH = 'batch';
const MACHINE = 'machine';

const jobs = useJobsStore();
const route = useRoute();
const router = useRouter();

const activeJobId = ref<string | null>(null);
const railId = ref('');
const ready = ref(false);
const jobDetailLoading = ref(false);
const cancellingId = ref<string | null>(null);
const cloneVisible = ref(false);
const cloneRetrying = ref(false);
const cloneUrl = ref('');
const cloneDest = ref('');
const cloning = ref(false);
const logEl = ref<HTMLElement | null>(null);
const nowTick = ref(Date.now());

const activeJob = computed(() => jobs.jobs.find((j) => j.id === activeJobId.value) ?? null);
const jobLogText = computed(() => (activeJob.value?.logs ?? []).join('\n').replace(/\r\n/g, '\n').replace(/\r/g, '\n'));

function jobPercent(j: CloneJobSummary): number | null {
  if (!j.progress || !j.progress.total) return null;
  return Math.max(0, Math.min(100, Math.round((j.progress.current / j.progress.total) * 100)));
}

function installReady(j: CloneJobSummary): boolean {
  return j.kind === 'desktop-download' && j.status === 'ok' && j.payload?.installReady === true;
}

function tailOf(j: CloneJobSummary): string {
  if (j.error) return j.error;
  if (j.kind === 'desktop-download') {
    const percent = jobPercent(j);
    if (j.status === 'running' && percent != null) return `下载 ${percent}%`;
    if (installReady(j)) return '下载完成，可以安装';
  }
  if (j.tail) return j.tail.split('\n').filter(Boolean).at(-1) ?? '';
  return '';
}

function kindIcon(kind: string): string {
  if (kind === 'clone') return 'pull';
  if (kind === 'survey') return 'layers';
  if (kind === 'fetch') return 'refresh';
  if (kind === 'desktop-download') return 'file';
  return 'commit';
}

function pathKey(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 工作台一次抓多个仓：payload.repos 是路径列表，没有单一 repoPath */
function batchPaths(j: CloneJobSummary): string[] {
  const repos = j.payload?.repos;
  if (j.kind !== 'fetch' || !Array.isArray(repos)) return [];
  return repos.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function isBatch(j: CloneJobSummary): boolean {
  return batchPaths(j).length > 0;
}

function scopeOf(j: CloneJobSummary): string {
  if (isBatch(j)) return BATCH;
  if (j.kind === 'desktop-download' || j.kind === 'clone') return MACHINE;
  const path = (j.repoPath || j.destDir || '').trim();
  return path ? pathKey(path) : MACHINE;
}

function placeOf(j: CloneJobSummary): string {
  const paths = batchPaths(j);
  if (paths.length) return `${paths.length} 个仓库`;
  if (j.kind === 'desktop-download') return '本机';
  const path = (j.repoPath || j.destDir || '').trim();
  return path ? repoLeaf(path) : '本机';
}

function sortJobs(list: CloneJobSummary[]): CloneJobSummary[] {
  return list.slice().sort((a, b) => {
    if (a.status === 'running' && b.status !== 'running') return -1;
    if (a.status !== 'running' && b.status === 'running') return 1;
    return a.startedAt < b.startedAt ? 1 : -1;
  });
}

const rail = computed(() => {
  const items: { id: string; label: string; count: number }[] = [];
  const batchCount = jobs.jobs.filter(isBatch).length;
  if (batchCount) items.push({ id: BATCH, label: '批量', count: batchCount });

  const paths = new Map<string, string>();
  for (const job of jobs.jobs) {
    if (isBatch(job) || job.kind === 'desktop-download' || job.kind === 'clone') continue;
    const path = (job.repoPath || job.destDir || '').trim();
    if (!path) continue;
    const key = pathKey(path);
    if (!paths.has(key)) paths.set(key, path);
  }
  const latest = (key: string): number => {
    const times = jobs.jobs.filter((job) => scopeOf(job) === key).map((job) => new Date(job.startedAt).getTime());
    return Math.max(0, ...times.filter((n) => !Number.isNaN(n)));
  };
  const keys = [...paths.entries()].sort((a, b) => latest(b[0]) - latest(a[0]));
  const leaves = keys.map(([, path]) => repoLeaf(path));
  for (const [key, path] of keys) {
    const leaf = repoLeaf(path);
    const label = leaves.filter((name) => name === leaf).length > 1 ? parentName(path) : leaf;
    items.push({ id: key, label, count: jobs.jobs.filter((job) => scopeOf(job) === key).length });
  }

  const machineCount = jobs.jobs.filter((job) => scopeOf(job) === MACHINE).length;
  if (machineCount) items.push({ id: MACHINE, label: '本机', count: machineCount });
  return items;
});

const railJobs = computed(() => sortJobs(jobs.jobs.filter((job) => scopeOf(job) === railId.value)));

function parentName(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length < 2) return parts[0] || path;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

/** 耗时 mm:ss（运行中实时走秒） */
function durOf(j: CloneJobSummary): string {
  const start = new Date(j.startedAt).getTime();
  if (Number.isNaN(start)) return '—';
  const end = j.finishedAt ? new Date(j.finishedAt).getTime() : nowTick.value;
  const s = Math.max(0, Math.floor((end - start) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

async function openJob(id: string): Promise<void> {
  const row = jobs.jobs.find((j) => j.id === id);
  if (row) railId.value = scopeOf(row);
  activeJobId.value = id;
  if (route.query.id !== id) {
    await router.replace({ path: '/jobs', query: { id } });
  }
  jobDetailLoading.value = true;
  try {
    await jobs.loadDetail(id);
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : String(err));
  } finally {
    jobDetailLoading.value = false;
  }
}

function selectRail(id: string): void {
  railId.value = id;
  const list = sortJobs(jobs.jobs.filter((job) => scopeOf(job) === id));
  if (list.some((job) => job.id === activeJobId.value)) return;
  const first = list[0];
  if (first) {
    void openJob(first.id);
    return;
  }
  activeJobId.value = null;
  if (route.query.id) void router.replace({ path: '/jobs' });
}

function pickDefault(): void {
  const items = rail.value;
  if (!items.length) return;
  const current = items.find((item) => item.id === railId.value);
  selectRail(current?.id ?? items[0]!.id);
}

async function cancelJob(id: string): Promise<void> {
  cancellingId.value = id;
  try {
    const row = jobs.jobs.find((j) => j.id === id);
    if (row?.kind === 'desktop-download') {
      const bridge = getDesktopBridge();
      if (bridge) {
        const result = await bridge.cancelDownload();
        if (!result.ok && result.error) ElMessage.error(result.error);
        else ElMessage.success('已请求取消');
        return;
      }
    }
    await jobs.cancel(id);
    ElMessage.success('已请求取消');
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : String(err));
  } finally {
    cancellingId.value = null;
  }
}

function retryClone(job: CloneJobSummary): void {
  cloneRetrying.value = true;
  cloneUrl.value = job.url ?? '';
  cloneDest.value = job.destDir ?? '';
  cloneVisible.value = true;
}

async function startClone(): Promise<void> {
  const url = cloneUrl.value.trim();
  const dest = cloneDest.value.trim();
  if (!url || !dest) {
    ElMessage.warning('请填写项目地址和保存路径');
    return;
  }
  cloning.value = true;
  try {
    const { job } = await api.startClone(url, dest);
    cloneVisible.value = false;
    cloneUrl.value = '';
    cloneDest.value = '';
    await jobs.load();
    notifyJobStarted({ id: job.id, kind: 'clone', title: `${url} → ${dest}`, router });
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : String(err));
  } finally {
    cloning.value = false;
  }
}

async function installDownloaded(): Promise<void> {
  const bridge = getDesktopBridge();
  if (!bridge) {
    ElMessage.warning('请在桌面窗口里安装');
    return;
  }
  const result = await bridge.install();
  if (!result.ok && result.error) ElMessage.error(result.error);
}

function scrollLog(): void {
  void nextTick(() => {
    const el = logEl.value;
    if (el) el.scrollTop = el.scrollHeight;
  });
}

watch(jobLogText, () => scrollLog());

watch(
  () => route.query.id,
  (id) => {
    if (typeof id === 'string' && id && id !== activeJobId.value) void openJob(id);
  }
);

let timer: number | undefined;
onMounted(() => {
  void jobs.load().finally(() => {
    ready.value = true;
    if (route.query.id) void openJob(String(route.query.id));
    else pickDefault();
  });
  timer = window.setInterval(() => {
    if (jobs.jobs.some((j) => j.status === 'running')) nowTick.value = Date.now();
  }, 1000);
});
onUnmounted(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <div class="page jobs-page">
    <div v-if="!ready" class="split" v-loading="true" />
    <div v-else-if="!jobs.jobs.length" class="empty">
      <strong>还没有后台任务</strong>
      <p>克隆、矩阵扫描、抓取远程会排在这里。<router-link to="/dashboard">去工作台克隆一个仓。</router-link></p>
    </div>

    <div v-else class="split">
      <aside class="rail">
        <button
          v-for="item in rail"
          :key="item.id"
          type="button"
          class="rail-btn"
          :class="{ on: railId === item.id }"
          @click="selectRail(item.id)"
        >
          <b>{{ item.label }}</b>
          <span>{{ item.count }}</span>
        </button>
        <span class="spacer" />
        <el-button size="small" :loading="jobs.loading" @click="jobs.load">刷新</el-button>
      </aside>

      <section class="list">
        <button
          v-for="j in railJobs"
          :key="j.id"
          type="button"
          class="row"
          :class="[j.status, { on: j.id === activeJobId }]"
          @click="openJob(j.id)"
        >
          <span class="face">
            <GcIcon :name="kindIcon(j.kind)" :size="14" />
            <span class="face-main">
              <b :title="jobLine(j)">{{ jobLine(j) }}</b>
              <span>{{ kindLabel(j.kind) }} · {{ placeOf(j) }} · {{ relTime(j.startedAt) }}</span>
            </span>
            <span v-if="jobPercent(j) != null" class="pct">{{ jobPercent(j) }}%</span>
            <span class="st" :class="j.status">{{ statusLabel(j.status) }}</span>
            <span class="dur">{{ durOf(j) }}</span>
          </span>
          <span v-if="tailOf(j)" class="tail" :title="tailOf(j)">{{ tailOf(j) }}</span>
        </button>
        <p v-if="!railJobs.length" class="hint">{{ railId === 'batch' ? '没有批量任务。' : '这里没有任务。' }}</p>
      </section>

      <aside v-if="activeJob && scopeOf(activeJob) === railId" class="detail" v-loading="jobDetailLoading">
        <header>
          <b>{{ kindLabel(activeJob.kind) }}</b>
          <span class="st" :class="activeJob.status">{{ statusLabel(activeJob.status) }}</span>
          <span class="spacer" />
          <el-button
            v-if="activeJob.status === 'running'"
            size="small"
            :loading="cancellingId === activeJob.id"
            @click="cancelJob(activeJob.id)"
            >取消</el-button
          >
          <el-button
            v-if="activeJob.status === 'error' && activeJob.kind === 'clone'"
            size="small"
            type="primary"
            plain
            @click="retryClone(activeJob)"
            >修改并重试</el-button
          >
          <el-button
            v-if="activeJob.kind === 'desktop-download'"
            size="small"
            type="primary"
            plain
            :disabled="!installReady(activeJob)"
            @click="installDownloaded"
            >安装</el-button
          >
        </header>
        <p class="title">{{ jobLine(activeJob) }}</p>
        <p v-if="activeJob.error" class="err">{{ activeJob.error }}</p>
        <div v-if="jobPercent(activeJob) != null" class="bar">
          <i :style="{ width: (jobPercent(activeJob) ?? 0) + '%' }" />
        </div>
        <pre ref="logEl" class="log">{{ jobLogText || '（等待输出）' }}</pre>
      </aside>
      <aside v-else class="detail">
        <p class="hint">点一条任务看日志。</p>
      </aside>
    </div>

    <CloneDialog
      v-model:visible="cloneVisible"
      v-model:url="cloneUrl"
      v-model:dest="cloneDest"
      :retrying="cloneRetrying"
      :loading="cloning"
      @submit="startClone"
    />
  </div>
</template>

<style scoped>
.jobs-page {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.empty {
  display: grid;
  flex: 1;
  place-content: center;
  gap: var(--gc-gap);
  padding: var(--gc-pad);
  color: var(--gc-text-3);
  text-align: center;
}
.empty strong {
  color: var(--gc-text);
  font-size: var(--gc-fs-title);
  font-weight: 600;
}
.empty p,
.hint,
.title,
.err {
  margin: 0;
}
.empty p,
.hint {
  color: var(--gc-text-3);
  font-size: var(--gc-fs-body);
}
.empty a {
  color: var(--gc-accent);
}
.split {
  display: grid;
  flex: 1;
  grid-template-columns: 180px minmax(0, 1fr) 360px;
  gap: 8px;
  min-height: 0;
}
.rail,
.list,
.detail {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: auto;
  background: var(--gc-card);
  border: 1px solid var(--gc-line);
  border-radius: var(--gc-radius);
}
.rail {
  gap: 0;
  padding: 8px;
}
.rail-btn,
.row {
  display: flex;
  width: 100%;
  gap: 8px;
  align-items: center;
  padding: 8px 10px;
  border: 0;
  border-bottom: 1px solid var(--gc-line-weak);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.rail-btn {
  flex: none;
  border: 0;
  border-radius: var(--gc-r-tag);
}
.rail-btn.on,
.row.on {
  background: var(--gc-accent-weak);
}
.rail-btn b {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--gc-text);
  font-size: var(--gc-fs-body);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rail-btn span,
.dur,
.tail,
.face-main span {
  color: var(--gc-text-3);
  font-size: var(--gc-fs-meta);
}
.spacer {
  flex: 1;
}
.list {
  gap: 0;
}
.row {
  flex-direction: column;
  align-items: stretch;
}
.row.running {
  box-shadow: inset 2px 0 0 var(--gc-amber);
}
.row.error {
  box-shadow: inset 2px 0 0 var(--gc-red);
}
.row.ok {
  box-shadow: inset 2px 0 0 var(--gc-green);
}
.face {
  display: flex;
  gap: 8px;
  align-items: center;
  min-width: 0;
}
.face-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.face-main b,
.tail,
.title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.face-main b {
  color: var(--gc-text);
  font-size: var(--gc-fs-body);
  font-weight: 600;
}
.tail {
  margin: 0;
}
.st {
  flex: none;
  font-size: var(--gc-fs-micro);
}
.st.running,
.pct {
  color: var(--gc-amber);
}
.st.ok {
  color: var(--gc-green);
}
.st.error {
  color: var(--gc-red);
}
.pct,
.dur {
  flex: none;
  font-variant-numeric: tabular-nums;
}
.detail {
  gap: 8px;
  padding: 10px;
}
.detail header {
  display: flex;
  flex: none;
  gap: 8px;
  align-items: center;
}
.detail header b {
  color: var(--gc-text);
}
.err {
  color: var(--gc-red);
  font-size: var(--gc-fs-meta);
}
.bar {
  flex: none;
  height: 4px;
  overflow: hidden;
  background: var(--gc-line);
  border-radius: 999px;
}
.bar i {
  display: block;
  height: 100%;
  background: var(--gc-accent);
}
.log {
  flex: 1;
  min-height: 0;
  margin: 0;
  padding: 8px;
  overflow: auto;
  border-radius: var(--gc-r-tag);
  background: var(--gc-overlay);
  font-family: var(--gc-font-mono);
  font-size: var(--gc-fs-meta);
  line-height: var(--gc-lh-body);
  white-space: pre-wrap;
}
.hint {
  padding: 12px;
}
</style>
