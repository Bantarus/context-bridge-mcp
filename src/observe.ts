import { existsSync } from "fs";
import { stat } from "fs/promises";
import { join } from "path";
import { readChangelog as readChangelogFile, type ChangelogLine } from "./changelog.js";
import { computeDrift, unseenChanges, type ContractDrift, type DriftStatus, type SkillDrift } from "./drift.js";
import { readEcosystem as readEcosystemFile, repoContractsDir, repoRoot } from "./ecosystem.js";
import { BridgeError, invalidParams } from "./errors.js";
import { safeRead } from "./fsutil.js";
import { objectField } from "./manifest.js";
import { currentPathEnv, parseAnyPath, toCanonicalPath, type PathEnv } from "./paths.js";
import { buildPathRedactor } from "./redact.js";
import { listPublishedSkills, readInstalledSkills } from "./skills.js";
import { extractVersion } from "./text.js";
import type { Ecosystem, EcosystemEntry, Manifest } from "./types.js";
import { bodyOf } from "./bus/core.js";
import { Directory, directoryEntryOf, type DirectoryEntry, type Messaging } from "./bus/directory.js";
import {
  authorDir,
  BUS_NAME_RE,
  oneLine,
  SUBJECT_CHARS,
  type AckState,
  type Envelope,
  type Intent,
  type Priority,
  type ReceiptState,
  type Via,
} from "./bus/envelope.js";
import {
  advanceCursor,
  entriesAfter,
  FsTransport,
  type IndexedEnvelope,
  type LogIndex,
} from "./bus/fs-transport.js";
import { applyScan, legacyItems, topicOwners, type Routed } from "./bus/route.js";
import { emptyState, StateStore, type RepoState } from "./bus/state.js";
import { subscriptionsOf, type TopicDecl } from "./bus/topics.js";
import {
  findItem,
  inboxView,
  type AnyItem,
  mailCounts,
  threadItems,
  type InboxView,
  type MessageView,
  type ThreadView,
} from "./bus/view.js";

// ─── Observer (read-only) ────────────────────────────────────────────────────
//
// An ecosystem-wide view for the human: every repo's mail counts, pins and
// drift, the relations between repos, a merged timeline, and any repo's
// mailbox. It acts as no repo and changes nothing anyone sees:
//
//   - it never writes, never takes or waits on a lock, and never moves a
//     cursor, records a pin or sends a receipt;
//   - mail that sits past a repo's cursor is routed on a copy of its state,
//     so counts are what that repo's next bridge_inbox will show;
//   - every function takes the ecosystem root; importing this module reads
//     no environment and prints nothing;
//   - output is path-redacted: no registered repo's location appears in it
//     (message bodies and manifest descriptions included).
//
// It is exposed as `beam status | graph | log | peek` and as the library
// entry `context-bridge-mcp/observe` — deliberately not as an MCP tool:
// agents don't get a view of other repos' mail.

export const OBSERVER_FORMAT = 1;

export type PathKind = "drive" | "wsl" | "unc" | "posix";

/** Where a registered repo lives, as given to a `readRepos` predicate. Never its full path. */
export interface RepoLocation {
  name: string;
  /** As in `RepoStatus.env`: "C:", "E:", "wsl:<distro>", "posix", "unc" or "unknown". */
  env: string;
  kind: PathKind | null;
  /** Drive letter, for kind "drive". */
  drive?: string;
  /** Distro name, for kind "wsl". */
  distro?: string;
  /** Where its contracts live, when it registered them outside <repo>/.context/contracts. */
  contracts?: Omit<RepoLocation, "name" | "contracts">;
}

export interface ObserveOptions {
  /**
   * Which repo folders may be read (manifests, contracts, published skills).
   * Default true: all of them. false: none — only ECOSYSTEM_ROOT is read, so
   * no stopped WSL distro is woken. A function decides per repo; it is asked
   * at most once per repo per call, before any file of that repo is opened
   * or stat'ed. Fields that need a refused repo's folder are null or
   * "unchecked".
   */
  readRepos?: boolean | ((repo: RepoLocation) => boolean);
  /** How this process sees paths. Default: detected from the platform and WSL_DISTRO_NAME. */
  pathEnv?: PathEnv;
  /** Clock for expiry checks (ms). Default: now. */
  now?: number;
}

// ── Result shapes ──

export interface MailStatus {
  /** The repo has a state file, a log or a directory entry on the bus. */
  used: boolean;
  /** Newest mtime of its state file and log (filesystem clock). */
  lastActivityAt: string | null;
  open: { new: number; seen: number; accepted: number };
  /** Its own requests and questions still waiting on a recipient. */
  waiting: number;
  /** Open inbox items whose advisory expiry has passed. */
  expired: number;
  /** Messages addressed to it that sit past its cursor (counted in `open.new`). */
  pendingDelivery: number;
  /** Topic posts for it past its cursor (counted in `feedUnseen`). */
  pendingFeed: number;
  /** Receipts on its sent items past its cursor. */
  pendingReceipts: number;
  feedUnseen: number;
}

