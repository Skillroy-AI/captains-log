import { existsSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

export interface SessionFileRef {
  /** Encoded project dir name, e.g. -Users-mikemills-Projects-foo */
  projectDir: string;
  file: string;
  mtimeMs: number;
}

/** Resolve the projects dir: --claude-dir > $CLAUDE_CONFIG_DIR > ~/.claude */
export function resolveProjectsDir(claudeDir?: string): string {
  const base = claudeDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(os.homedir(), '.claude');
  return join(base, 'projects');
}

/**
 * Main session transcripts are top-level <uuid>.jsonl files in each project dir.
 * Subagent transcripts (agent-*.jsonl, or <session-id>/subagents/*.jsonl) are skipped
 * here and counted separately per session.
 */
export function findSessionFiles(projectsDir: string): SessionFileRef[] {
  if (!existsSync(projectsDir)) {
    throw new Error(`Claude projects directory not found: ${projectsDir}`);
  }
  const refs: SessionFileRef[] = [];
  for (const dirent of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const projectPath = join(projectsDir, dirent.name);
    let files: string[];
    try {
      files = readdirSync(projectPath);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.jsonl') || f.startsWith('agent-')) continue;
      const full = join(projectPath, f);
      try {
        const st = statSync(full);
        if (st.isFile()) refs.push({ projectDir: dirent.name, file: full, mtimeMs: st.mtimeMs });
      } catch {
        // file vanished mid-scan; ignore
      }
    }
  }
  return refs;
}

/** Count subagent transcripts stored under <project>/<session-id>/subagents/ */
export function countSubagentFiles(sessionFile: string): number {
  const dir = sessionFile.replace(/\.jsonl$/, '');
  const subDir = join(dir, 'subagents');
  if (!existsSync(subDir)) return 0;
  try {
    return readdirSync(subDir).filter((f) => f.endsWith('.jsonl')).length;
  } catch {
    return 0;
  }
}
