import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { countSubagentFiles } from './scan.js';
import type { ContentBlock, Exchange, RawEntry, SessionDigest } from './types.js';

const FILE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const IDLE_GAP_MS = 30 * 60 * 1000; // gaps > 30 min don't count as active time

const CORRECTION_RE =
  /^(no\b|nope\b|wait\b|stop\b|hold on|hmm+\b|actually\b|instead\b|that'?s (not|wrong|still)|don'?t\b|do not\b|undo\b|revert\b|wrong\b|not quite|still (not|doesn'?t|isn'?t|broken|failing|wrong)|nevermind|never mind|i meant|i didn'?t|i did not|why (did|is|are|does)|let'?s not|go back)/i;
const RESOLUTION_RE =
  /(root cause|the (issue|problem|bug|culprit) (was|is|turned out)|turns out|culprit|the fix (was|is)|that fixed|fixed the|finally works|now works|got it working|the real problem)/i;

/** Sessions created by captains-log itself start with this marker and are excluded. */
export const SELF_MARKER = 'You are "Captain\'s Log"';

function textOf(content: string | ContentBlock[] | undefined): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('\n');
}

function clean(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function trunc(s: string, n: number): string {
  const c = clean(s);
  return c.length <= n ? c : c.slice(0, n - 1) + '…';
}

/**
 * Parse one main-session transcript into a SessionDigest.
 * Returns null for unparseable/empty files and for captains-log's own LLM runs.
 */
export async function parseSessionFile(file: string, projectDir: string): Promise<SessionDigest | null> {
  const timestamps: number[] = [];
  let cwd = '';
  let gitBranch: string | undefined;
  let entrypoint = '';
  let firstUserUuid: string | undefined;
  let title = '';
  const prompts: { text: string; at: string }[] = [];
  const commands: string[] = [];
  const errorTexts: string[] = [];
  let interruptions = 0;
  let errors = 0;
  const assistantEntries: RawEntry[] = [];

  const rl = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let e: RawEntry;
    try {
      e = JSON.parse(line) as RawEntry;
    } catch {
      continue; // malformed line — skip, don't fail the session
    }
    if (e.timestamp) {
      const t = Date.parse(e.timestamp);
      if (!Number.isNaN(t)) timestamps.push(t);
    }
    if (e.type === 'summary' && typeof e.summary === 'string') {
      title = e.summary; // last one wins (compaction may write several)
      continue;
    }
    if (e.isSidechain) continue;

    if (e.type === 'user') {
      if (!cwd && e.cwd) cwd = e.cwd;
      if (!gitBranch && e.gitBranch) gitBranch = e.gitBranch;
      if (!entrypoint && e.entrypoint) entrypoint = e.entrypoint;
      if (!firstUserUuid && e.uuid) firstUserUuid = e.uuid;
      const content = e.message?.content;
      const blocks = Array.isArray(content) ? content : [];
      const toolResults = blocks.filter((b) => b.type === 'tool_result');
      if (toolResults.length > 0) {
        for (const tr of toolResults) {
          if (tr.is_error) {
            errors++;
            const t = trunc(typeof tr.content === 'string' ? tr.content : textOf(tr.content), 220);
            if (t) errorTexts.push(t);
          }
        }
        continue;
      }
      const text = typeof content === 'string' ? content : textOf(content);
      const trimmed = text.trimStart();
      if (!trimmed) continue;
      if (trimmed.startsWith('[Request interrupted')) {
        interruptions++;
        continue;
      }
      if (trimmed.includes('<command-name>')) {
        const m = /<command-name>([^<]+)<\/command-name>/.exec(trimmed);
        if (m) commands.push(m[1].trim());
        continue;
      }
      if (/^<(local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|command-message|command-args)/.test(trimmed)) {
        continue;
      }
      if (e.isMeta) continue;
      prompts.push({ text, at: e.timestamp ?? '' });
      continue;
    }

    if (e.type === 'assistant') {
      assistantEntries.push(e);
    }
    // other types (system, file-history-snapshot, mode, last-prompt, queue-operation…) ignored
  }

  if (timestamps.length === 0) return null;
  if (prompts.length > 0 && prompts[0].text.trimStart().startsWith(SELF_MARKER)) return null;

  // Streaming can write several entries per API call sharing a requestId.
  // Usage is summed from the last entry per requestId; content blocks are
  // collected from all entries with per-block dedupe (covers both cumulative
  // and one-entry-per-block log shapes).
  const lastByReq = new Map<string, number>();
  assistantEntries.forEach((e, i) => {
    if (e.requestId) lastByReq.set(e.requestId, i);
  });

  const toolCounts: Record<string, number> = {};
  const filesTouched = new Set<string>();
  const models = new Set<string>();
  const turnIds = new Set<string>();
  const assistantTexts: { text: string; at: string }[] = [];
  const seenToolUseIds = new Set<string>();
  const seenTextKeys = new Set<string>();
  let inputTokens = 0;
  let outputTokens = 0;

  assistantEntries.forEach((e, i) => {
    const m = e.message;
    if (!m || m.model === '<synthetic>') return;
    if (m.model) models.add(m.model);
    turnIds.add(e.requestId ?? e.uuid ?? String(i));

    if ((!e.requestId || lastByReq.get(e.requestId) === i) && m.usage) {
      inputTokens += (m.usage.input_tokens ?? 0) + (m.usage.cache_creation_input_tokens ?? 0);
      outputTokens += m.usage.output_tokens ?? 0;
    }

    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b.type === 'tool_use' && b.name) {
        if (b.id && seenToolUseIds.has(b.id)) continue;
        if (b.id) seenToolUseIds.add(b.id);
        toolCounts[b.name] = (toolCounts[b.name] ?? 0) + 1;
        const input = (b.input ?? {}) as Record<string, unknown>;
        if (FILE_EDIT_TOOLS.has(b.name) && typeof input.file_path === 'string') {
          filesTouched.add(input.file_path);
        }
      } else if (b.type === 'text' && b.text && b.text.trim()) {
        const key = (e.requestId ?? e.uuid ?? '') + '|' + b.text.slice(0, 80);
        if (seenTextKeys.has(key)) continue;
        seenTextKeys.add(key);
        assistantTexts.push({ text: b.text, at: e.timestamp ?? '' });
      }
    }
  });

  timestamps.sort((a, b) => a - b);
  let activeMs = 0;
  for (let i = 1; i < timestamps.length; i++) {
    const gap = timestamps[i] - timestamps[i - 1];
    if (gap > 0 && gap <= IDLE_GAP_MS) activeMs += gap;
  }

  const exchanges = buildExchanges(prompts, errorTexts, assistantTexts);

  const id = basename(file, '.jsonl');
  return {
    id,
    file,
    project: cwd ? basename(cwd) : projectDir.replace(/^-/, '').split('-').pop() ?? projectDir,
    cwd: cwd || projectDir,
    gitBranch,
    title: title || (prompts[0] ? trunc(prompts[0].text, 90) : '(commands only)'),
    start: new Date(timestamps[0]).toISOString(),
    end: new Date(timestamps[timestamps.length - 1]).toISOString(),
    activeMinutes: Math.round(activeMs / 60000),
    humanPrompts: prompts.length,
    assistantTurns: turnIds.size,
    interruptions,
    errors,
    toolCounts,
    filesTouched: [...filesTouched],
    commands,
    models: [...models],
    subagents: countSubagentFiles(file),
    tokens: { input: inputTokens, output: outputTokens },
    exchanges,
    // headless one-shot runs (claude -p / SDK) aren't interactive work sessions
    trivial: prompts.length === 0 || entrypoint === 'sdk-cli',
    forkKey: firstUserUuid,
    forks: 0,
  };
}

