import { join, resolve } from "path";
import { homedir } from "os";

// ─── Config ──────────────────────────────────────────────────────────────────
//
// Every root the bridge reads or writes, derived from the environment and the
// working directory. The MCP server loads it once at start-up; the CLI may
// replace it (e.g. `--repo <path>`) before running an operation.

export interface Config {
  /** Repo root the bridge acts for (the server's cwd, or the CLI's resolved repo). */
  cwd: string;
  contextRoot: string;
  contractsRoot: string;
  manifestPath: string;
  ecosystemRoot: string;
  ecosystemPath: string;
  changelogPath: string;
  ecosystemLockPath: string;
  busRoot: string;
}

/**
 * A variable's value, or undefined when empty or when a host passed an
 * optional setting through unfilled (an MCPB `${user_config.x}` placeholder).
 */
function envValue(v: string | undefined): string | undefined {
  return v && !/^\$\{user_config\.[^}]*\}$/.test(v.trim()) ? v : undefined;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): Config {
  const contextRoot = resolve(envValue(env.CONTEXT_ROOT) ?? join(cwd, ".context"));
  const ecosystemRoot = resolve(envValue(env.ECOSYSTEM_ROOT) ?? join(homedir(), ".context-bridge"));
  return {
    cwd,
    contextRoot,
    contractsRoot: resolve(envValue(env.CONTRACTS_ROOT) ?? join(contextRoot, "contracts")),
    manifestPath: join(contextRoot, "manifest.json"),
    ecosystemRoot,
    ecosystemPath: join(ecosystemRoot, "ecosystem.json"),
    changelogPath: join(ecosystemRoot, "changelog.jsonl"),
    ecosystemLockPath: join(ecosystemRoot, "ecosystem.lock"),
    busRoot: join(ecosystemRoot, "bus"),
  };
}

// Loaded on first use, not at import: importing the library (e.g. the
// observer) must not read the environment or the working directory.
let current: Config | null = null;

export function cfg(): Config {
  return (current ??= loadConfig());
}

export function setConfig(next: Config): void {
  current = next;
}

/** The repo root that owns CONTEXT_ROOT. */
export function ownRepoRoot(): string {
  return resolve(cfg().contextRoot, "..");
}

/**
 * Skills shipped with this MCP server (relative to compiled dist/config.js).
 * A function, not a constant: computing it at load would break importers
 * that bundle this package as CommonJS, where import.meta.dirname is unset.
 */
export function skillsSource(): string {
  return resolve(import.meta.dirname, "..", ".claude", "skills");
}
export const BRIDGE_SKILLS = ["context-reader", "context-feeder", "context-bridge"];
