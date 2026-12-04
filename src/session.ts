import { randomBytes } from "crypto";

// ─── This process's session ──────────────────────────────────────────────────
//
// A bridge process signs what it writes with a short random tag
// (`<repo>#<4 hex>`), and, when it runs under a Claude Code session, with
// that session's id (`agent`): the key that joins bus and changelog activity
// to the agent's own logs. Both are computed on first use, never at import.

let suffix: string | null = null;

export function processSuffix(): string {
  return (suffix ??= randomBytes(2).toString("hex"));
}

const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

/**
 * The Claude Code session this process runs under (CLAUDE_CODE_SESSION_ID),
 * if any. A bridge started from Windows through wsl.exe only sees it when
 * WSLENV forwards it (`CLAUDE_CODE_SESSION_ID/u`).
 */
export function currentAgent(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const id = env.CLAUDE_CODE_SESSION_ID?.trim();
  return id && AGENT_RE.test(id) ? id : undefined;
}
