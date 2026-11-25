import { join, resolve } from "path";
import { cfg } from "./config.js";
import { contractPath } from "./contracts.js";
import { readEcosystem, readRepoContract, repoRoot } from "./ecosystem.js";
import { invalidParams } from "./errors.js";
import { safeRead } from "./fsutil.js";
import { assertSafePath, parseAnyPath, resolveStoredDir, toCanonicalPath, type LocalPathResult } from "./paths.js";

// ─── Reading documents from this repo or others ──────────────────────────────

/**
 * The `.context/` folder of a repo given by ecosystem name, or by a relative
 * or absolute path (any notation: C:\..., \\wsl.localhost\..., /mnt/c/...).
 */
export async function contextRootOf(repo: string): Promise<string> {
  const ecosystem = await readEcosystem();
  const entry = ecosystem.repos[repo];
  const resolved: LocalPathResult = entry
    ? repoRoot(repo, entry)
    : parseAnyPath(repo)
      ? resolveStoredDir(toCanonicalPath(repo) ?? repo, `path "${repo}"`)
      : { path: resolve(cfg().cwd, repo) };
  if ("error" in resolved) throw invalidParams(resolved.error);
  return join(resolved.path, ".context");
}

export function contextPath(root: string, domain: string, component?: string): string {
  const base = join(root, domain);
  return component ? join(base, `${component}.md`) : base;
}

/** `<domain>/<component>.md` from another repo's `.context/`, or this repo's when `repo` is omitted. */
export async function readContextFile(
  repo: string | undefined,
  domain: string,
  component: string
): Promise<string> {
  const root = repo === undefined ? cfg().contextRoot : await contextRootOf(repo);
  const path = contextPath(root, domain, component);
  assertSafePath(path, [root]);
  const content = await safeRead(path);
  if (!content) {
    throw invalidParams(`No file found: ${repo ?? "this repo"}/.context/${domain}/${component}.md`);
  }
  return content;
}

/**
 * Find a contract: this repo's contracts first, then every ecosystem repo
 * that exposes "contracts". `source` is "local" or the providing repo.
 */
export async function findContract(domain: string): Promise<{ content: string; source: string }> {
  const localPath = contractPath(domain);
  assertSafePath(localPath, [cfg().contractsRoot]);
  const localContent = await safeRead(localPath);
  if (localContent) return { content: localContent, source: "local" };

  const ecosystem = await readEcosystem();
  const unreachable: string[] = [];
  for (const [repoName, entry] of Object.entries(ecosystem.repos)) {
    if (!entry.exposes.includes("contracts")) continue;
    const result = await readRepoContract(repoName, entry, domain);
    if ("error" in result) {
      unreachable.push(result.error);
      continue;
    }
    if (result.content) return { content: result.content, source: repoName };
  }

  const available = Object.entries(ecosystem.repos)
    .filter(([, e]) => e.exposes.includes("contracts"))
    .map(([n]) => n);
  const hint =
    available.length > 0
      ? ` Ecosystem repos with contracts: ${available.join(", ")}.`
      : " No ecosystem repos expose contracts. Use bridge_register to add repos.";
  const unreachableHint =
    unreachable.length > 0
      ? `\nUnreachable from this environment (not searched):\n${unreachable.map((u) => `  - ${u}`).join("\n")}`
      : "";
  throw invalidParams(`No contract found for "${domain}" in local or ecosystem repos.${hint}${unreachableHint}`);
}
