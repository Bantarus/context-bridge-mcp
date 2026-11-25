import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { startBridge, getAllToolText, type BridgeHandle } from "../helpers/bridge-server.js";

/**
 * bridge_query / beam query: look rows up in another repo's markdown tables
 * (storytelling-ip's proposal of 2026-11-24).
 */

const BEAM = resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/beam.js");

const register = (version: string, huppeStatus: string) => `# Species register

## Version
${version}

### Peoples
| id | Canon name (FR) | Flux | Status | Generation keywords (EN) |
|---|---|---|---|---|
| \`fournel\` | Fournels | Ardence | proposed | \`orc, tusks\` |
| \`huppe\` | Huppés | Ardence | ${huppeStatus} | \`griffin, no wings\` |
| \`halbrin\` | Halbrins | Liance | locked | \`elf-like, four arms\` |
`;

describe("bridge_query", () => {
  let root: string;
  let eco: string;
  let story: string;
  let cards: string;
  let storyBridge: BridgeHandle;
  let cardsBridge: BridgeHandle;

  const call = async (b: BridgeHandle, name: string, args: Record<string, unknown> = {}) =>
    getAllToolText(await b.client.callTool({ name, arguments: args })).join("\n");
  const query = async (args: Record<string, unknown>) => JSON.parse(await call(cardsBridge, "bridge_query", args));

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "bridge-query-"));
    eco = join(root, "eco");
    story = join(root, "storytelling-ip");
    cards = join(root, "cards");
    for (const [dir, name] of [[story, "storytelling-ip"], [cards, "cards"]]) {
      mkdirSync(join(dir, ".context", "contracts"), { recursive: true });
      writeFileSync(join(dir, ".context", "manifest.json"), JSON.stringify({ version: "1.0", project: name, domains: {} }));
    }
    mkdirSync(join(story, ".context", "projects"), { recursive: true });
    writeFileSync(join(story, ".context", "projects", "xenogrid-species.md"), register("1.0", "species locked, name proposed"));
    const start = (dir: string) =>
      startBridge({ cwd: dir, env: { ECOSYSTEM_ROOT: eco, CONTEXT_ROOT: join(dir, ".context") } });
    storyBridge = await start(story);
    cardsBridge = await start(cards);
    await call(storyBridge, "bridge_register", { name: "storytelling-ip", path: story, exposes: ["contracts", "projects"] });
    await call(cardsBridge, "bridge_register", { name: "cards", path: cards, exposes: ["contracts"] });
  });

  afterAll(async () => {
    await storyBridge.close();
    await cardsBridge.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("returns matching rows from another repo's context file as JSON", async () => {
    const r = await query({
      repo: "storytelling-ip",
      domain: "projects",
      component: "xenogrid-species",
      table: "Peoples",
      where: { flux: "Ardence" },
      fields: ["id", "Generation keywords (EN)"],
    });
    expect(r).toEqual({
      source: "storytelling-ip:projects/xenogrid-species",
      version: "1.0",
      table: "Peoples",
      columns: ["id", "Generation keywords (EN)"],
      count: 2,
      rows: [
        { id: "fournel", "Generation keywords (EN)": "orc, tusks" },
        { id: "huppe", "Generation keywords (EN)": "griffin, no wings" },
      ],
    });
  });

  it("accepts 'domain/component', expressions and comma-separated fields", async () => {
    const r = await query({
      repo: "storytelling-ip",
      domain: "projects/xenogrid-species",
      where: ["status~locked", "flux=ardence"],
      fields: "id,status",
    });
    expect(r.rows).toEqual([{ id: "huppe", Status: "species locked, name proposed" }]);
  });

  it("queries this repo when repo is omitted", async () => {
    const r = JSON.parse(await call(storyBridge, "bridge_query", { domain: "projects/xenogrid-species", where: { id: "halbrin" } }));
    expect(r.source).toBe("this repo:projects/xenogrid-species");
    expect(r.rows[0]["Canon name (FR)"]).toBe("Halbrins");
  });

  it("pins a queried contract's version, so bridge_changes reports drift", async () => {
    writeFileSync(join(story, ".context", "contracts", "xenogrid-species.md"), register("1.0", "species locked, name proposed"));
    const r = await query({ contract: "xenogrid-species", where: { id: "huppe" }, fields: ["Status"] });
    expect(r.source).toBe("contract xenogrid-species from storytelling-ip");
    expect(r.rows).toEqual([{ Status: "species locked, name proposed" }]);

    await call(storyBridge, "bridge_update_contract", {
      domain: "xenogrid-species",
      content: register("1.1", "locked"),
    });
    expect(await call(cardsBridge, "bridge_changes")).toContain(
      'contract "xenogrid-species": you consumed v1.0 from storytelling-ip'
    );
  });

  it("explains bad requests", async () => {
    const fails = (args: Record<string, unknown>) =>
      expect(cardsBridge.client.callTool({ name: "bridge_query", arguments: args })).rejects;
    await fails({ repo: "storytelling-ip", domain: "projects/xenogrid-species", table: "Heroes" }).toThrow(/No table "Heroes"/);
    await fails({ repo: "storytelling-ip", domain: "projects", component: "nope" }).toThrow(/No file found/);
    await fails({ repo: "storytelling-ip", domain: "../../x", component: "y" }).toThrow(/escapes allowed roots/);
    await fails({ contract: "xenogrid-species", domain: "projects" }).toThrow(/not both/);
    await fails({ repo: "storytelling-ip" }).toThrow(/domain and component/);
  });

  it("works from the CLI for scripts", () => {
    const r = spawnSync(
      process.execPath,
      [BEAM, "query", "storytelling-ip", "projects/xenogrid-species", "--where", "flux=Ardence", "--where", "status=proposed", "--fields", "id", "--json"],
      { cwd: cards, env: { ...process.env, ECOSYSTEM_ROOT: eco, CONTEXT_ROOT: "" }, encoding: "utf-8" }
    );
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).rows).toEqual([{ id: "fournel" }]);

    const bad = spawnSync(process.execPath, [BEAM, "query", "storytelling-ip", "projects/xenogrid-species", "--table", "Nope"], {
      cwd: cards,
      env: { ...process.env, ECOSYSTEM_ROOT: eco, CONTEXT_ROOT: "" },
      encoding: "utf-8",
    });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/No table "Nope"/);
    expect(bad.stderr).not.toContain(story);
  });
});
