<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useLogsStore } from '@/stores/logs';
import { useReposStore } from '@/stores/repos';
import { useRevision } from '@/composables/revision';
import { buildClusters, pairNote, sameRepo, type LogCluster, type PairStep } from '@/views/logBoard';

const logs = useLogsStore();
const repos = useReposStore();
const { revision } = useRevision();

interface Spot {
  x: number;
  y: number;
  h: number;
}

const openId = ref<string | null>(null);
const overflow = ref<Record<string, boolean>>({});
const spots = ref<Record<string, Spot>>({});
const hitIds = ref<Record<string, boolean>>({});
const draggingId = ref<string | null>(null);

const GAP = 10;

interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  moved?: boolean;
}

/** 拖着的卡片按指针走，挡住的卡片沿碰撞方向被推开，并继续推后面的 */
function shove(boxes: Box[], fixedId: string): Record<string, boolean> {
  const hit: Record<string, boolean> = {};
  for (const box of boxes) box.moved = box.id === fixedId;
  for (let pass = 0; pass < boxes.length * 2; pass++) {
    let any = false;
    for (const source of boxes) {
      if (!source.moved) continue;
      for (const other of boxes) {
        if (other.id === source.id || other.id === fixedId) continue;
        const pen = penetration(
          source.x,
          source.y,
          source.w,
          source.h,
          other.x - GAP,
          other.y - GAP,
          other.w + GAP * 2,
          other.h + GAP * 2
        );
        if (!pen) continue;
        const nx = pen.axis === 'x' ? Math.max(0, other.x - pen.push) : other.x;
        const ny = pen.axis === 'y' ? Math.max(0, other.y - pen.push) : other.y;
        if (nx === other.x && ny === other.y) continue;
        other.x = nx;
        other.y = ny;
        other.moved = true;
        hit[other.id] = true;
        any = true;
      }
    }
    if (!any) break;
  }
  return hit;
}

function penetration(
  x: number,
  y: number,
  w: number,
  h: number,
  ox: number,
  oy: number,
  ow: number,
  oh: number
): { axis: 'x' | 'y'; push: number; amount: number } | null {
  const fromLeft = x + w - ox;
  const fromRight = ox + ow - x;
  const fromTop = y + h - oy;
  const fromBottom = oy + oh - y;
  if (fromLeft <= 0 || fromRight <= 0 || fromTop <= 0 || fromBottom <= 0) return null;
  const xPen = Math.min(fromLeft, fromRight);
  const yPen = Math.min(fromTop, fromBottom);
  if (xPen < yPen) return { axis: 'x', push: fromLeft < fromRight ? -fromLeft : fromRight, amount: xPen };
  return { axis: 'y', push: fromTop < fromBottom ? -fromTop : fromBottom, amount: yPen };
}

const repoName = computed(() => {
  const path = repos.currentPath;
  if (!path) return '';
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
});

const clusters = computed(() => buildClusters(logs.logs.filter((row) => sameRepo(row.repoPath, repos.currentPath))));

watch(
  () => [repos.currentPath, revision.value] as const,
  ([path]) => {
    void logs.load(path);
  },
  { immediate: true }
);

function spotStyle(id: string): { left: string; top: string; minHeight: string } | undefined {
  const spot = spots.value[id];
  if (!spot) return undefined;
  return { left: `${spot.x}px`, top: `${spot.y}px`, minHeight: `${spot.h}px` };
}

