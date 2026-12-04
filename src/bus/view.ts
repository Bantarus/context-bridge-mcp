import { invalidParams } from "../errors.js";
import type { ItemState, Priority, ReceiptState } from "./envelope.js";
import type { FeedItem, InboxItem, RepoState, SentItem } from "./state.js";

// ─── Views (pure) ────────────────────────────────────────────────────────────
//
// What a repo's mailbox shows, computed from its state. Shared by the bus
// (which acts as the repo) and the observer (which only looks).

export const OPEN_STATES: ItemState[] = ["new", "seen", "accepted"];
export const PRIORITY_RANK: Record<Priority, number> = { high: 0, normal: 1, low: 2 };

export type AnyItem =
  | { kind: "inbox"; item: InboxItem }
  | { kind: "sent"; item: SentItem }
  | { kind: "feed"; item: FeedItem };

export interface InboxView {
  repo: string;
  show: "open" | "all" | "sent";
  open: InboxItem[];
  waiting: SentItem[];
  feed: FeedItem[];
  closed: InboxItem[];
  sent: SentItem[];
  threadSizes: Record<string, number>;
  now: number;
}

export interface MessageView {
  ref: AnyItem;
  body: { text: string } | { error: string };
  threadSize: number;
}

export interface ThreadView {
  thread: string;
  messages: MessageView[];
}

export function isExpired(item: { expiresAt?: string }, now: number): boolean {
  return !!item.expiresAt && Date.parse(item.expiresAt) < now;
}

/** Whether a sent item still waits on any recipient. */
export function isWaiting(item: SentItem): boolean {
  if (item.intent !== "request" && item.intent !== "question") return false;
  const closing: ReceiptState[] =
    item.intent === "question" ? ["replied", "done", "declined"] : ["done", "declined"];
  return (item.to ?? []).some((r) => !closing.includes(item.status[r]?.state as ReceiptState));
}

export function allItems(s: RepoState): AnyItem[] {
  return [
    ...Object.values(s.inbox).map((item) => ({ kind: "inbox" as const, item })),
    ...Object.values(s.sent).map((item) => ({ kind: "sent" as const, item })),
    ...s.feed.map((item) => ({ kind: "feed" as const, item })),
  ];
}

/** Find by full id, or by an unambiguous prefix (with or without "m-"). */
export function findItem(s: RepoState, ref: string): AnyItem {
  const items = allItems(s);
  const exact = items.find((x) => x.item.id === ref);
  if (exact) return exact;
  const prefixes = [ref, `m-${ref}`];
  const hits = items.filter((x) => prefixes.some((p) => x.item.id.startsWith(p)));
  const unique = [...new Map(hits.map((h) => [h.item.id, h])).values()];
  if (unique.length === 1) return unique[0];
  if (unique.length > 1) {
    throw invalidParams(`"${ref}" matches several messages: ${unique.map((h) => h.item.id).join(", ")}`, "ambiguous");
  }
  throw invalidParams(`No message "${ref}" in this repo's inbox, sent items or feed`, "not_found");
}

/** Members of `thread`, oldest first. */
export function threadItems(s: RepoState, thread: string): AnyItem[] {
  return allItems(s)
    .filter((x) => x.item.thread === thread)
    .sort(
      (a, b) =>
        a.item.lc - b.item.lc || a.item.from.localeCompare(b.item.from) || a.item.ts.localeCompare(b.item.ts)
    );
}

/**
 * The inbox listing. `open` shows the unseen feed, `all` the whole feed,
 * `sent` none — marking the feed seen is the caller's business.
 */
export function inboxView(
  repo: string,
  state: RepoState,
  show: InboxView["show"],
  limit: number,
  now: number
): InboxView {
  const feed = show === "all" ? state.feed : show === "open" ? state.feed.filter((f) => !f.seen) : [];
  const inbox = Object.values(state.inbox);
  const byPriority = (a: InboxItem, b: InboxItem) =>
    PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.lc - b.lc || a.ts.localeCompare(b.ts);
  const newestFirst = <T extends { lc: number; ts: string }>(a: T, b: T) =>
    b.lc - a.lc || b.ts.localeCompare(a.ts);
  const sent = Object.values(state.sent);
  const threadSizes: Record<string, number> = {};
  for (const x of allItems(state)) threadSizes[x.item.thread] = (threadSizes[x.item.thread] ?? 0) + 1;

  return {
    repo,
    show,
    open: inbox.filter((i) => OPEN_STATES.includes(i.state)).sort(byPriority).slice(0, limit),
    waiting: sent.filter(isWaiting).sort(newestFirst).slice(0, limit),
    feed: feed.slice(-limit),
    closed:
      show === "all"
        ? inbox.filter((i) => !OPEN_STATES.includes(i.state)).sort(newestFirst).slice(0, limit)
        : [],
    sent: show === "sent" ? sent.sort(newestFirst).slice(0, limit) : [],
    threadSizes,
    now,
  };
}

/** Counts for a status board: what `inbox` would list, without limits. */
export interface MailCounts {
  open: { new: number; seen: number; accepted: number };
  waiting: number;
  expired: number;
  feedUnseen: number;
}

export function mailCounts(state: RepoState, now: number): MailCounts {
  const open = { new: 0, seen: 0, accepted: 0 };
  let expired = 0;
  for (const i of Object.values(state.inbox)) {
    if (!OPEN_STATES.includes(i.state)) continue;
    open[i.state as keyof typeof open] += 1;
    if (isExpired(i, now)) expired += 1;
  }
  return {
    open,
    waiting: Object.values(state.sent).filter(isWaiting).length,
    expired,
    feedUnseen: state.feed.filter((f) => !f.seen).length,
  };
}
