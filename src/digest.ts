import { parseSessionFile } from './parse.js';
import { formatSessionForLLM } from './render.js';
import { findSessionFiles } from './scan.js';
import type { RangeDigest, SessionDigest } from './types.js';

export interface DigestOptions {
  since: Date;
  until: Date;
  projects?: string[];
  includeTrivial?: boolean;
  maxChars: number;
}

export async function buildRangeDigest(projectsDir: string, opts: DigestOptions): Promise<RangeDigest> {
  // mtime prefilter: a file last written before `since` can't overlap the range
  const refs = findSessionFiles(projectsDir).filter((r) => r.mtimeMs >= opts.since.getTime());

  const candidates: SessionDigest[] = [];
  for (const ref of refs) {
    let s: SessionDigest | null = null;
    try {
      s = await parseSessionFile(ref.file, ref.projectDir);
    } catch {
      // unreadable file — skip
    }
    if (!s) continue;
    if (Date.parse(s.start) > opts.until.getTime() || Date.parse(s.end) < opts.since.getTime()) continue;
    if (
      opts.projects?.length &&
      !opts.projects.some(
        (p) => s!.cwd.toLowerCase().includes(p.toLowerCase()) || s!.project.toLowerCase().includes(p.toLowerCase()),
      )
    ) {
      continue;
    }
    candidates.push(s);
  }

  // Resumed/forked conversations are full copies sharing the same first user
  // uuid — keep only the thread with the latest end so work isn't double-counted.
  const byFork = new Map<string, SessionDigest[]>();
  for (const s of candidates) {
    const key = s.forkKey ?? s.id;
    const group = byFork.get(key);
    if (group) group.push(s);
    else byFork.set(key, [s]);
  }
  let droppedTrivial = 0;
  const sessions: SessionDigest[] = [];
  for (const group of byFork.values()) {
    group.sort((a, b) => Date.parse(b.end) - Date.parse(a.end));
    const best = group[0];
    best.forks = group.length - 1;
    if (best.trivial && !opts.includeTrivial) {
      droppedTrivial++;
      continue;
    }
    sessions.push(best);
  }
  sessions.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));

  const truncated = shrinkToBudget(sessions, opts.maxChars);

  return {
    since: opts.since.toISOString(),
    until: opts.until.toISOString(),
    generatedAt: new Date().toISOString(),
    projectsDir,
    sessions,
    droppedTrivial,
    truncated,
  };
}

/**
 * Keep the digest under maxChars so the LLM prompt stays sane:
 * first trim each session's middle exchanges, then drop the shortest sessions.
 */
function shrinkToBudget(sessions: SessionDigest[], maxChars: number): boolean {
  const size = () => sessions.map((s, i) => formatSessionForLLM(s, i)).join('\n').length;
  let truncated = false;

  for (const keep of [8, 4, 2, 0]) {
    if (size() <= maxChars) break;
    truncated = true;
    for (const s of sessions) {
      const head = s.exchanges.filter((e) => e.kind === 'first-prompt');
      const tail = s.exchanges.filter((e) => e.kind === 'outcome');
      const mid = s.exchanges.filter((e) => e.kind !== 'first-prompt' && e.kind !== 'outcome').slice(0, keep);
      s.exchanges = [...head, ...mid, ...tail];
    }
  }
  while (size() > maxChars && sessions.length > 1) {
    truncated = true;
    let minI = 0;
    for (let i = 1; i < sessions.length; i++) {
      if (sessions[i].activeMinutes < sessions[minI].activeMinutes) minI = i;
    }
    sessions.splice(minI, 1);
  }
  return truncated;
}
