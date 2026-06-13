import { basename } from 'node:path';
import type { RangeDigest, SessionDigest } from './types.js';

export function fmtDay(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return `${fmtDay(iso)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Compact per-session block fed to the LLM (and shown in --no-llm output). */
export function formatSessionForLLM(s: SessionDigest, idx: number): string {
  const tools = Object.entries(s.toolCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k, v]) => `${k}×${v}`)
    .join(' ');
  const fileNames = s.filesTouched.slice(0, 8).map((f) => basename(f));
  const moreFiles = s.filesTouched.length - fileNames.length;

  const lines: string[] = [];
  lines.push(`### S${idx + 1} | ${s.project} | ${fmtTime(s.start)} → ${fmtTime(s.end)} (~${s.activeMinutes} min active)`);
  lines.push(`title: ${s.title}`);
  const facts: string[] = [];
  if (s.gitBranch) facts.push(`branch ${s.gitBranch}`);
  facts.push(`${s.humanPrompts} human prompts`, `${s.assistantTurns} assistant turns`);
  if (s.interruptions) facts.push(`${s.interruptions} interruptions (user hit Esc)`);
  if (s.errors) facts.push(`${s.errors} tool errors`);
  if (s.subagents) facts.push(`${s.subagents} subagents`);
  if (s.forks) facts.push(`${s.forks} abandoned fork(s) of this thread (deduped — the human retried/branched)`);
  lines.push(`facts: ${facts.join(' | ')}`);
  if (tools) lines.push(`tools: ${tools}`);
  if (fileNames.length) lines.push(`files edited: ${fileNames.join(', ')}${moreFiles > 0 ? ` (+${moreFiles} more)` : ''}`);
  for (const ex of s.exchanges) {
    lines.push(`- [${ex.kind}] ${ex.role}: "${ex.text}"`);
  }
  return lines.join('\n');
}

export interface Totals {
  sessions: number;
  projects: string[];
  prompts: number;
  assistantTurns: number;
  toolCalls: number;
  filesTouched: number;
  errors: number;
  interruptions: number;
  activeMinutes: number;
  inputTokens: number;
  outputTokens: number;
  daysActive: number;
  subagents: number;
}

export function computeTotals(d: RangeDigest): Totals {
  const projects = new Set<string>();
  const files = new Set<string>();
  const days = new Set<string>();
  let prompts = 0,
    turns = 0,
    toolCalls = 0,
    errors = 0,
    interruptions = 0,
    activeMinutes = 0,
    inputTokens = 0,
    outputTokens = 0,
    subagents = 0;
  for (const s of d.sessions) {
    projects.add(s.project);
    s.filesTouched.forEach((f) => files.add(f));
    days.add(fmtDay(s.start));
    prompts += s.humanPrompts;
    turns += s.assistantTurns;
    toolCalls += Object.values(s.toolCounts).reduce((a, b) => a + b, 0);
    errors += s.errors;
    interruptions += s.interruptions;
    activeMinutes += s.activeMinutes;
    inputTokens += s.tokens.input;
    outputTokens += s.tokens.output;
    subagents += s.subagents;
  }
  return {
    sessions: d.sessions.length,
    projects: [...projects],
    prompts,
    assistantTurns: turns,
    toolCalls,
    filesTouched: files.size,
    errors,
    interruptions,
    activeMinutes,
    inputTokens,
    outputTokens,
    daysActive: days.size,
    subagents,
  };
}

export function statsMarkdown(d: RangeDigest): string {
  const t = computeTotals(d);
  const hours = (t.activeMinutes / 60).toFixed(1);
  const rows = [
    ['Sessions', String(t.sessions)],
    ['Projects', `${t.projects.length} (${t.projects.join(', ')})`],
    ['Days active', String(t.daysActive)],
    ['Active time (approx)', `${hours} h`],
    ['Human prompts', String(t.prompts)],
    ['Assistant turns', String(t.assistantTurns)],
    ['Tool calls', String(t.toolCalls)],
    ['Files edited', String(t.filesTouched)],
    ['Tool errors worked through', String(t.errors)],
    ['User interruptions (Esc)', String(t.interruptions)],
    ['Subagents spawned', String(t.subagents)],
    ['Output tokens (approx)', t.outputTokens.toLocaleString('en-US')],
  ];
  return ['## By the numbers', '', '| Metric | Value |', '| --- | --- |', ...rows.map(([k, v]) => `| ${k} | ${v} |`)].join('\n');
}

export function sessionTableMarkdown(d: RangeDigest): string {
  const rows = d.sessions.map((s) => {
    const title = s.title.length > 60 ? s.title.slice(0, 59) + '…' : s.title;
    return `| ${fmtDay(s.start)} | ${s.project} | ${s.activeMinutes} | ${s.humanPrompts} | ${title.replace(/\|/g, '\\|')} |`;
  });
  return ['## Session log', '', '| Date | Project | Active min | Prompts | Title |', '| --- | --- | ---: | ---: | --- |', ...rows].join('\n');
}

/** Raw digest document for --no-llm mode. */
export function digestMarkdown(d: RangeDigest): string {
  const parts = [
    `# Captain's Log — raw digest (${fmtDay(d.since)} → ${fmtDay(d.until)})`,
    '',
    statsMarkdown(d),
    '',
    sessionTableMarkdown(d),
    '',
    '## Session digests',
    '',
    ...d.sessions.map((s, i) => formatSessionForLLM(s, i) + '\n'),
  ];
  if (d.droppedTrivial) parts.push(`\n_${d.droppedTrivial} trivial session(s) (no real prompts) excluded._`);
  if (d.truncated) parts.push('\n_Digest truncated to fit budget; some excerpts/sessions omitted._');
  return parts.join('\n');
}