export interface PinStatus {
  contract: string;
  from: string;
  version: string;
  consumedAt: string;
  current: string | null;
  drift: boolean;
  status: DriftStatus;
  reason?: string;
}

export interface RepoStatus {
  name: string;
  stack: string | null;
  exposes: string[];
  /** The manifest's description, when its folder was read. */
  description: string | null;
  /** Where it lives: "C:", "E:", "wsl:<distro>", "posix" or "unc". */
  env: string;
  /** null when repo folders weren't read. */
  reachable: boolean | null;
  unreachableReason?: string;
  registeredAt: string;
  lastCheckedAt: string | null;
  /** Subscribed changes from other repos it hasn't seen with bridge_changes; null when unknown. */
  changelogBehind: number | null;
  bus: MailStatus;
  pins: PinStatus[];
  skills: {
    published: Array<{ name: string; version: string | null }>;
    installed: Array<{ name: string; from: string; version: string | null; current: string | null; drift: boolean; status: DriftStatus }>;
  };
  /** Effective topic subscriptions; null when its manifest wasn't read. */
  subscriptions: string[] | null;
  topics: Record<string, TopicDecl>;
  messaging: Messaging;
  warnings: string[];
}

export interface Snapshot {
  v: number;
  generatedAt: string;
  env: { platform: string; distro: string | null };
  /** "some" when a predicate chose per repo. */
  readRepos: boolean | "some";
  repos: RepoStatus[];
  /** Names seen in the changelog or on the bus that no registered repo carries. */
  unregistered: Array<{ name: string; changelogLines: number; lastChangelogAt: string | null; onBus: boolean }>;
}

export type EdgeKind = "pin" | "consumes" | "skill" | "watch" | "message";

export interface GraphNode {
  id: string;
  registered: boolean;
  stack: string | null;
  env: string | null;
  exposes: string[];
  reachable: boolean | null;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  /** Contracts, skills, topic patterns; empty for messages. */
  labels: string[];
  count: number;
  /** Messages only: distinct threads, and the newest one's lc and sender clock. */
  threads?: number;
  lastLc?: number;
  lastAt?: string;
  /** A pinned, consumed or installed version differs from what the provider publishes. */
  drift?: boolean;
}

