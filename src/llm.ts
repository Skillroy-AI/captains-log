import { spawn } from 'node:child_process';
import { formatSessionForLLM, fmtDay } from './render.js';
import type { RangeDigest } from './types.js';

export type Engine = 'cli' | 'api';

export interface LlmOptions {
  engine: Engine;
  model?: string;
  linkedin?: boolean;
  audience: 'internal' | 'public';
  timeoutMs?: number;
}

export function buildPrompt(d: RangeDigest, opts: LlmOptions): string {
  const since = fmtDay(d.since);
  const until = fmtDay(d.until);
  const projects = new Set(d.sessions.map((s) => s.project));

  const publicNote =
    opts.audience === 'public'
      ? `\nAUDIENCE IS PUBLIC: omit company names, internal codenames, client names, file paths, and anything proprietary. Describe the work generically ("a React integration", "an internal tool") while keeping the story concrete.`
      : '';

  const linkedinSection = opts.linkedin
    ? `\n## LinkedIn draft\nFirst person ("I"). 120–180 words. Open with a hook line, tell ONE specific collaboration story from the digest, end with a takeaway about working with AI as a pair-programmer. Honest tone — no buzzword salad, no humble-bragging, at most 3 hashtags.${opts.audience === 'public' ? ' No proprietary identifiers.' : ''}`
    : '';

  // First line doubles as the self-exclusion marker (parse.ts skips sessions
  // whose opening prompt starts with it), so summarizer runs never pollute
  // future summaries.
  return `You are "Captain's Log", a tool that turns Claude Code session digests into a developer's work summary.

INPUT: digests of ${d.sessions.length} coding session(s) between ${since} and ${until} across ${projects.size} project(s). Each session lists hard facts plus real conversation excerpts:
- [first-prompt] the human's opening request
- [prompt] a substantial mid-session request
- [correction] the human steering or redirecting the AI — these are collaboration gold
- [error] a tool/build/test failure the pair hit
- [resolution] the AI explaining a root cause or fix
- [outcome] the AI's final message of the session
"interruptions (user hit Esc)" means the human actively stopped the AI mid-action to redirect it.

TASK: Write a GitHub-flavored Markdown document with exactly these sections, in this order, and nothing outside them (no preamble, no closing remarks):

# Captain's Log — ${since} to ${until}

## TL;DR
3–5 bullets. Concrete and specific: what shipped, what was built, what was wrestled with.

## What got done
Grouped by project. Ground every claim in the digest — never invent features, never inflate. If a session's purpose is unclear from the digest, say what's observable (files touched, errors fixed) rather than guessing.

## Challenges & collaboration highlights
2–4 short vignettes. Each one: what was being built, what went sideways or got interesting, how the human steered (quote a short real fragment from a [correction] or [first-prompt] when it shows judgment, taste, or a course-change) and how the AI executed or recovered, and how it ended. Dead ends and pivots are worth telling — that's the point of this section. Pick the sessions with the richest mix of corrections, errors, and interruptions.
${linkedinSection}

STYLE RULES:
- Address the developer as "you" in the main sections.
- Use concrete numbers from the digest (sessions, hours, files, errors) where they add weight.
- No filler praise, no "leveraged", no "delved".
- Quotes must be verbatim fragments from the digest, one sentence max.
- If the digest is thin for a claim, say so plainly instead of padding.${publicNote}

--- DIGEST ---

${d.sessions.map((s, i) => formatSessionForLLM(s, i)).join('\n\n')}
${d.truncated ? '\n(Note: digest was truncated to fit budget; some sessions/excerpts omitted.)' : ''}`;
}

export async function runEngine(prompt: string, opts: LlmOptions): Promise<string> {
  return opts.engine === 'api' ? runApi(prompt, opts) : runClaudeCli(prompt, opts);
}

/**
 * Default engine: shells out to the locally installed `claude` CLI in print
 * mode. Uses whatever account/model the user is already logged in with — no
 * API key needed, works identically on a work machine.
 */
async function runClaudeCli(prompt: string, opts: LlmOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'text'];
    if (opts.model) args.push('--model', opts.model);
    const child = spawn('claude', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timeoutMs = opts.timeoutMs ?? 900_000;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`claude -p timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`failed to launch \`claude\` CLI (${e.message}) — is Claude Code installed?`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`claude -p exited with code ${code}: ${err.slice(0, 500)}`));
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

/** Alternative engine: Anthropic API via the official SDK (needs ANTHROPIC_API_KEY). */
async function runApi(prompt: string, opts: LlmOptions): Promise<string> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic();
  const model = opts.model ?? 'claude-opus-4-8';
  const stream = client.messages.stream({
    model,
    max_tokens: 32000,
    // adaptive thinking is unsupported on Haiku-tier models
    ...(model.includes('haiku') ? {} : { thinking: { type: 'adaptive' as const } }),
    messages: [{ role: 'user', content: prompt }],
  });
  const msg = await stream.finalMessage();
  if (msg.stop_reason === 'refusal') {
    throw new Error('API request was refused (stop_reason: refusal)');
  }
  return msg.content
    .filter((b) => b.type === 'text')
    .map((b) => (b as { text: string }).text)
    .join('\n')
    .trim();
}
