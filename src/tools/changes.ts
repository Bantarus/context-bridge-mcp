import { z } from "zod";
import { readEcosystem, updateEcosystem } from "../ecosystem.js";
import { readManifest, currentRepoName } from "../manifest.js";
import { readChangelog } from "../changelog.js";
import { openBus } from "../bus/core.js";
import { subscriptionsOf } from "../bus/topics.js";
import type { InboxItem } from "../bus/state.js";
import { computeDrift, unseenChanges } from "../drift.js";
import { readInstalledSkills } from "../skills.js";
import type { ToolDef } from "../types.js";

/** Open inbox items, or none when this repo can't use the bus (not registered). */
async function openMessages(): Promise<InboxItem[]> {
  try {
    return await (await openBus("tool")).openItems();
  } catch {
    return [];
  }
}

const ChangesSchema = z.object({
  since: z.string().optional(),
});

export const bridgeChanges: ToolDef = {
  name: "bridge_changes",
  description:
    "Show changes from other repos and detect contract and skill version drift. " +
    "Compares consumed contract versions (pinned by bridge_get_contract) and installed skill versions " +
    "(recorded by bridge_install_skill) against what the providers publish now. " +
    "Also shows changelog entries filtered by 'watches' in manifest.json (or all contract changes, plus " +
    "updates to installed skills, if no watches). " +
    "Call at session start after bridge_manifest and bridge_discover.",
  inputSchema: {
    type: "object",
    properties: {
      since: {
        type: "string",
        description:
          "ISO date to look back from (e.g. '2026-04-15'). " +
          "Omit to use this repo's last-checked cursor from the ecosystem.",
      },
    },
    required: [],
  },
  async handler(args, _ctx) {
    const { since } = ChangesSchema.parse(args ?? {});
    const repoName = await currentRepoName();
    const manifest = await readManifest();
    const installedSkills = readInstalledSkills(manifest);
    const ecosystem = await readEcosystem();
    const myEntry = ecosystem.repos[repoName];

    // ── Part 1: changelog entries since cursor ──
    const { entries: allEntries, lineCount } = await readChangelog();
    const { relevant, since: cursor } = unseenChanges(
      allEntries,
      lineCount,
      repoName,
      myEntry,
      subscriptionsOf(manifest),
      since
    );

    // Messages live on the bus; they stay listed until acknowledged
    const inboxLines = (await openMessages()).map(
      (i) => `  [${i.id}] ${i.priority === "high" ? "high  " : ""}${i.intent} from ${i.from}: "${i.subject}"`
    );

    const changeLines = relevant.map((e) => {
      const date = e.timestamp.slice(0, 10);
      const target = e.component
        ? `${e.domain}/${e.component}`
        : e.domain;
      let line = `  [${date}] ${e.repo} updated ${e.type} "${target}"`;
      if (e.summary) line += `\n    → ${e.summary}`;
      return line;
    });

    // ── Part 2: version drift detection ──
    const drift = await computeDrift(ecosystem, repoName, installedSkills);
    const driftLines: string[] = [];
    for (const c of drift.contracts) {
      const head = `  ⚠ contract "${c.contract}": `;
      if (c.status === "orphan") {
        driftLines.push(`${head}pinned to v${c.version} from "${c.from}", but "${c.from}" is no longer registered in the ecosystem`);
      } else if (c.status === "unreachable") {
        driftLines.push(`${head}pinned to v${c.version}, but drift cannot be checked — ${c.reason}`);
      } else if (c.status === "missing") {
        driftLines.push(`${head}pinned to v${c.version} from "${c.from}", but the contract file no longer exists in that repo`);
      } else if (c.status === "drift") {
        driftLines.push(`${head}you consumed v${c.version} from ${c.from} on ${c.consumedAt.slice(0, 10)}, current is v${c.current}`);
      }
    }
    // Installed skills vs. what their providers publish now
    for (const k of drift.skills) {
      const head = `  ⚠ skill "${k.name}": installed v${k.version ?? "?"} from `;
      if (k.status === "orphan" || k.status === "unreachable") {
        driftLines.push(`${head}"${k.from}", but drift cannot be checked — ${k.reason}`);
      } else if (k.status === "missing") {
        driftLines.push(`${head}"${k.from}", but "${k.from}" no longer publishes it — bridge_uninstall_skill removes the local copy`);
      } else if (k.status === "drift") {
        driftLines.push(`${head}${k.from}, provider now publishes v${k.current ?? "?"} — run bridge_sync_skills to update`);
      }
    }

    // ── Update cursors — re-read under lock, touch only our own entry ──
    if (myEntry) {
      await updateEcosystem((eco) => {
        const entry = eco.repos[repoName];
        if (!entry) return false;
        entry.lastCheckedAt = new Date().toISOString();
        entry.changelogCursor = lineCount;
      });
    }

    // ── Build response ──
    const sections: string[] = [];

    if (inboxLines.length > 0) {
      sections.push(
        `Messages for you (${inboxLines.length} open) — read them with bridge_inbox:\n\n${inboxLines.join("\n")}`
      );
    }

    if (driftLines.length > 0) {
      sections.push(
        `Version drift detected (${driftLines.length}):\n\n${driftLines.join("\n\n")}`
      );
    }

    if (changeLines.length > 0) {
      sections.push(
        `${changeLines.length} change(s) since ${cursor.slice(0, 10)}:\n\n${changeLines.join("\n\n")}`
      );
    }

    if (sections.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: `No changes or version drift since ${cursor.slice(0, 10)}.`,
          },
        ],
      };
    }

    return {
      content: [
        { type: "text", text: sections.join("\n\n---\n\n") },
      ],
    };
  },
};