function onCardDown(event: PointerEvent, cluster: LogCluster): void {
  const card = event.currentTarget;
  if (!(card instanceof HTMLElement)) return;
  const el = card;
  window.getSelection()?.removeAllRanges();
  const baseX = spots.value[cluster.id]?.x ?? el.offsetLeft;
  const baseY = spots.value[cluster.id]?.y ?? el.offsetTop;
  const originX = event.clientX;
  const originY = event.clientY;
  let dragged = false;
  let boxes: Box[] = [];
  function move(ev: PointerEvent): void {
    if (!dragged && Math.hypot(ev.clientX - originX, ev.clientY - originY) < 4) return;
    if (!dragged) {
      dragged = true;
      const stage = el.closest('.stage');
      const next: Record<string, Spot> = { ...spots.value };
      boxes = [];
      stage?.querySelectorAll<HTMLElement>('.bunch').forEach((node) => {
        const id = node.dataset.id;
        if (!id) return;
        const x = next[id]?.x ?? node.offsetLeft;
        const y = next[id]?.y ?? node.offsetTop;
        const h = node.offsetHeight;
        next[id] = { x, y, h };
        boxes.push({ id, x, y, w: node.offsetWidth, h });
      });
      spots.value = next;
      draggingId.value = cluster.id;
    }
    window.getSelection()?.removeAllRanges();
    const mine = boxes.find((box) => box.id === cluster.id);
    if (mine) {
      mine.x = Math.max(0, baseX + ev.clientX - originX);
      mine.y = Math.max(0, baseY + ev.clientY - originY);
    }
    hitIds.value = shove(boxes, cluster.id);
    const next: Record<string, Spot> = {};
    for (const box of boxes) {
      const prev = spots.value[box.id];
      next[box.id] = { x: box.x, y: box.y, h: prev?.h ?? box.h };
    }
    spots.value = next;
  }
  function up(): void {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    hitIds.value = {};
    draggingId.value = null;
    if (!dragged) return;
    const swallow = (click: Event): void => {
      click.preventDefault();
      click.stopPropagation();
      window.removeEventListener('click', swallow, true);
    };
    window.addEventListener('click', swallow, true);
  }
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

function onTipEnter(event: MouseEvent, id: string, shown: string, tip: string): void {
  const el = event.currentTarget;
  if (!(el instanceof HTMLElement)) return;
  const cut = el.scrollWidth > el.clientWidth + 1;
  overflow.value = { ...overflow.value, [id]: cut || tip !== shown };
}

function toggle(id: string): void {
  openId.value = openId.value === id ? null : id;
}

function isPair(step: { kind: string }): step is PairStep {
  return step.kind === 'pair';
}
</script>

<template>
  <div class="board">
    <div class="canvas-head">
      <b>{{ repoName || '操作日志' }}</b>
      <span v-if="repoName" class="muted">最近 {{ logs.limit }} 条</span>
      <span class="spacer" />
      <el-button :loading="logs.loading" :disabled="!repos.currentPath" @click="logs.load(repos.currentPath)"
        >刷新</el-button
      >
    </div>

    <div v-if="!repos.currentPath" class="empty">先在工作台打开一个仓库。</div>
    <div v-else-if="logs.error" class="empty">{{ logs.error }}</div>
    <div v-else-if="!logs.loading && clusters.length === 0" class="empty">这个仓库还没有操作记录。</div>
    <div v-else class="stage" v-loading="logs.loading">
      <section
        v-for="cluster in clusters"
        :key="cluster.id"
        class="bunch"
        :data-id="cluster.id"
        :class="{ floating: spots[cluster.id], dragging: draggingId === cluster.id, hit: hitIds[cluster.id] }"
        :style="spotStyle(cluster.id)"
        @pointerdown="onCardDown($event, cluster)"
      >
        <header class="bunch-head">
          <span class="when">{{ cluster.when }}</span>
          <span class="src">{{ cluster.source }}</span>
          <span class="headline">{{ cluster.headline }}</span>
        </header>
        <p v-if="cluster.into" class="into">into {{ cluster.into }}</p>
        <div class="steps">
          <template v-for="step in cluster.steps" :key="step.id">
            <div v-if="step.kind === 'fetch'" class="fetch">
              <span class="time">{{ step.time }}</span>
              <code>git_fetch</code>
              <span>{{ step.remote }}</span>
              <em v-if="step.dryRun">dry-run</em>
              <span class="res" :class="step.ok ? 'ok' : 'bad'">{{ step.ok ? '成功' : '失败' }}</span>
              <span class="ms">{{ step.ms }} ms</span>
            </div>
            <div v-else-if="step.kind === 'switch'" class="switch">
              <span class="time">{{ step.time }}</span>
              <code>repo_activate</code>
              <b>切到 {{ step.repo }}</b>
              <span class="res ok">成功</span>
              <span class="ms">{{ step.ms }} ms</span>
            </div>
            <div v-else-if="isPair(step)" class="step" @click="toggle(step.id)">
              <div class="pair" :class="{ split: step.preview.ok && step.real && !step.real.ok, alone: !step.real }">
                <div class="subject">
                  <code>{{ step.tool }}</code>
                  <el-tooltip
                    :content="step.tip"
                    placement="top"
                    :show-after="300"
                    :enterable="false"
                    :disabled="!step.subject || !overflow[step.id]"
                    :popper-style="{ maxWidth: '480px', whiteSpace: 'pre-wrap' }"
                  >
                    <b @mouseenter="onTipEnter($event, step.id, step.subject, step.tip)">{{ step.subject }}</b>
                  </el-tooltip>
                  <span class="time">{{ step.time }}</span>
                </div>
                <div class="call">
                  <span class="tag">预演</span>
                  <span class="res" :class="step.preview.ok ? 'ok' : 'bad'">{{
                    step.preview.ok ? '成功' : '失败'
                  }}</span>
                  <span class="ms">{{ step.preview.ms }} ms</span>
                </div>
                <div v-if="step.real" class="call">
                  <span class="tag real">真执行</span>
                  <span class="res" :class="step.real.ok ? 'ok' : 'bad'">{{ step.real.ok ? '成功' : '失败' }}</span>
                  <span class="ms">{{ step.real.ms }} ms</span>
                </div>
                <p v-if="pairNote(step)" class="note">{{ pairNote(step) }}</p>
              </div>
              <pre v-if="openId === step.id" class="params log-params">{{ step.preview.params }}</pre>
              <pre v-if="openId === step.id && step.real" class="params log-params">{{ step.real.params }}</pre>
            </div>
            <div v-else class="step" @click="toggle(step.id)">
              <div class="single" :class="{ bad: !step.ok }">
                <span class="time">{{ step.time }}</span>
                <code>{{ step.tool }}</code>
                <el-tooltip
                  :content="step.tip"
                  placement="top"
                  :show-after="300"
                  :enterable="false"
                  :disabled="!step.detail || !overflow[step.id]"
                  :popper-style="{ maxWidth: '480px', whiteSpace: 'pre-wrap' }"
                >
                  <span class="detail" @mouseenter="onTipEnter($event, step.id, step.detail, step.tip)">{{
                    step.detail
                  }}</span>
                </el-tooltip>
                <span class="res" :class="step.ok ? 'ok' : 'bad'">{{ step.ok ? '成功' : '失败' }}</span>
                <span class="ms">{{ step.ms }} ms</span>
              </div>
              <pre v-if="openId === step.id && step.kind === 'single'" class="params log-params">{{ step.params }}</pre>
            </div>
          </template>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.board {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: 8px;
  overflow: hidden;
  background: var(--gc-card);
  border: 1px solid var(--gc-line);
  border-radius: 6px;
}
.canvas-head {
  display: flex;
  flex: none;
  gap: 8px;
  align-items: center;
  padding-bottom: 6px;
  user-select: none;
  border-bottom: 1px solid var(--gc-line-weak);
}
.canvas-head b {
  flex: none;
  color: var(--gc-text);
}
.muted {
  overflow: hidden;
  color: var(--gc-text-3);
  font-size: var(--gc-fs-meta);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.spacer {
  flex: 1;
}
.empty {
  padding: 24px 8px;
  color: var(--gc-text-3);
}
.stage {
  position: relative;
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  align-content: flex-start;
  align-items: flex-start;
  gap: 12px;
  min-height: 0;
  margin-top: 8px;
  overflow: auto;
}
.bunch {
  position: relative;
  display: flex;
  flex-direction: column;
  align-self: flex-start;
  width: 492px;
  max-height: 360px;
  flex: none;
  overflow: hidden;
  background: var(--gc-overlay);
  border: 1px solid var(--gc-line);
  border-radius: 6px;
  box-shadow: 0 2px 10px rgb(0 0 0 / 18%);
  cursor: grab;
  transition:
    border-color 0.12s ease,
    box-shadow 0.12s ease;
  /* 卡片上的字不能选，否则拖卡片会先变成选字 */
  user-select: none;
}
.bunch * {
  user-select: none;
}
.bunch:active,
.bunch.floating {
  cursor: grabbing;
}
.bunch.floating {
  position: absolute;
  z-index: 1;
}
.bunch.dragging {
  z-index: 3;
  box-shadow: 0 10px 28px rgb(0 0 0 / 32%);
}
.bunch.hit {
  z-index: 2;
  border-color: var(--gc-amber);
  box-shadow:
    0 0 0 1px var(--gc-amber),
    0 0 20px rgb(242 201 76 / 45%);
}
.bunch-head {
  display: flex;
  flex: none;
  gap: 8px;
  align-items: baseline;
  min-height: 32px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--gc-line-weak);
  cursor: grab;
}
.bunch-head:active {
  cursor: grabbing;
}
.src,
.when,
.time,
.ms {
  flex: none;
  color: var(--gc-text-3);
  font-size: var(--gc-fs-micro);
  font-variant-numeric: tabular-nums;
}
.headline {
  min-width: 0;
  overflow: hidden;
  color: var(--gc-text-2);
  font-size: var(--gc-fs-meta);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.into {
  flex: none;
  margin: 0;
  padding: 6px 10px;
  overflow: hidden;
  color: var(--gc-text);
  font-family: 'JetBrains Mono', Consolas, monospace;
  font-size: var(--gc-fs-meta);
  text-overflow: ellipsis;
  white-space: nowrap;
  background: var(--gc-line-weak);
}
.steps {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  min-height: 0;
  padding: 6px;
  overflow: auto;
}
.fetch,
.switch,
.single {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  min-height: 24px;
  margin-left: 10px;
  padding: 2px 8px;
  border-left: 2px solid var(--gc-line);
}
.step {
  display: flex;
  flex-direction: column;
  min-width: 0;
  cursor: pointer;
}
.switch {
  background: var(--gc-line-weak);
  border-left-color: var(--gc-text-3);
}
.switch b {
  color: var(--gc-text);
}
.pair {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 2px 8px;
  margin-left: 10px;
  padding: 4px 8px;
  background: var(--gc-amber-weak);
  border-left: 2px solid var(--gc-amber);
  border-radius: 0 4px 4px 0;
}
.pair.split,
.pair.alone {
  background: var(--gc-red-weak);
  border-left-color: var(--gc-red);
}
.subject {
  display: flex;
  flex-direction: column;
  grid-row: 1 / span 2;
  gap: 2px;
  min-width: 0;
}
.subject :deep(.el-tooltip__trigger),
.single :deep(.el-tooltip__trigger) {
  display: block;
  min-width: 0;
  overflow: hidden;
}
.single :deep(.el-tooltip__trigger) {
  flex: 1;
}
.subject b,
.detail {
  display: block;
  overflow: hidden;
  color: var(--gc-text);
  font-family: 'JetBrains Mono', Consolas, monospace;
  font-size: var(--gc-fs-body);
  text-overflow: ellipsis;
  white-space: nowrap;
}
code,
em {
  color: var(--gc-amber);
  font-family: 'JetBrains Mono', Consolas, monospace;
  font-size: var(--gc-fs-micro);
  font-style: normal;
}
.call {
  display: flex;
  gap: 8px;
  align-items: center;
  justify-self: end;
  white-space: nowrap;
}
.tag {
  width: 42px;
  color: var(--gc-amber);
  font-size: var(--gc-fs-micro);
}
.tag.real {
  color: var(--gc-text);
}
.res {
  font-size: var(--gc-fs-meta);
}
.res.ok {
  color: var(--gc-green);
}
.res.bad {
  color: var(--gc-red);
}
.note {
  grid-column: 2;
  margin: 0;
  color: var(--gc-red);
  font-size: var(--gc-fs-micro);
}
.params {
  margin: 2px 0 0 10px;
  padding: 4px 8px;
  min-width: 0;
  max-width: 100%;
  border-left: 2px solid var(--gc-line);
  border-radius: 0 var(--gc-r-tag) var(--gc-r-tag) 0;
  background: var(--gc-overlay);
  font-family: var(--gc-font-mono);
  line-height: var(--gc-lh-body);
  white-space: pre-wrap;
}
</style>