export interface Graph {
  v: number;
  generatedAt: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export type TimelineItem =
  | {
      source: "changelog";
      line: number;
      repo: string;
      type: ChangelogLine["type"];
      domain: string;
      component: string | null;
      summary: string;
      version?: string;
      to?: string;
      session?: string;
      agent?: string;
      ts: string;
    }
  | {
      source: "bus";
      kind: "message";
      id: string;
      repo: string;
      from: string;
      to: string[];
      topic?: string;
      thread: string;
      replyTo?: string;
      subject: string;
      intent: Intent;
      priority: Priority;
      expiresAt?: string;
      template?: string;
      session: string;
      via: Via;
      agent?: string;
      lc: number;
      ts: string;
    }
  | {
      source: "bus";
      kind: "receipt";
      id: string;
      repo: string;
      from: string;
      to: string[];
      ref: string;
      status: ReceiptState;
      note?: string;
      session: string;
      via: Via;
      agent?: string;
      lc: number;
      ts: string;
    };

export interface Timeline {
  v: number;
  items: TimelineItem[];
  /** Opaque: pass it as `after` to get what came next. */
  next: string;
}

export interface TimelineOptions extends ObserveOptions {
  /** A `next` from an earlier call; omitted: from the beginning. */
  after?: string;
  /** Only items by or to this repo. */
  repo?: string;
  /** At most this many items, oldest first; `next` then resumes right after them. */
  limit?: number;
  /** Only the newest N items; `next` still points past everything. */
  tail?: number;
}

export type PendingItem =
  | { to: "inbox" | "feed"; id: string; from: string; subject: string; intent?: Intent; topic?: string; lc: number; ts: string }
  | { to: "receipt"; id: string; from: string; ref: string; status: ReceiptState | AckState; note?: string; lc: number; ts: string };

export type PeekResult =
  | ({ kind: "inbox"; pending: PendingItem[] } & InboxView)
  | ({ kind: "message"; repo: string } & MessageView)
  | ({ kind: "thread"; repo: string } & ThreadView);

export interface PeekOptions extends ObserveOptions {
  show?: InboxView["show"];
  limit?: number;
  /** Read one message (a pending one too); its sender gets no receipt. */
  id?: string;
  /** Read the thread this message belongs to. */
  thread?: string;
}

// ── Library helpers (each takes the ecosystem root) ──

/** ecosystem.json under `ecosystemRoot`. Throws when it is malformed. */
export function readEcosystem(ecosystemRoot: string): Promise<Ecosystem> {
  return readEcosystemFile(join(ecosystemRoot, "ecosystem.json"));
}

/** changelog.jsonl under `ecosystemRoot`, each entry with its line index. */
export function readChangelog(ecosystemRoot: string): Promise<{ entries: ChangelogLine[]; lineCount: number }> {
  return readChangelogFile(join(ecosystemRoot, "changelog.jsonl"));
}

export { buildPathRedactor, toCanonicalPath };
export { currentPathEnv, parseAnyPath, toLocalPath, type PathEnv } from "./paths.js";
export { BridgeError, bridgeErrorCode, type ErrorCode, type ErrorKind } from "./errors.js";

/** The notation of an absolute path, as the bridge reads it; null for a relative one. */
export function pathKind(p: string): PathKind | null {
  return parseAnyPath(p)?.kind ?? null;
}

function location(stored: string): Omit<RepoLocation, "name" | "contracts"> {
  const p = parseAnyPath(stored);
  return {
    env: envLabel(stored),
    kind: p?.kind ?? null,
    ...(p?.kind === "drive" ? { drive: p.drive } : {}),
    ...(p?.kind === "wsl" ? { distro: p.distro } : {}),
  };
}

/** What a `readRepos` predicate is asked about a registered repo. */
export function repoLocation(name: string, entry: EcosystemEntry): RepoLocation {
  return {
    name,
    ...location(entry.path),
    ...(entry.contractsPath ? { contracts: location(entry.contractsPath) } : {}),
  };
}

// ── Context ──

interface Ctx {
  root: string;
  env: PathEnv;
  /** Whether this registered repo's folder may be opened (decided once per call). */
  mayRead: (name: string) => boolean;
  readRepos: boolean | "some";
  now: number;
  eco: Ecosystem;
  redact: (t: string) => string;
  transport: FsTransport;
  states: StateStore;
  directory: Directory;
  changelog: { entries: ChangelogLine[]; lineCount: number };
  log: LogIndex;
}

async function openCtx(ecosystemRoot: string, opts: ObserveOptions = {}): Promise<Ctx> {
  if (!ecosystemRoot) throw invalidParams("observer: the ecosystem root is required", "bad_root");
  const env = opts.pathEnv ?? currentPathEnv();
  const eco = await readEcosystem(ecosystemRoot);
  const busRoot = join(ecosystemRoot, "bus");
  const transport = new FsTransport(busRoot);
  return {
    root: ecosystemRoot,
    env,
    mayRead: readPolicy(eco, opts.readRepos),
    readRepos: typeof opts.readRepos === "function" ? "some" : (opts.readRepos ?? true),
    now: opts.now ?? Date.now(),
    eco,
    redact: buildPathRedactor(eco, env, null, ecosystemRoot),
    transport,
    states: new StateStore(busRoot),
    directory: new Directory(busRoot),
    changelog: await readChangelog(ecosystemRoot),
    log: await transport.readIndexed(),
  };
}

function readPolicy(eco: Ecosystem, option: ObserveOptions["readRepos"]): (name: string) => boolean {
  if (typeof option !== "function") {
    const all = option ?? true;
    return (name) => all && !!eco.repos[name];
  }
  const decided = new Map<string, boolean>();
  return (name) => {
    const entry = eco.repos[name];
    if (!entry) return false;
    if (!decided.has(name)) decided.set(name, option(repoLocation(name, entry)) === true);
    return decided.get(name)!;
  };
}

/** Run `fn` and redact everything it returns or throws. */
async function observed<T>(ecosystemRoot: string, opts: ObserveOptions | undefined, fn: (ctx: Ctx) => Promise<T>): Promise<T> {
  let ctx: Ctx;
  try {
    ctx = await openCtx(ecosystemRoot, opts);
  } catch (err) {
    // Before the registry is read, only the ecosystem root itself can be hidden
    const redact = buildPathRedactor({ version: "1.0", repos: {} }, opts?.pathEnv ?? currentPathEnv(), null, ecosystemRoot);
    const message = redact(err instanceof Error ? err.message : String(err));
    throw err instanceof BridgeError ? new BridgeError(err.kind, message, err.code) : new Error(message);
  }
  try {
    return redactDeep(await fn(ctx), ctx.redact);
  } catch (err) {
    const message = ctx.redact(err instanceof Error ? err.message : String(err));
    throw err instanceof BridgeError ? new BridgeError(err.kind, message, err.code) : new Error(message);
  }
}

function redactDeep<T>(value: T, redact: (t: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, redact);
    return out as T;
  }
  return value;
}

function envLabel(stored: string): string {
  const p = parseAnyPath(stored);
  switch (p?.kind) {
    case "drive":
      return `${p.drive}:`;
    case "wsl":
      return `wsl:${p.distro}`;
    case "unc":
      return "unc";
    case "posix":
      return "posix";
    default:
      return "unknown";
  }
}

function registeredName(eco: Ecosystem, name: string): string | null {
  if (eco.repos[name]) return name;
  return Object.keys(eco.repos).find((n) => n.toLowerCase() === name.toLowerCase()) ?? null;
}

