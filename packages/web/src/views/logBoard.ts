import type { LogEntry } from '@/api/types';

/** 同一段操作：间隔超过这个时间就另起一块 */
const BURST_GAP_MS = 3 * 60 * 1000;

export interface CallSide {
  ok: boolean;
  ms: number;
  params: string;
}

export interface PairStep {
  kind: 'pair';
  id: string;
  time: string;
  tool: string;
  subject: string;
  tip: string;
  preview: CallSide;
  real?: CallSide;
}

export interface FetchStep {
  kind: 'fetch';
  id: string;
  time: string;
  remote: string;
  ok: boolean;
  ms: number;
  dryRun: boolean;
}

export interface SwitchStep {
  kind: 'switch';
  id: string;
  time: string;
  repo: string;
  ms: number;
}

export interface SingleStep {
  kind: 'single';
  id: string;
  time: string;
  tool: string;
  detail: string;
  tip: string;
  ok: boolean;
  ms: number;
  params: string;
}

export type BoardStep = PairStep | FetchStep | SwitchStep | SingleStep;

export interface LogCluster {
  id: string;
  source: string;
  when: string;
  headline: string;
  into: string;
  steps: BoardStep[];
}

export function sameRepo(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return repoKey(a) === repoKey(b);
}

/** 从早到晚。预演和紧跟着的同一次真执行合成一块 */
export function buildClusters(logs: LogEntry[]): LogCluster[] {
  const ordered = [...logs].sort((a, b) => stamp(a) - stamp(b) || (a.id ?? 0) - (b.id ?? 0));
  const bursts: LogEntry[][] = [];
  for (const row of ordered) {
    const burst = bursts[bursts.length - 1];
    const prev = burst?.[burst.length - 1];
    if (!burst || !prev || stamp(row) - stamp(prev) > BURST_GAP_MS) bursts.push([row]);
    else burst.push(row);
  }
  return bursts.map(toCluster);
}

export function pairNote(step: PairStep): string {
  if (!step.real) return step.preview.ok ? '' : '预演没过，没有往下真执行';
  if (step.preview.ok && !step.real.ok) return '预演过了，真执行没过';
  return '';
}

function toCluster(rows: LogEntry[], index: number): LogCluster {
  const intos = [...new Set(rows.map(intoOf).filter(Boolean))];
  const into = intos.length === 1 && rows.some((row) => row.tool === 'git_cherry_pick') ? intos[0]! : '';
  return {
    id: `b${rowKey(rows[0]!, index)}`,
    source: sourceLabel(rows),
    when: whenOf(rows),
    headline: into ? `拣选到 ${into}` : toolHeadline(rows),
    into,
    steps: toSteps(rows, index)
  };
}

function toSteps(rows: LogEntry[], burstIndex: number): BoardStep[] {
  const steps: BoardStep[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const next = rows[i + 1];
    const key = rowKey(row, burstIndex * 1000 + i);
    if (row.tool === 'repo_activate') {
      steps.push({
        kind: 'switch',
        id: `s${key}`,
        time: clock(row.timestamp),
        repo: leaf(textOf(asRecord(row.params).path) || row.repoPath || '') || '仓库',
        ms: row.durationMs
      });
      continue;
    }
    if (row.tool === 'git_fetch') {
      steps.push({
        kind: 'fetch',
        id: `f${key}`,
        time: clock(row.timestamp),
        remote: textOf(asRecord(row.params).remote) || 'origin',
        ok: succeeded(row),
        ms: row.durationMs,
        dryRun: row.dryRun
      });
      continue;
    }
    if (row.dryRun && next && !next.dryRun && next.tool === row.tool && identity(row) === identity(next)) {
      steps.push({
        kind: 'pair',
        id: `p${key}`,
        time: clock(next.timestamp),
        tool: row.tool,
        subject: subjectOf(row),
        tip: tipOf(row),
        preview: side(row),
        real: side(next)
      });
      i += 1;
      continue;
    }
    if (row.dryRun) {
      steps.push({
        kind: 'pair',
        id: `p${key}`,
        time: clock(row.timestamp),
        tool: row.tool,
        subject: subjectOf(row),
        tip: tipOf(row),
        preview: side(row)
      });
      continue;
    }
    steps.push({
      kind: 'single',
      id: `o${key}`,
      time: clock(row.timestamp),
      tool: row.tool,
      detail: subjectOf(row),
      tip: tipOf(row),
      ok: succeeded(row),
      ms: row.durationMs,
      params: paramsText(row.params)
    });
  }
  return steps;
}

function toolHeadline(rows: LogEntry[]): string {
  const tools: string[] = [];
  for (const row of rows) {
    if (!tools.includes(row.tool)) tools.push(row.tool);
  }
  if (tools.length <= 3) return tools.join('、');
  return `${tools.slice(0, 2).join('、')} 等`;
}

function sourceLabel(rows: LogEntry[]): string {
  const labels = [...new Set(rows.map((row) => row.source))].map((source) => {
    if (source === 'mcp') return 'MCP';
    if (source === 'web') return 'Web';
    if (source === 'cli') return 'CLI';
    return source || '未知';
  });
  return labels.join(' / ');
}

function whenOf(rows: LogEntry[]): string {
  const start = clock(rows[0]!.timestamp).slice(0, 5);
  const end = clock(rows[rows.length - 1]!.timestamp).slice(0, 5);
  return start === end ? start : `${start}–${end}`;
}

function side(row: LogEntry): CallSide {
  return { ok: succeeded(row), ms: row.durationMs, params: paramsText(row.params) };
}

function succeeded(row: LogEntry): boolean {
  return !row.error && row.result !== 'error' && row.result !== 'denied';
}

function identity(row: LogEntry): string {
  return `${row.tool}\0${subjectOf(row)}\0${intoOf(row)}`;
}

function subjectOf(row: LogEntry): string {
  const params = asRecord(row.params);
  const commit = textOf(params.commit);
  if (commit) return commit.slice(0, 7);
  if (Array.isArray(params.paths)) {
    const first = params.paths.find((item) => typeof item === 'string');
    if (typeof first === 'string' && first) return leaf(first);
  }
  const message = textOf(params.message).trim();
  if (message) return message.split('\n')[0] ?? '';
  const remote = textOf(params.remote);
  if (remote) return remote;
  const branch = textOf(params.branch);
  if (branch) return branch;
  return '';
}

function tipOf(row: LogEntry): string {
  const params = asRecord(row.params);
  if (Array.isArray(params.paths)) {
    const paths = params.paths.filter((item): item is string => typeof item === 'string' && item.length > 0);
    if (paths.length) return paths.join('\n');
  }
  const message = textOf(params.message).trim();
  if (message) return message;
  const commit = textOf(params.commit);
  if (commit) return commit;
  return subjectOf(row);
}

function intoOf(row: LogEntry): string {
  return textOf(asRecord(row.params).into);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function leaf(path: string): string {
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

function paramsText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

function rowKey(row: LogEntry, index: number): string {
  return Number.isFinite(row.id) ? String(row.id) : `${row.timestamp}-${row.tool}-${index}`;
}

function stamp(row: LogEntry): number {
  const n = new Date(row.timestamp).getTime();
  return Number.isNaN(n) ? 0 : n;
}

function clock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function repoKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}
