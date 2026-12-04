import { renderInbox, renderMessage, renderThread } from "./bus/render.js";
import { graph, peek, snapshot, timeline, type Graph, type PeekResult, type Snapshot, type Timeline } from "./observe.js";

// ─── Observer commands: `beam status | graph | log | peek` ───────────────────
//
// The human's ecosystem-wide view, read-only. Kept out of the operation table
// (src/ops.ts) on purpose: nothing here becomes a bridge_* tool, so agents
// never get a view of other repos' mail.

export type Flags = Record<string, string | string[] | true>;

export interface ObserverCommand {
  name: string;
  usage: string;
  description: string;
  /** Flags it accepts (besides --json, --no-repos and --ecosystem-root). */
  flags: string[];
  run(root: string, positionals: string[], flags: Flags): Promise<{ result: unknown; text: string }>;
}

const flag = (flags: Flags, name: string): string | undefined => {
  const v = flags[name];
  return typeof v === "string" ? v : Array.isArray(v) ? v.at(-1) : undefined;
};

function positiveInt(flags: Flags, name: string): number | undefined {
  const v = flag(flags, name);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new UsageError(`--${name} must be a positive whole number`);
  return n;
}

export class UsageError extends Error {}

const readRepos = (flags: Flags) => !flags["no-repos"];

export const OBSERVER_COMMANDS: ObserverCommand[] = [
  {
    name: "status",
    usage: "[--json] [--no-repos]",
    description:
      "Every registered repo: open, waiting and pending mail, unseen changes, pinned contracts and installed " +
      "skills with drift, and warnings. Read-only: no repo's inbox, cursor or pins change.",
    flags: [],
    async run(root, _pos, flags) {
      const s = await snapshot(root, { readRepos: readRepos(flags) });
      return { result: s, text: renderStatus(s) };
    },
  },
  {
    name: "graph",
    usage: "[--json] [--no-repos]",
    description: "How repos relate: contract pins, consumed contracts, installed skills, watches and messages.",
    flags: [],
    async run(root, _pos, flags) {
      const g = await graph(root, { readRepos: readRepos(flags) });
      return { result: g, text: renderGraph(g) };
    },
  },
  {
    name: "log",
    usage: "[--json] [--after <cursor>] [--repo <name>] [--limit N] [--tail N]",
    description:
      "The changelog and the bus (envelopes, never bodies) merged into one timeline. Pass the printed `next` " +
      "as --after to get only what came since. Without --after or --limit, text output shows the last 30.",
    flags: ["after", "repo", "limit", "tail"],
    async run(root, _pos, flags) {
      const after = flag(flags, "after");
      const limit = positiveInt(flags, "limit");
      let tail = positiveInt(flags, "tail");
      if (tail === undefined && after === undefined && limit === undefined && !flags.json) tail = 30;
      const t = await timeline(root, { after, repo: flag(flags, "repo"), limit, tail, readRepos: readRepos(flags) });
      return { result: t, text: renderLog(t) };
    },
  },
  {
    name: "peek",
    usage: "<repo> [--json] [--show open|all|sent] [--limit N] [--id <id> | --thread <id>]",
    description:
      "Any repo's mailbox as its next inbox check will show it, including mail not yet delivered past its " +
      "cursor. Reading a message or thread with --id or --thread marks nothing read and sends no receipt.",
    flags: ["show", "limit", "id", "thread"],
    async run(root, positionals, flags) {
      const [repo] = positionals;
      if (!repo || positionals.length > 1) throw new UsageError("Usage: beam peek <repo> [--show ...] [--id <id> | --thread <id>]");
      const show = flag(flags, "show");
      if (show !== undefined && !["open", "all", "sent"].includes(show)) {
        throw new UsageError(`--show must be open, all or sent (got "${show}")`);
      }
      const p = await peek(root, repo, {
        show: show as "open" | "all" | "sent" | undefined,
        limit: positiveInt(flags, "limit"),
        id: flag(flags, "id"),
        thread: flag(flags, "thread"),
        readRepos: readRepos(flags),
      });
      return { result: p, text: renderPeek(p) };
    },
  },
];

export function findObserverCommand(name: string): ObserverCommand | undefined {
  return OBSERVER_COMMANDS.find((c) => c.name === name);
}

// ── Text rendering ──

const day = (ts: string | null) => (ts ? ts.slice(0, 16).replace("T", " ") : "never");