async function mtime(file: string): Promise<number | null> {
  try {
    return (await stat(file)).mtimeMs;
  } catch {
    return null;
  }
}

// ── A repo's folder ──

interface RepoFiles {
  reachable: boolean | null;
  reason?: string;
  contextDir?: string;
  manifest: Manifest | null;
  manifestProblem?: string;
}

async function repoFiles(ctx: Ctx, name: string, entry: EcosystemEntry): Promise<RepoFiles> {
  if (!ctx.mayRead(name)) return { reachable: null, manifest: null };
  const root = repoRoot(name, entry, ctx.env);
  if ("error" in root) return { reachable: false, reason: root.error, manifest: null };
  const contextDir = join(root.path, ".context");
  const raw = await safeRead(join(contextDir, "manifest.json"));
  if (raw === null) return { reachable: true, contextDir, manifest: null, manifestProblem: "it has no .context/manifest.json" };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { reachable: true, contextDir, manifest: parsed };
  } catch {
    // reported below
  }
  return { reachable: true, contextDir, manifest: null, manifestProblem: "its .context/manifest.json is malformed" };
}

// ── A repo's mailbox, as its next scan would leave it ──

interface Mailbox {
  state: RepoState;
  routed: Routed[];
  /** The tail past its cursor, for describing pending receipts. */
  tail: Envelope[];
  stateProblem?: string;
  directory: DirectoryEntry | null;
  /** Whether feed routing used its real subscriptions. */
  subsKnown: boolean;
}

async function mailbox(ctx: Ctx, name: string, manifest: Manifest | null): Promise<Mailbox> {
  const directory = BUS_NAME_RE.test(name) ? await ctx.directory.get(name) : null;
  if (!BUS_NAME_RE.test(name)) {
    return { state: emptyState(), routed: [], tail: [], directory, subsKnown: false, stateProblem: "its name can't be used on the bus" };
  }
  let state: RepoState;
  let stateProblem: string | undefined;
  try {
    state = await ctx.states.read(name);
  } catch {
    state = emptyState();
    stateProblem = `its bus state file (state/${authorDir(name)}.json) is malformed`;
  }
  const tailEntries = entriesAfter(ctx.log, state.cursor);
  const tail = tailEntries.map((x) => x.env);
  // Its own manifest decides, as in a scan; without it, its published entry
  const mine: DirectoryEntry = manifest ? directoryEntryOf(manifest) : directory ?? { topics: {}, messaging: {} };
  // Unknown subscriptions: only the always-on announcements reach the feed
  const subs = subscriptionsOf(manifest ?? { subscriptions: [] });
  const dirs = new Map<string, DirectoryEntry | null>();
  for (const o of topicOwners(tail)) dirs.set(o, o === name ? mine : await ctx.directory.get(o));
  const routed = applyScan(
    state,
    tail,
    advanceCursor(ctx.log, state.cursor),
    { me: name, subs, mine, dirs },
    legacyItems(ctx.changelog.entries, name)
  );
  return { state, routed, tail, stateProblem, directory, subsKnown: !!manifest };
}

function pendingItems(box: Mailbox): PendingItem[] {
  const byId = new Map(box.tail.map((e) => [e.id, e]));
  return box.routed.flatMap((r): PendingItem[] => {
    if (r.to === "receipt") {
      const e = byId.get(r.id);
      if (!e || e.kind !== "receipt") return [];
      return [{ to: "receipt", id: e.id, from: e.from.repo, ref: e.ref, status: e.status, ...(e.note ? { note: e.note } : {}), lc: e.lc, ts: e.ts }];
    }
    if (r.to === "inbox") {
      const i = box.state.inbox[r.id];
      return i ? [{ to: "inbox", id: i.id, from: i.from, subject: i.subject, intent: i.intent, lc: i.lc, ts: i.ts }] : [];
    }
    const f = box.state.feed.find((x) => x.id === r.id);
    return f ? [{ to: "feed", id: f.id, from: f.from, subject: f.subject, topic: f.topic, lc: f.lc, ts: f.ts }] : [];
  });
}

async function mailStatus(ctx: Ctx, name: string, box: Mailbox): Promise<MailStatus> {
  const busRoot = join(ctx.root, "bus");
  const stateFile = join(busRoot, "state", `${authorDir(name)}.json`);
  const head = BUS_NAME_RE.test(name) ? await ctx.transport.headSegment(name) : null;
  const times = [await mtime(stateFile), head ? await mtime(head) : null].filter((t): t is number => t !== null);
  const counts = mailCounts(box.state, ctx.now);
  return {
    used: times.length > 0 || box.directory !== null,
    lastActivityAt: times.length > 0 ? new Date(Math.max(...times)).toISOString() : null,
    open: counts.open,
    waiting: counts.waiting,
    expired: counts.expired,
    pendingDelivery: box.routed.filter((r) => r.to === "inbox").length,
    pendingFeed: box.routed.filter((r) => r.to === "feed").length,
    pendingReceipts: box.routed.filter((r) => r.to === "receipt").length,
    feedUnseen: counts.feedUnseen,
  };
}

