import { join, resolve } from "path";
import { cfg, ownRepoRoot } from "./config.js";
import { readEcosystem, updateEcosystem } from "./ecosystem.js";
import { invalidParams } from "./errors.js";
import { resolveStoredDir, toCanonicalPath, toLocalPath } from "./paths.js";

// ─── Registration ────────────────────────────────────────────────────────────
//
// Shared by bridge_register (MCP) and `beam register` (CLI, run by a human).

export interface RegisterInput {
  name: string;
  path: string;
  /** Domains advertised to other repos; may be empty (a mailbox-only identity). */
  exposes: string[];
  stack?: string;
  contractsPath?: string;
}

export interface RegisterResult {
  name: string;
  exposes: string[];
  stack?: string;
  /** Set when this replaced an earlier registration of the same name. */
  previous?: { path: string; exposes: string[] };
  /** Why the path can't be read from this environment, if it can't. */
  unreachable?: string;
}

export async function registerRepo(input: RegisterInput): Promise<RegisterResult> {
  const canonicalPath = toCanonicalPath(input.path);
  if (!canonicalPath) {
    throw invalidParams(`path must be absolute (got: "${input.path}"). Use an absolute path to the repo root.`);
  }

  // Contracts outside <repo>/.context/contracts must be recorded so other
  // repos can find them. Registering the current repo with a custom
  // cfg().contractsRoot fills this in automatically.
  let canonicalContracts: string | undefined;
  if (input.contractsPath) {
    canonicalContracts = toCanonicalPath(input.contractsPath) ?? undefined;
    if (!canonicalContracts) throw invalidParams(`contractsPath must be absolute (got: "${input.contractsPath}").`);
  } else {
    const local = toLocalPath(canonicalPath);
    const isCurrentRepo = "path" in local && resolve(local.path) === ownRepoRoot();
    if (isCurrentRepo && cfg().contractsRoot !== join(cfg().contextRoot, "contracts")) {
      canonicalContracts = toCanonicalPath(cfg().contractsRoot) ?? undefined;
    }
  }

  let previous: RegisterResult["previous"];
  await updateEcosystem((ecosystem) => {
    const before = ecosystem.repos[input.name];
    if (before) previous = { path: before.path, exposes: before.exposes };
    ecosystem.repos[input.name] = {
      // Re-registering must not reset this repo's pins and changelog cursor
      ...before,
      path: canonicalPath,
      contractsPath: canonicalContracts,
      exposes: input.exposes,
      stack: input.stack,
      // ...nor when it first joined
      registeredAt: before?.registeredAt ?? new Date().toISOString().slice(0, 10),
    };
    if (!canonicalContracts) delete ecosystem.repos[input.name].contractsPath;
  });

  const reach = resolveStoredDir(canonicalPath, `repo "${input.name}"`);
  return {
    name: input.name,
    exposes: input.exposes,
    ...(input.stack ? { stack: input.stack } : {}),
    ...(previous ? { previous } : {}),
    ...("error" in reach ? { unreachable: reach.error } : {}),
  };
}

/** Other names registered at the same folder as `path` (identity would be ambiguous). */
export async function namesAtPath(path: string, except: string): Promise<string[]> {
  const canonical = toCanonicalPath(path)?.toLowerCase();
  if (!canonical) return [];
  const eco = await readEcosystem();
  return Object.entries(eco.repos)
    .filter(([n, e]) => n !== except && e.path.toLowerCase() === canonical)
    .map(([n]) => n);
}

export function formatExposes(exposes: string[]): string {
  return exposes.length > 0 ? exposes.join(", ") : "nothing (mailbox only)";
}