/** Pick the excerpts most likely to show real collaboration: steering, errors, fixes. */
function buildExchanges(
  prompts: { text: string; at: string }[],
  errorTexts: string[],
  assistantTexts: { text: string; at: string }[],
): Exchange[] {
  const head: Exchange[] = [];
  const middle: Exchange[] = [];
  const tail: Exchange[] = [];

  if (prompts[0]) {
    head.push({ kind: 'first-prompt', role: 'human', text: trunc(prompts[0].text, 600), at: prompts[0].at });
  }

  const rest = prompts.slice(1);
  const corrections = rest.filter((p) => CORRECTION_RE.test(p.text.trim()));
  for (const c of corrections.slice(0, 5)) {
    middle.push({ kind: 'correction', role: 'human', text: trunc(c.text, 300), at: c.at });
  }

  const bigAsks = rest
    .filter((p) => !CORRECTION_RE.test(p.text.trim()) && clean(p.text).length >= 200)
    .slice(0, 2);
  for (const p of bigAsks) {
    middle.push({ kind: 'prompt', role: 'human', text: trunc(p.text, 300), at: p.at });
  }

  const seenErr = new Set<string>();
  for (const t of errorTexts) {
    const key = t.slice(0, 60);
    if (seenErr.has(key)) continue;
    seenErr.add(key);
    middle.push({ kind: 'error', role: 'tool', text: t });
    if (seenErr.size >= 3) break;
  }

  for (const r of assistantTexts.filter((t) => RESOLUTION_RE.test(t.text)).slice(0, 2)) {
    middle.push({ kind: 'resolution', role: 'assistant', text: trunc(r.text, 300), at: r.at });
  }

  const last = assistantTexts[assistantTexts.length - 1];
  if (last) {
    tail.push({ kind: 'outcome', role: 'assistant', text: trunc(last.text, 500), at: last.at });
  }

  middle.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));
  return [...head, ...middle, ...tail].slice(0, 12);
}