// ── snapshot ──

/** Every registered repo: mail, pins and drift, skills, subscriptions, warnings. */
export function snapshot(ecosystemRoot: string, opts?: ObserveOptions): Promise<Snapshot> {
  return observed(ecosystemRoot, opts, async (ctx) => {
    const repos: RepoStatus[] = [];
    const byPath = new Map<string, string[]>();
    for (const [name, entry] of Object.entries(ctx.eco.repos)) {
      const key = entry.path.toLowerCase();
      byPath.set(key, [...(byPath.get(key) ?? []), name]);
    }
    for (const name of Object.keys(ctx.eco.repos).sort((a, b) => a.localeCompare(b))) {
      try {
        repos.push(await repoStatus(ctx, name, ctx.eco.repos[name], byPath));
      } catch (err) {
        // One broken repo must not hide the others
        repos.push(brokenStatus(name, ctx.eco.repos[name], err));
      }
    }
    return {
      v: OBSERVER_FORMAT,
      generatedAt: new Date(ctx.now).toISOString(),
      env: { platform: ctx.env.platform, distro: ctx.env.wslDistro ?? null },
      readRepos: ctx.readRepos,
      repos,
      unregistered: await unregisteredNames(ctx),
    };
  });
}

async function repoStatus(ctx: Ctx, name: string, entry: EcosystemEntry, byPath: Map<string, string[]>): Promise<RepoStatus> {
  const warnings: string[] = [];
  const files = await repoFiles(ctx, name, entry);
  const manifest = files.manifest;
  if (files.reachable === false) warnings.push(`unreachable: ${files.reason}`);
  if (files.manifestProblem) warnings.push(`${files.manifestProblem}`);

  const box = await mailbox(ctx, name, manifest);
  if (box.stateProblem) warnings.push(box.stateProblem);

  const twins = (byPath.get(entry.path.toLowerCase()) ?? []).filter((n) => n !== name);
  if (twins.length > 0) {
    warnings.push(`registered at the same path as ${twins.join(", ")}: the bus identity of that folder is ambiguous`);
  }

  let pins: PinStatus[] = [];
  let installed: RepoStatus["skills"]["installed"] = [];
  let published: RepoStatus["skills"]["published"] = [];
  let changelogBehind: number | null = null;

  if (manifest) {
    const project = typeof manifest.project === "string" ? manifest.project : null;
    if (project && project !== name) {
      warnings.push(`its manifest calls it "${project}", so its changelog entries are signed "${project}", not "${name}"`);
    }
    if (manifest.watches !== undefined && (typeof manifest.watches !== "object" || Array.isArray(manifest.watches))) {
      warnings.push('its manifest "watches" is not an object of { "<repo>": [...] }, so it watches nothing');
    }
    changelogBehind = unseenChanges(ctx.changelog.entries, ctx.changelog.lineCount, name, entry, subscriptionsOf(manifest)).relevant.length;
  }

  // Pins live in the registry; checking them opens only the providers it may read
  const drift = await computeDrift(ctx.eco, name, manifest ? readInstalledSkills(manifest) : {}, ctx.env, ctx.mayRead);
  pins = drift.contracts.map(pinStatus);
  installed = drift.skills.map(installedStatus);
  for (const k of drift.skills) {
    if (k.status === "missing") warnings.push(`installed skill "${k.name}": "${k.from}" no longer publishes it`);
    if (k.status === "orphan") warnings.push(`installed skill "${k.name}": "${k.from}" is not registered`);
  }
  if (files.contextDir && entry.exposes.includes("skills")) {
    published = (await listPublishedSkills(files.contextDir)).map(({ name: n, version }) => ({ name: n, version }));
  }
  for (const p of pins) {
    if (p.status === "orphan") warnings.push(`pin "${p.contract}": "${p.from}" is not registered`);
    if (p.status === "missing") warnings.push(`pin "${p.contract}": "${p.from}" no longer has that contract`);
    if (/\s/.test(p.version) || p.version.length > 32) {
      warnings.push(`pin "${p.contract}" stores "${p.version.slice(0, 40)}" as its version: the provider's ## Version holds more than a version`);
    }
  }

  return {
    name,
    stack: entry.stack ?? null,
    exposes: entry.exposes,
    description: typeof manifest?.description === "string" ? manifest.description : null,
    env: envLabel(entry.path),
    reachable: files.reachable,
    ...(files.reason ? { unreachableReason: files.reason } : {}),
    registeredAt: entry.registeredAt,
    lastCheckedAt: entry.lastCheckedAt ?? null,
    changelogBehind,
    bus: await mailStatus(ctx, name, box),
    pins,
    skills: { published, installed },
    subscriptions: manifest ? subscriptionsOf(manifest).effective : null,
    topics: (manifest ? directoryEntryOf(manifest) : box.directory)?.topics ?? {},
    messaging: (manifest ? directoryEntryOf(manifest) : box.directory)?.messaging ?? {},
    warnings,
  };
}