function renderStatus(s: Snapshot): string {
  const out = [
    `Ecosystem: ${s.repos.length} repos (as seen from ${s.env.distro ? `WSL ${s.env.distro}` : s.env.platform}` +
      `${s.readRepos ? "" : ", repo folders not read"}, ${day(s.generatedAt)})`,
  ];
  for (const r of s.repos) {
    const b = r.bus;
    const open = b.open.new + b.open.seen + b.open.accepted;
    const mail: string[] = [];
    if (open > 0) mail.push(`${open} open (${b.open.new} new, ${b.open.seen} seen, ${b.open.accepted} accepted)`);
    if (b.pendingDelivery > 0) mail.push(`${b.pendingDelivery} not yet picked up`);
    if (b.waiting > 0) mail.push(`waiting on ${b.waiting}`);
    if (b.expired > 0) mail.push(`${b.expired} expired`);
    if (b.feedUnseen > 0) mail.push(`${b.feedUnseen} feed`);
    const drift = [
      ...r.pins.filter((p) => p.drift).map((p) => `${p.contract} ${p.version} -> ${p.current}`),
      ...r.skills.installed.filter((k) => k.drift).map((k) => `skill ${k.name} ${k.version ?? "?"} -> ${k.current ?? "?"}`),
    ];
    const reach = r.reachable === false ? "  UNREACHABLE" : "";
    out.push(
      `\n${r.name}  [${r.env}]${reach}  ${r.bus.used ? `last bus activity ${day(r.bus.lastActivityAt)}` : "never used the bus"}` +
        (mail.length > 0 ? `\n  mail: ${mail.join(", ")}` : "") +
        (r.changelogBehind ? `\n  ${r.changelogBehind} subscribed change(s) not yet seen` : "") +
        (drift.length > 0 ? `\n  drift: ${drift.join("; ")}` : "") +
        r.warnings.map((w) => `\n  ⚠ ${w}`).join("")
    );
  }
  if (s.unregistered.length > 0) {
    out.push(
      `\nNot registered, but seen in the changelog or on the bus: ${s.unregistered.map((u) => u.name).join(", ")}`
    );
  }
  return out.join("\n");
}

function renderGraph(g: Graph): string {
  const lines = g.edges.map((e) => {
    const labels = e.labels.length > 0 ? ` (${e.labels.join(", ")})` : "";
    const count = e.kind === "message" ? ` ×${e.count}${e.threads ? ` in ${e.threads} thread(s)` : ""}` : "";
    return `  ${e.from} -${e.kind}-> ${e.to}${labels}${count}${e.drift ? "  [drift]" : ""}`;
  });
  const isolated = g.nodes
    .filter((n) => n.registered && !g.edges.some((e) => e.from === n.id || e.to === n.id))
    .map((n) => n.id);
  return [
    `${g.nodes.length} repos, ${g.edges.length} relations`,
    ...lines,
    ...(isolated.length > 0 ? [`No relations: ${isolated.join(", ")}`] : []),
  ].join("\n");
}

function renderLog(t: Timeline): string {
  const lines = t.items.map((i) => {
    if (i.source === "changelog") {
      const target = i.component ? `${i.domain}/${i.component}` : i.domain;
      return `${day(i.ts)}  ${i.repo} ${i.type} "${target}": ${i.summary}`;
    }
    if (i.kind === "receipt") {
      return `${day(i.ts)}  ${i.from} -> ${i.to.join(", ")}: ${i.status} ${i.ref}${i.note ? ` ("${i.note}")` : ""}`;
    }
    const target = i.topic ? `on ${i.topic}` : `-> ${i.to.join(", ")}`;
    return `${day(i.ts)}  ${i.from} ${target}: ${i.intent} "${i.subject}" [${i.id}]`;
  });
  return [...(lines.length > 0 ? lines : ["Nothing new."]), `next: ${t.next}`].join("\n");
}

function renderPeek(p: PeekResult): string {
  if (p.kind === "message") return renderMessage(p);
  if (p.kind === "thread") return renderThread(p);
  const text = renderInbox(p, `Read one with \`beam peek ${p.repo} --id <id>\` (marks nothing read).`);
  if (p.pending.length === 0) return text;
  const pending = p.pending.map((x) =>
    x.to === "receipt"
      ? `  [${x.id}] receipt from ${x.from}: ${x.status} ${x.ref}`
      : `  [${x.id}] ${x.to === "feed" ? `${x.topic} ` : `${x.intent} `}from ${x.from}: "${x.subject}"`
  );
  return `${text}\n\nNot yet picked up by ${p.repo} (it sees these at its next inbox check):\n${pending.join("\n")}`;
}
