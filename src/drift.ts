import type { ChangelogLine } from "./changelog.js";
import { entryTopic, isSubscribed, type Subscriptions } from "./bus/topics.js";
import { readRepoContract } from "./ecosystem.js";
import type { PathEnv } from "./paths.js";
import { listPublishedSkills, providerContextRoot, type InstalledSkill } from "./skills.js";
import { extractVersion } from "./text.js";
import type { Ecosystem, EcosystemEntry } from "./types.js";

// ─── Version drift (read-only) ───────────────────────────────────────────────
//
// What a repo consumed (contract pins, installed skills) against what the
// providers publish now. Shared by bridge_changes and the observer.

export type DriftStatus =
  | "current"      // same version as consumed
  | "drift"        // the provider publishes another version
  | "unversioned"  // the provider's file has no parseable version
  | "orphan"       // the provider is no longer registered
  | "missing"      // the provider no longer has the contract or skill
  | "unreachable"  // the provider's folder can't be read from here
  | "unchecked";   // the observer was told not to read repo folders

export interface ContractDrift {
  contract: string;
  from: string;
  version: string;
  consumedAt: string;
  current: string | null;
  status: DriftStatus;
  reason?: string;
}

export interface SkillDrift {
  name: string;
  from: string;
  version: string | null;
  current: string | null;
  status: DriftStatus;
  reason?: string;
}

export interface Drift {
  contracts: ContractDrift[];
  skills: SkillDrift[];
}

/**
 * `mayRead` (observer): whether a provider's folder may be opened; a refused
 * one is never touched and its items come back "unchecked".
 */
export async function computeDrift(
  ecosystem: Ecosystem,
  repo: string,
  installed: Record<string, InstalledSkill>,
  env?: PathEnv,
  mayRead: (repo: string) => boolean = () => true
): Promise<Drift> {
  const contracts: ContractDrift[] = [];
  for (const [contract, pin] of Object.entries(ecosystem.repos[repo]?.consumedVersions ?? {})) {
    const base = { contract, from: pin.source, version: pin.version, consumedAt: pin.consumedAt, current: null };
    const source = ecosystem.repos[pin.source];
    if (!source) {
      contracts.push({ ...base, status: "orphan" });
      continue;
    }
    if (!mayRead(pin.source)) {
      contracts.push({ ...base, status: "unchecked" });
      continue;
    }
    let read: Awaited<ReturnType<typeof readRepoContract>>;
    try {
      read = await readRepoContract(pin.source, source, contract, env);
    } catch (err) {
      // e.g. a pin whose name isn't a plain file name: report it, check the rest
      read = { error: err instanceof Error ? err.message : String(err) };
    }
    if ("error" in read) {
      contracts.push({ ...base, status: "unreachable", reason: read.error });
      continue;
    }
    if (!read.content) {
      contracts.push({ ...base, status: "missing" });
      continue;
    }
    const current = extractVersion(read.content);
    contracts.push({
      ...base,
      current,
      status: current === null ? "unversioned" : current === pin.version ? "current" : "drift",
    });
  }

  const skills: SkillDrift[] = [];
  for (const [name, inst] of Object.entries(installed)) {
    const base = { name, from: inst.from, version: inst.version, current: null };
    if (ecosystem.repos[inst.from] && !mayRead(inst.from)) {
      skills.push({ ...base, status: "unchecked" });
      continue;
    }
    const provider = providerContextRoot(ecosystem, inst.from, env);
    if ("error" in provider) {
      skills.push({ ...base, status: ecosystem.repos[inst.from] ? "unreachable" : "orphan", reason: provider.error });
      continue;
    }
    const published = (await listPublishedSkills(provider.path)).find((p) => p.name === name);
    if (!published) {
      skills.push({ ...base, status: "missing" });
      continue;
    }
    skills.push({
      ...base,
      current: published.version,
      status: published.version === inst.version ? "current" : "drift",
    });
  }
  return { contracts, skills };
}

/**
 * Changelog entries from other repos that `repo` subscribes to and hasn't
 * seen with bridge_changes. The cursor is a line position, immune to clock
 * skew between the Windows host and WSL2 VMs; an explicit `since`, a repo
 * that never checked, or a truncated changelog falls back to timestamps.
 * `since` in the result is the date shown as "since".
 */
export function unseenChanges(
  entries: ChangelogLine[],
  lineCount: number,
  repo: string,
  entry: EcosystemEntry | undefined,
  subs: Subscriptions,
  since?: string
): { relevant: ChangelogLine[]; since: string } {
  const lineCursor =
    !since && entry?.changelogCursor !== undefined && entry.changelogCursor <= lineCount
      ? entry.changelogCursor
      : undefined;
  const cursor = since ?? entry?.lastCheckedAt ?? "1970-01-01T00:00:00Z";
  const isNew = (e: ChangelogLine) => (lineCursor !== undefined ? e.line >= lineCursor : e.timestamp > cursor);
  const relevant = entries.filter((e) => {
    if (e.repo === repo || !isNew(e)) return false;
    const topic = entryTopic(e);
    return topic !== null && isSubscribed(subs, topic);
  });
  return { relevant, since: cursor };
}