function brokenStatus(name: string, entry: EcosystemEntry, err: unknown): RepoStatus {
  return {
    name,
    stack: entry.stack ?? null,
    exposes: entry.exposes ?? [],
    description: null,
    env: envLabel(entry.path ?? ""),
    reachable: null,
    registeredAt: entry.registeredAt,
    lastCheckedAt: entry.lastCheckedAt ?? null,
    changelogBehind: null,
    bus: {
      used: false,
      lastActivityAt: null,
      open: { new: 0, seen: 0, accepted: 0 },
      waiting: 0,
      expired: 0,
      pendingDelivery: 0,
      pendingFeed: 0,
      pendingReceipts: 0,
      feedUnseen: 0,
    },
    pins: [],
    skills: { published: [], installed: [] },
    subscriptions: null,
    topics: {},
    messaging: {},
    warnings: [`could not be read: ${err instanceof Error ? err.message : String(err)}`],
  };
}

function pinStatus(c: ContractDrift): PinStatus {
  return { ...c, drift: c.status === "drift" };
}

function installedStatus(k: SkillDrift): RepoStatus["skills"]["installed"][number] {
  return { name: k.name, from: k.from, version: k.version, current: k.current, drift: k.status === "drift", status: k.status };
}

async function unregisteredNames(ctx: Ctx): Promise<Snapshot["unregistered"]> {
  const known = new Set(Object.keys(ctx.eco.repos).map((n) => n.toLowerCase()));
  const seen = new Map<string, Snapshot["unregistered"][number]>();
  const get = (name: string) => {
    const key = name.toLowerCase();
    if (!seen.has(key)) seen.set(key, { name, changelogLines: 0, lastChangelogAt: null, onBus: false });
    return seen.get(key)!;
  };
  for (const e of ctx.changelog.entries) {
    if (typeof e.repo !== "string" || known.has(e.repo.toLowerCase())) continue;
    const u = get(e.repo);
    u.changelogLines += 1;
    if (!u.lastChangelogAt || e.timestamp > u.lastChangelogAt) u.lastChangelogAt = e.timestamp;
  }
  for (const author of await ctx.transport.authors()) {
    if (!known.has(author)) get(author).onBus = true;
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// ── graph ──

/** Repos as nodes; pins, consumed contracts, installed skills, watches and messages as edges. */
export function graph(ecosystemRoot: string, opts?: ObserveOptions): Promise<Graph> {
  return observed(ecosystemRoot, opts, async (ctx) => {
    const nodes = new Map<string, GraphNode>();
    const edges = new Map<string, GraphEdge>();
    const node = (id: string) => {
      const name = registeredName(ctx.eco, id) ?? id;
      if (!nodes.has(name)) {
        nodes.set(name, { id: name, registered: false, stack: null, env: null, exposes: [], reachable: null });
      }
      return name;
    };
    const edge = (from: string, to: string, kind: EdgeKind, label?: string, drift?: boolean): GraphEdge => {
      const [a, b] = [node(from), node(to)];
      const key = `${kind}\u0000${a}\u0000${b}`;
      let e = edges.get(key);
      if (!e) edges.set(key, (e = { from: a, to: b, kind, labels: [], count: 0 }));
      e.count += 1;
      if (label && !e.labels.includes(label)) e.labels.push(label);
      if (drift !== undefined) e.drift = (e.drift ?? false) || drift;
      return e;
    };

    const manifests = new Map<string, RepoFiles>();
    for (const [name, entry] of Object.entries(ctx.eco.repos)) {
      const files = await repoFiles(ctx, name, entry);
      manifests.set(name, files);
      nodes.set(name, {
        id: name,
        registered: true,
        stack: entry.stack ?? null,
        env: envLabel(entry.path),
        exposes: entry.exposes,
        reachable: files.reachable,
      });
    }

    for (const [name, entry] of Object.entries(ctx.eco.repos)) {
      const manifest = manifests.get(name)!.manifest;
      const drift = await computeDrift(ctx.eco, name, manifest ? readInstalledSkills(manifest) : {}, ctx.env, ctx.mayRead);
      // Drift is known only where the provider was read
      const known = (d?: { status: DriftStatus }) => (d && d.status !== "unchecked" ? d.status === "drift" : undefined);
      for (const [contract, pin] of Object.entries(entry.consumedVersions ?? {})) {
        edge(name, pin.source, "pin", contract, known(drift.contracts.find((c) => c.contract === contract)));
      }
      if (!manifest) continue;
      for (const [skill, inst] of Object.entries(readInstalledSkills(manifest))) {
        edge(name, inst.from, "skill", skill, known(drift.skills.find((k) => k.name === skill)));
      }
      const subs = subscriptionsOf(manifest);
      for (const pattern of [...subs.explicit, ...subs.fromWatches]) {
        const owner = pattern.split("/")[0];
        if (owner === "*" || owner === name || !registeredName(ctx.eco, owner)) continue;
        edge(name, owner, "watch", pattern);
      }
      for (const [contract, version] of Object.entries(objectField(manifest, "consumes"))) {
        const provider = await contractProvider(ctx, name, contract);
        if (!provider) continue;
        const v = typeof version === "string" ? version : null;
        edge(name, provider.repo, "consumes", v ? `${contract}@${v}` : contract, v && provider.version ? v !== provider.version : undefined);
      }
    }

    const threads = new Map<GraphEdge, Set<string>>();
    for (const { env } of ctx.log.entries) {
      if (env.kind !== "message" || !env.to) continue;
      for (const to of env.to) {
        const e = edge(env.from.repo, to, "message");
        const set = threads.get(e) ?? new Set<string>();
        threads.set(e, set.add(env.thread));
        e.threads = set.size;
        if (e.lastLc === undefined || env.lc >= e.lastLc) {
          e.lastLc = env.lc;
          e.lastAt = env.ts;
        }
      }
    }

    return {
      v: OBSERVER_FORMAT,
      generatedAt: new Date(ctx.now).toISOString(),
      nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
      edges: [...edges.values()].sort(
        (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind)
      ),
    };
  });
}

/** Who publishes a contract `consumer` names in manifest `consumes`: as bridge_get_contract resolves it. */
async function contractProvider(ctx: Ctx, consumer: string, contract: string): Promise<{ repo: string; version: string | null } | null> {
  if (!ctx.mayRead(consumer) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(contract)) return null;
  const own = ctx.eco.repos[consumer];
  const ownDir = own ? repoContractsDir(consumer, own, ctx.env) : null;
  if (ownDir && "path" in ownDir && existsSync(join(ownDir.path, `${contract}.md`))) return null;
  // Repos it may not read are skipped, so a refused provider leaves no edge
  for (const [repo, entry] of Object.entries(ctx.eco.repos)) {
    if (repo === consumer || !entry.exposes.includes("contracts") || !ctx.mayRead(repo)) continue;
    const dir = repoContractsDir(repo, entry, ctx.env);
    if ("error" in dir) continue;
    const content = await safeRead(join(dir.path, `${contract}.md`));
    if (content) return { repo, version: extractVersion(content) };
  }
  return null;
}

// ── timeline ──

const CURSOR_PREFIX = "t1.";

// `c`: changelog lines consumed. `b`: the bus transport's own cursor, kept
// as given (parsed when it is JSON, only to avoid escaping it twice).
function encodeTimelineCursor(c: number, b: string): string {
  let bus: unknown = b;
  try {
    bus = JSON.parse(b);
  } catch {
    // not JSON: keep the string
  }
  return CURSOR_PREFIX + Buffer.from(JSON.stringify({ c, b: bus }), "utf-8").toString("base64url");
}

function decodeTimelineCursor(cursor: string | undefined): { c: number; b: string | null } {
  if (!cursor) return { c: 0, b: null };
  try {
    if (!cursor.startsWith(CURSOR_PREFIX)) throw new Error("prefix");
    const parsed = JSON.parse(Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf-8"));
    if (!Number.isInteger(parsed?.c) || parsed.c < 0 || parsed.b === undefined) throw new Error("shape");
    return { c: parsed.c, b: typeof parsed.b === "string" ? parsed.b : JSON.stringify(parsed.b) };
  } catch {
    throw invalidParams("observer: not a timeline cursor — pass the `next` of an earlier timeline call", "bad_cursor");
  }
}

function busItem(e: Envelope): TimelineItem {
  const common = {
    source: "bus" as const,
    id: e.id,
    repo: e.from.repo,
    from: e.from.repo,
    session: e.from.session,
    via: e.from.via,
    ...(e.from.agent ? { agent: e.from.agent } : {}),
    lc: e.lc,
    ts: e.ts,
  };
  if (e.kind === "receipt") {
    return { ...common, kind: "receipt", to: e.to, ref: e.ref, status: e.status, ...(e.note ? { note: oneLine(e.note) } : {}) };
  }
  return {
    ...common,
    kind: "message",
    to: e.to ?? [],
    ...(e.topic ? { topic: e.topic } : {}),
    thread: e.thread,
    ...(e.replyTo ? { replyTo: e.replyTo } : {}),
    subject: oneLine(e.subject).slice(0, SUBJECT_CHARS),
    intent: e.intent,
    priority: e.priority,
    ...(e.expiresAt ? { expiresAt: e.expiresAt } : {}),
    ...(e.template ? { template: oneLine(e.template) } : {}),
  };
}

function changelogItem(e: ChangelogLine): TimelineItem {
  return {
    source: "changelog",
    line: e.line,
    repo: e.repo,
    type: e.type,
    domain: e.domain,
    component: e.component ?? null,
    summary: e.summary,
    ...(e.version ? { version: e.version } : {}),
    ...(e.to ? { to: e.to } : {}),
    ...(e.session ? { session: e.session } : {}),
    ...(e.agent ? { agent: e.agent } : {}),
    ts: e.timestamp,
  };
}

/**
 * The changelog and the bus envelopes (never bodies) after `after`, merged.
 * Each source keeps its own trusted order — changelog lines by position,
 * envelopes by lc, then author, then position — and the two are interleaved
 * by their writers' clocks, which is display order only.
 */
export function timeline(ecosystemRoot: string, opts: TimelineOptions = {}): Promise<Timeline> {
  return observed(ecosystemRoot, opts, async (ctx) => {
    const cursor = decodeTimelineCursor(opts.after);
    // A truncated changelog restarts from its first line
    const fromLine = cursor.c <= ctx.changelog.lineCount ? cursor.c : 0;
    const lines = ctx.changelog.entries.filter((e) => e.line >= fromLine);
    const envs = entriesAfter(ctx.log, cursor.b).sort(
      (a, b) => a.env.lc - b.env.lc || a.author.localeCompare(b.author)
    );

    // Merge, keeping each source's order
    type Slot = { kind: "c"; e: ChangelogLine } | { kind: "b"; e: IndexedEnvelope };
    const merged: Slot[] = [];
    let i = 0;
    let j = 0;
    while (i < lines.length || j < envs.length) {
      const takeLine = j >= envs.length || (i < lines.length && lines[i].timestamp <= envs[j].env.ts);
      merged.push(takeLine ? { kind: "c", e: lines[i++] } : { kind: "b", e: envs[j++] });
    }

    const repo = opts.repo?.toLowerCase();
    const involves = (s: Slot): boolean => {
      if (!repo) return true;
      if (s.kind === "c") return s.e.repo?.toLowerCase() === repo || s.e.to?.toLowerCase() === repo;
      const e = s.e.env;
      return e.from.repo.toLowerCase() === repo || (e.to ?? []).some((t) => t.toLowerCase() === repo);
    };

    // With a limit, stop after the limit-th match and resume right there
    let cut = merged.length;
    if (opts.limit !== undefined) {
      let matches = 0;
      for (let k = 0; k < merged.length; k++) {
        if (involves(merged[k]) && ++matches === opts.limit) {
          cut = k + 1;
          break;
        }
      }
    }
    const consumed = merged.slice(0, cut);
    let items = consumed.filter(involves).map((s) => (s.kind === "c" ? changelogItem(s.e) : busItem(s.e.env)));
    if (opts.tail !== undefined) items = items.slice(-opts.tail);

    const whole = cut === merged.length;
    const lastLine = consumed.filter((s): s is Extract<Slot, { kind: "c" }> => s.kind === "c").at(-1)?.e.line;
    const c = whole ? ctx.changelog.lineCount : lastLine !== undefined ? lastLine + 1 : fromLine;
    const b = whole
      ? advanceCursor(ctx.log, cursor.b)
      : advanceCursor(ctx.log, cursor.b, consumed.filter((s): s is Extract<Slot, { kind: "b" }> => s.kind === "b").map((s) => s.e));
    return { v: OBSERVER_FORMAT, items, next: encodeTimelineCursor(c, b) };
  });
}

// ── peek ──

/**
 * Any registered repo's mailbox, as its next bridge_inbox would show it:
 * mail past its cursor is routed on a copy and listed under `pending`.
 * Reading a message or thread marks nothing seen and sends no receipt.
 */
export function peek(ecosystemRoot: string, repo: string, opts: PeekOptions = {}): Promise<PeekResult> {
  return observed(ecosystemRoot, opts, async (ctx) => {
    const name = registeredName(ctx.eco, repo);
    if (!name) {
      throw invalidParams(
        `No repo "${repo}" in the ecosystem. Registered: ${Object.keys(ctx.eco.repos).sort().join(", ")}`,
        "unknown_repo"
      );
    }
    const files = await repoFiles(ctx, name, ctx.eco.repos[name]);
    const box = await mailbox(ctx, name, files.manifest);
    const body = (x: AnyItem) =>
      x.kind === "inbox" && x.item.legacy && !ctx.mayRead(x.item.from)
        ? Promise.resolve({ error: `not read: the folder of "${x.item.from}" is not read in this call` })
        : bodyOf(ctx.transport, name, x, ctx.eco, ctx.env);

    if (opts.id) {
      const found = findItem(box.state, opts.id);
      return {
        kind: "message" as const,
        repo: name,
        ref: found,
        body: await body(found),
        threadSize: threadItems(box.state, found.item.thread).length,
      };
    }
    if (opts.thread) {
      const root = findItem(box.state, opts.thread);
      const members = threadItems(box.state, root.item.thread);
      const messages: MessageView[] = [];
      for (const x of members) messages.push({ ref: x, body: await body(x), threadSize: members.length });
      return { kind: "thread" as const, repo: name, thread: root.item.thread, messages };
    }
    const view = inboxView(name, box.state, opts.show ?? "open", opts.limit ?? 20, ctx.now);
    return { kind: "inbox" as const, ...view, pending: pendingItems(box) };
  });
}
