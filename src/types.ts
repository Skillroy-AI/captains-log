/** Loose model of one line in a ~/.claude/projects transcript (.jsonl). */
export interface RawEntry {
  type?: string;
  uuid?: string;
  entrypoint?: string;
  parentUuid?: string | null;
  timestamp?: string;
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  version?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  requestId?: string;
  message?: RawMessage;
  summary?: string;
  leafUuid?: string;
  toolUseResult?: unknown;
}

export interface RawMessage {
  role?: string;
  model?: string;
  id?: string;
  content?: string | ContentBlock[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

export interface ContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string | ContentBlock[];
  is_error?: boolean;
}

export type ExchangeKind =
  | 'first-prompt' // the opening human request
  | 'prompt'       // a substantial mid-session human request
  | 'correction'   // the human redirecting/steering the AI
  | 'error'        // a tool failure the pair had to work through
  | 'resolution'   // assistant text describing a root cause / fix
  | 'outcome';     // final assistant message of the session

export interface Exchange {
  kind: ExchangeKind;
  role: 'human' | 'assistant' | 'tool';
  text: string;
  at?: string;
}

export interface SessionDigest {
  id: string;
  file: string;
  project: string;
  cwd: string;
  gitBranch?: string;
  title: string;
  start: string;
  end: string;
  activeMinutes: number;
  humanPrompts: number;
  assistantTurns: number;
  interruptions: number;
  errors: number;
  toolCounts: Record<string, number>;
  filesTouched: string[];
  commands: string[];
  models: string[];
  subagents: number;
  tokens: { input: number; output: number };
  exchanges: Exchange[];
  trivial: boolean;
  /** UUID of the first user entry — identical across fork/resume copies of one conversation. */
  forkKey?: string;
  /** Number of sibling fork files deduped away (resumed/branched copies of this thread). */
  forks: number;
}

export interface RangeDigest {
  since: string;
  until: string;
  generatedAt: string;
  projectsDir: string;
  sessions: SessionDigest[];
  droppedTrivial: number;
  truncated: boolean;
}
