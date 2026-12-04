import type { ChangelogLine } from "../changelog.js";
import { accepts, type DirectoryEntry } from "./directory.js";
import { oneLine, SUBJECT_CHARS, type Envelope, type MessageEnvelope, type ReceiptEnvelope } from "./envelope.js";
import { FEED_KEEP, type InboxItem, type RepoState } from "./state.js";
import { ANNOUNCE_TOPIC, AUTOMATIC_KINDS, isSubscribed, parseTopic, type Subscriptions } from "./topics.js";

// ─── Routing (pure) ──────────────────────────────────────────────────────────
//
// How envelopes past a repo's cursor land in its state: messages in its inbox
// or feed, receipts on its sent items. A scan runs this under the repo's lock
// and writes the result; the observer runs it on a copy and writes nothing.

export interface RouteContext {
  /** The repo whose state this is. */
  me: string;
  subs: Subscriptions;
  /** The repo's own topics and messaging rules. */
  mine: DirectoryEntry;
  /** Directory entries of the owners of topics in the batch. */
  dirs: Map<string, DirectoryEntry | null>;
}

/** What one envelope (or legacy line) changed in the state. */
export interface Routed {
  to: "inbox" | "feed" | "receipt";
  id: string;
}

/** Owners of the topics posted in `items`, whose directory entries routing needs. */
export function topicOwners(items: Envelope[]): Set<string> {
  return new Set(items.flatMap((e) => (e.kind === "message" && e.topic ? [e.topic.split("/")[0]] : [])));
}

/**
 * Apply a scan to `state`: route `items`, add legacy mail, trim the feed and
 * move the cursor to `next`. Returns what landed, in order.
 */
export function applyScan(
  state: RepoState,
  items: Envelope[],
  next: string,
  ctx: RouteContext,
  legacy: InboxItem[]
): Routed[] {
  const routed: Routed[] = [];
  for (const e of items) {
    const r = routeEnvelope(state, e, ctx);
    if (r) routed.push(r);
  }
  for (const item of legacy) {
    if (state.inbox[item.id] || !accepts(ctx.mine.messaging, item.from)) continue;
    state.inbox[item.id] = item;
    routed.push({ to: "inbox", id: item.id });
  }
  state.feed = state.feed.slice(-FEED_KEEP);
  state.cursor = next;
  return routed;
}

export function routeEnvelope(state: RepoState, e: Envelope, ctx: RouteContext): Routed | null {
  state.lc = Math.max(state.lc, e.lc);
  if (e.from.repo === ctx.me) return null;
  return e.kind === "receipt" ? applyReceipt(state, e, ctx.me) : applyMessage(state, e, ctx);
}

function applyReceipt(state: RepoState, e: ReceiptEnvelope, me: string): Routed | null {
  if (!e.to.includes(me)) return null;
  const sent = state.sent[e.ref];
  if (!sent) return null;
  sent.status[e.from.repo] = {
    state: e.status,
    by: e.from.session,
    ...(e.from.agent ? { agent: e.from.agent } : {}),
    ...(e.note ? { note: e.note } : {}),
    ts: e.ts,
  };
  return { to: "receipt", id: e.id };
}

function applyMessage(state: RepoState, e: MessageEnvelope, ctx: RouteContext): Routed | null {
  if (e.to?.includes(ctx.me)) {
    // The recipient's own rules are the authority; the sender's check is a courtesy
    if (!accepts(ctx.mine.messaging, e.from.repo)) return null;
    let routed: Routed | null = null;
    if (!state.inbox[e.id]) {
      state.inbox[e.id] = {
        id: e.id,
        from: e.from.repo,
        to: e.to,
        subject: oneLine(e.subject).slice(0, SUBJECT_CHARS),
        intent: e.intent,
        priority: e.priority,
        thread: e.thread,
        ...(e.replyTo ? { replyTo: e.replyTo } : {}),
        ...(e.expiresAt ? { expiresAt: e.expiresAt } : {}),
        ...(e.template ? { template: oneLine(e.template) } : {}),
        lc: e.lc,
        ts: e.ts,
        session: e.from.session,
        ...(e.from.agent ? { agent: e.from.agent } : {}),
        via: e.from.via,
        state: "new",
      };
      routed = { to: "inbox", id: e.id };
    }
    // A reply answers one of our messages
    const answered = e.replyTo ? state.sent[e.replyTo] : undefined;
    if (answered && !["done", "declined"].includes(answered.status[e.from.repo]?.state ?? "")) {
      answered.status[e.from.repo] = {
        state: "replied",
        by: e.from.session,
        ...(e.from.agent ? { agent: e.from.agent } : {}),
        ts: e.ts,
      };
    }
    return routed;
  }
  if (e.topic && isSubscribed(ctx.subs, e.topic) && mayPost(e.from.repo, e.topic, ctx.dirs)) {
    if (state.feed.some((f) => f.id === e.id)) return null;
    state.feed.push({
      id: e.id,
      from: e.from.repo,
      topic: e.topic,
      subject: oneLine(e.subject).slice(0, SUBJECT_CHARS),
      thread: e.thread,
      ...(e.replyTo ? { replyTo: e.replyTo } : {}),
      lc: e.lc,
      ts: e.ts,
      session: e.from.session,
      ...(e.from.agent ? { agent: e.from.agent } : {}),
      via: e.from.via,
      seen: false,
    });
    return { to: "feed", id: e.id };
  }
  return null;
}

/** Receive-side topic rule. `subscribers` can't be verified here: accepted. */
export function mayPost(sender: string, topic: string, dirs: Map<string, DirectoryEntry | null>): boolean {
  if (topic === ANNOUNCE_TOPIC) return true;
  const parsed = parseTopic(topic);
  if (!parsed || AUTOMATIC_KINDS.includes(parsed.name)) return false;
  if (parsed.owner === sender) return true;
  const decl = dirs.get(parsed.owner)?.topics[parsed.name];
  return decl?.post === "any" || decl?.post === "subscribers";
}

/** Old-style messages to `me` in changelog.jsonl, as inbox items. */
export function legacyItems(entries: ChangelogLine[], me: string): InboxItem[] {
  return entries
    .filter((e) => e.type === "message" && e.to === me && e.repo !== me && e.component)
    .map((e) => ({
      id: `legacy-${e.line}`,
      from: e.repo,
      to: [me],
      subject: oneLine(e.summary).slice(0, SUBJECT_CHARS),
      intent: "note" as const,
      priority: "normal" as const,
      thread: `legacy-${e.line}`,
      lc: 0,
      ts: e.timestamp,
      state: "new" as const,
      legacy: { domain: e.domain, component: e.component! },
    }));
}
