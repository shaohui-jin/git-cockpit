<script setup lang="ts">
/**
 * 画布第一次打开时的操作指引。走完或跳过之后记在本机，不再出现。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

const KEY = 'git-cockpit:canvas-guide';

const steps = [
  {
    sel: '[data-guide="catalog"]',
    title: '把分支放上画布',
    body: '从左侧拖一支分支到中间。'
  },
  {
    sel: '[data-guide="stage"]',
    title: '连成这一轮的操作',
    body: '按住卡片右缘的圆点，拖到另一张卡上松开。'
  },
  {
    sel: '[data-guide="queue"]',
    title: '确认后才执行',
    body: '连线进右侧操作流。点「执行全部」才会改仓库。'
  }
] as const;

type Spot = { x: number; y: number; w: number; h: number };

const CARD_W = 272;
const CARD_H = 132;

const open = ref(false);
const index = ref(0);
const spot = ref<Spot | null>(null);
const card = ref({ x: 16, y: 16 });

const step = computed(() => steps[index.value] ?? steps[0]);

function alreadyDone(): boolean {
  try {
    return localStorage.getItem(KEY) === 'done';
  } catch {
    return true;
  }
}

function finish(): void {
  try {
    localStorage.setItem(KEY, 'done');
  } catch {
    /* 存不住就直接关掉，避免每次都挡住操作 */
  }
  open.value = false;
}

function fits(x: number, y: number): boolean {
  return x >= 8 && y >= 8 && x + CARD_W <= window.innerWidth - 8 && y + CARD_H <= window.innerHeight - 8;
}

function place(s: Spot): { x: number; y: number } {
  const options = [
    { x: s.x + s.w + 12, y: s.y + 12 },
    { x: s.x - CARD_W - 12, y: s.y + 12 },
    { x: s.x + 12, y: s.y + s.h + 12 },
    { x: s.x + 12, y: s.y - CARD_H - 12 },
    { x: s.x + 16, y: s.y + 16 },
    { x: s.x + Math.max(16, s.w - CARD_W - 16), y: s.y + Math.max(16, s.h - CARD_H - 16) }
  ];
  for (const c of options) {
    if (fits(c.x, c.y)) return c;
  }
  return {
    x: Math.max(8, window.innerWidth - CARD_W - 16),
    y: Math.max(8, window.innerHeight - CARD_H - 60)
  };
}

function measure(): void {
  if (!open.value) return;
  const el = document.querySelector(step.value.sel);
  if (!(el instanceof HTMLElement)) {
    spot.value = null;
    card.value = {
      x: Math.max(8, (window.innerWidth - CARD_W) / 2),
      y: Math.max(8, window.innerHeight - CARD_H - 60)
    };
    return;
  }
  const r = el.getBoundingClientRect();
  const pad = 6;
  const next = { x: r.left - pad, y: r.top - pad, w: r.width + pad * 2, h: r.height + pad * 2 };
  spot.value = next;
  card.value = place(next);
}

function forward(): void {
  if (index.value >= steps.length - 1) {
    finish();
    return;
  }
  index.value += 1;
  measure();
}

function back(): void {
  if (index.value === 0) return;
  index.value -= 1;
  measure();
}

function onKey(ev: KeyboardEvent): void {
  if (!open.value || ev.key !== 'Escape') return;
  ev.preventDefault();
  finish();
}

onMounted(() => {
  if (alreadyDone()) return;
  open.value = true;
  window.addEventListener('resize', measure);
  window.addEventListener('keydown', onKey);
  requestAnimationFrame(measure);
});

onBeforeUnmount(() => {
  window.removeEventListener('resize', measure);
  window.removeEventListener('keydown', onKey);
});

const spotStyle = computed(() => {
  const s = spot.value;
  if (!s) return {};
  return { left: `${s.x}px`, top: `${s.y}px`, width: `${s.w}px`, height: `${s.h}px` };
});

const cardStyle = computed(() => ({ left: `${card.value.x}px`, top: `${card.value.y}px` }));
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="cg" role="dialog" aria-label="画布指引">
      <div class="cg-block" />
      <div v-if="spot" class="cg-spot" :style="spotStyle" />
      <div class="cg-card" :style="cardStyle">
        <div class="cg-kicker">{{ index + 1 }} / {{ steps.length }}</div>
        <b>{{ step.title }}</b>
        <p>{{ step.body }}</p>
        <div class="cg-actions">
          <button type="button" class="cg-text" @click="finish">跳过</button>
          <span class="cg-spacer" />
          <button v-if="index > 0" type="button" class="cg-text" @click="back">上一步</button>
          <button type="button" class="cg-next" @click="forward">
            {{ index === steps.length - 1 ? '完成' : '下一步' }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.cg {
  position: fixed;
  inset: 0;
  z-index: 4100;
}
.cg-block {
  position: absolute;
  inset: 0;
}
.cg-spot {
  position: fixed;
  z-index: 4101;
  border-radius: 8px;
  box-shadow: 0 0 0 9999px rgb(0 0 0 / 0.55);
  outline: 1px solid var(--gc-accent);
  pointer-events: none;
}
.cg-card {
  position: fixed;
  z-index: 4102;
  width: 272px;
  box-sizing: border-box;
  padding: 12px;
  border-radius: 8px;
  background: var(--gc-card);
  border: 1px solid var(--gc-line);
  box-shadow: 0 12px 32px rgb(0 0 0 / 0.45);
  color: var(--gc-text);
}
.cg-kicker {
  font-size: var(--gc-fs-micro);
  color: var(--gc-text-3);
  margin-bottom: 4px;
}
.cg-card b {
  display: block;
  font-size: var(--gc-fs-body);
  font-weight: 600;
}
.cg-card p {
  margin: 6px 0 0;
  font-size: var(--gc-fs-meta);
  line-height: 1.5;
  color: var(--gc-text-2);
}
.cg-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 12px;
}
.cg-spacer {
  flex: 1;
}
.cg-text,
.cg-next {
  border: 0;
  font: inherit;
  font-size: var(--gc-fs-meta);
  cursor: pointer;
  border-radius: 4px;
  padding: 4px 8px;
}
.cg-text {
  background: transparent;
  color: var(--gc-text-3);
}
.cg-text:hover {
  color: var(--gc-text);
}
.cg-next {
  background: var(--gc-accent);
  color: #fff;
  padding: 4px 12px;
}
</style>
