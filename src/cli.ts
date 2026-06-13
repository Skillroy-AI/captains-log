import { Command } from 'commander';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildRangeDigest } from './digest.js';
import { buildPrompt, runEngine, type Engine, type LlmOptions } from './llm.js';
import { digestMarkdown, fmtDay, sessionTableMarkdown, statsMarkdown } from './render.js';
import { resolveProjectsDir } from './scan.js';

interface CommonOpts {
  days: string;
  since?: string;
  until?: string;
  claudeDir?: string;
  project: string[];
  includeTrivial?: boolean;
}

function collect(value: string, prev: string[]): string[] {
  return prev.concat(value);
}

function parseDay(s: string, endOfDay = false): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new Error(`invalid date "${s}" — expected YYYY-MM-DD`);
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (endOfDay) d.setHours(23, 59, 59, 999);
  return d;
}

function resolveRange(opts: CommonOpts): { since: Date; until: Date } {
  const until = opts.until ? parseDay(opts.until, true) : new Date();
  let since: Date;
  if (opts.since) {
    since = parseDay(opts.since);
  } else {
    const days = Math.max(1, parseInt(opts.days, 10) || 7);
    since = new Date();
    since.setHours(0, 0, 0, 0);
    since.setDate(since.getDate() - (days - 1));
  }
  return { since, until };
}

function addCommonOptions(cmd: Command): Command {
  return cmd
    .option('--days <n>', 'look back N days (ignored if --since given)', '7')
    .option('--since <date>', 'start date, YYYY-MM-DD')
    .option('--until <date>', 'end date, YYYY-MM-DD (default: now)')
    .option('--claude-dir <path>', 'Claude data dir (default: $CLAUDE_CONFIG_DIR or ~/.claude)')
    .option('-P, --project <name>', 'only include projects matching this substring (repeatable)', collect, [])
    .option('--include-trivial', 'include sessions that contain no real prompts');
}

const program = new Command();
program
  .name('captains-log')
  .description("Summarize your Claude Code history: work accomplished + the human<->AI collaboration moments worth telling.")
  .version('0.1.0');

addCommonOptions(program.command('list'))
  .description('list sessions found in the timeframe (no LLM call)')
  .action(async (opts: CommonOpts) => {
    const { since, until } = resolveRange(opts);
    const projectsDir = resolveProjectsDir(opts.claudeDir);
    const d = await buildRangeDigest(projectsDir, {
      since,
      until,
      projects: opts.project,
      includeTrivial: opts.includeTrivial,
      maxChars: Number.MAX_SAFE_INTEGER,
    });
    if (d.sessions.length === 0) {
      console.log(`No sessions found between ${fmtDay(since.toISOString())} and ${fmtDay(until.toISOString())} in ${projectsDir}`);
      return;
    }
    const pad = (s: string, n: number) => (s.length >= n ? s.slice(0, n - 2) + '… ' : s.padEnd(n));
    console.log(pad('DATE', 11) + pad('PROJECT', 30) + pad('MIN', 6) + pad('PROMPTS', 9) + 'TITLE');
    for (const s of d.sessions) {
      console.log(
        pad(fmtDay(s.start), 11) +
          pad(s.project, 30) +
          pad(String(s.activeMinutes), 6) +
          pad(String(s.humanPrompts), 9) +
          (s.title.length > 70 ? s.title.slice(0, 69) + '…' : s.title),
      );
    }
    console.log(`\n${d.sessions.length} session(s)` + (d.droppedTrivial ? ` (+${d.droppedTrivial} trivial excluded — use --include-trivial to show)` : ''));
  });

interface SummarizeOpts extends CommonOpts {
  out?: string;
  model?: string;
  engine: Engine;
  llm: boolean;
  linkedin?: boolean;
  audience: 'internal' | 'public';
  maxDigestChars: string;
  dumpDigest?: boolean;
}

addCommonOptions(program.command('summarize', { isDefault: true }))
  .description('generate the work summary (default command)')
  .option('-o, --out <file>', 'output markdown file (default: out/captains-log-<range>.md)')
  .option('-m, --model <model>', 'model for the summary (default: your claude CLI default)')
  .option('--engine <engine>', 'cli (claude -p, no API key needed) or api (Anthropic SDK)', 'cli')
  .option('--no-llm', 'skip the LLM: emit the raw digest markdown only')
  .option('--linkedin', 'include a LinkedIn post draft')
  .option('--audience <audience>', 'internal | public (public redacts proprietary detail)', 'internal')
  .option('--max-digest-chars <n>', 'budget for the digest fed to the LLM', '60000')
  .option('--dump-digest', 'also write the exact LLM prompt next to the output file')
  .action(async (opts: SummarizeOpts) => {
    const { since, until } = resolveRange(opts);
    const projectsDir = resolveProjectsDir(opts.claudeDir);
    console.log(`Scanning ${projectsDir} for sessions ${fmtDay(since.toISOString())} → ${fmtDay(until.toISOString())}…`);

    const d = await buildRangeDigest(projectsDir, {
      since,
      until,
      projects: opts.project,
      includeTrivial: opts.includeTrivial,
      maxChars: Math.max(5000, parseInt(opts.maxDigestChars, 10) || 60000),
    });
    if (d.sessions.length === 0) {
      console.log('No sessions in range — nothing to summarize.');
      return;
    }
    console.log(`Found ${d.sessions.length} session(s) across ${new Set(d.sessions.map((s) => s.project)).size} project(s).`);

    const range = `${fmtDay(d.since)}-to-${fmtDay(d.until)}`;
    const outFile = opts.out ?? join('out', `captains-log-${range}.md`);
    mkdirSync(dirname(outFile), { recursive: true });

    let report: string;
    if (!opts.llm) {
      report = digestMarkdown(d);
    } else {
      const llmOpts: LlmOptions = {
        engine: opts.engine,
        model: opts.model,
        linkedin: opts.linkedin,
        audience: opts.audience,
      };
      const prompt = buildPrompt(d, llmOpts);
      if (opts.dumpDigest) {
        const dumpFile = outFile.replace(/\.md$/, '') + '.prompt.txt';
        writeFileSync(dumpFile, prompt);
        console.log(`Wrote LLM prompt to ${dumpFile}`);
      }
      console.log(
        `Asking Claude for the narrative (engine: ${opts.engine}${opts.model ? `, model: ${opts.model}` : ''}, digest: ${Math.round(prompt.length / 1000)}k chars)…`,
      );
      const narrative = await runEngine(prompt, llmOpts);
      report = [
        narrative,
        '',
        '---',
        '',
        statsMarkdown(d),
        '',
        sessionTableMarkdown(d),
        '',
        `<sub>Generated by captains-log on ${fmtDay(d.generatedAt)} from ${d.sessions.length} session transcript(s). Review before sharing.</sub>`,
      ].join('\n');
    }

    writeFileSync(outFile, report);
    console.log(`\nSaved to ${outFile}\n`);
    console.log(report);
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
