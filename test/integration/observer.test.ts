import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { startBridge, getAllToolText, type BridgeHandle } from "../helpers/bridge-server.js";
import { bridgeErrorCode, graph, pathKind, peek, snapshot, timeline } from "../../src/observe.js";

/**
 * The observer: `beam status | graph | log | peek` and the
 * `context-bridge-mcp/observe` library. Read-only by contract — the test
 * hashes every file before and after.
 */

const BEAM = resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/beam.js");
const AGENT = "0b9c3a52-7f4e-4d7b-9a51-3f1c2e0d9a11";

function makeRepo(root: string, name: string, extra: Record<string, unknown> = {}): string {
  const dir = join(root, name);
  mkdirSync(join(dir, ".context", "contracts"), { recursive: true });
  writeFileSync(
    join(dir, ".context", "manifest.json"),
    JSON.stringify({ version: "1.0", project: name, domains: {}, ...extra })
  );
  return dir;
}

/** path -> size, mtime and sha256 of every file under `root`. */
function fingerprint(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const st = statSync(p);
        out.set(p, `${st.size} ${st.mtimeMs} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`);
      }
    }
  };
  walk(root);
  return out;
}

describe("observer", () => {
  let root: string;
  let eco: string;
  const dirs: Record<string, string> = {};
  const bridges: Record<string, BridgeHandle> = {};
  const ids: Record<string, string> = {};

  const call = async (repo: string, name: string, args: Record<string, unknown> = {}) =>
    getAllToolText(await bridges[repo].client.callTool({ name, arguments: args })).join("\n");
  const beam = (args: string[], cwd = root) => {
    const r = spawnSync(process.execPath, [BEAM, ...args], {
      cwd,
      env: { ...process.env, ECOSYSTEM_ROOT: eco, CONTEXT_ROOT: "", CLAUDE_CODE_SESSION_ID: "" },
      encoding: "utf-8",
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const beamJson = (args: string[]) => {
    const r = beam([...args, "--json"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    return JSON.parse(r.out);
  };
  const sentId = (text: string) => text.match(/Sent (m-[0-9a-z]+)/)![1];

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "bridge-observe-"));
    eco = join(root, "eco");
    for (const name of ["alpha", "beta", "gamma"]) {
      dirs[name] = makeRepo(root, name);
      bridges[name] = await startBridge({
        cwd: dirs[name],
        env: {
          ECOSYSTEM_ROOT: eco,
          CONTEXT_ROOT: join(dirs[name], ".context"),
          // alpha runs under a Claude Code session; the others don't
          CLAUDE_CODE_SESSION_ID: name === "alpha" ? AGENT : "",
        },
      });
    }
    await call("alpha", "bridge_register", { name: "alpha", path: dirs.alpha, exposes: ["contracts"], stack: "API" });
    await call("beta", "bridge_register", { name: "beta", path: dirs.beta, exposes: ["contracts"] });
    // A mailbox-only identity
    await call("gamma", "bridge_register", { name: "gamma", path: dirs.gamma, exposes: [] });

    // beta pins alpha's contract, which then moves on
    await call("alpha", "bridge_update_contract", { domain: "api", content: "# API\n\n## Version\n1.0\n" });
    await call("beta", "bridge_get_contract", { domain: "api" });
    await call("alpha", "bridge_update_contract", { domain: "api", content: "# API\n\n## Version\n1.1\n" });

    // beta has checked its inbox once; two requests arrive after that
    await call("beta", "bridge_inbox");
    ids.first = sentId(
      await call("alpha", "bridge_send", { to: "beta", subject: "Adopt api 1.1", content: "SECRET-BODY-ONE", intent: "request" })
    );
    ids.second = sentId(
      await call("alpha", "bridge_send", { to: "beta", subject: "And review it", content: "SECRET-BODY-TWO", intent: "question" })
    );
    // gamma asks alpha; alpha reads it, so a receipt waits for gamma (which never scanned)
    ids.question = sentId(
      await call("gamma", "bridge_send", { to: "alpha", subject: "Is api stable?", content: "Asking.", intent: "question" })
    );
    await call("alpha", "bridge_inbox", { id: ids.question });
    await call("alpha", "bridge_send", { topic: "ecosystem/announce", subject: "api 1.1 is out", content: "See the contract." });
  });

  afterAll(async () => {
    for (const b of Object.values(bridges)) await b.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("changes no file: CLI and library, every command", async () => {
    const before = fingerprint(root);
    const outputs = [
      beam(["status", "--json"]),
      beam(["status"]),
      beam(["status", "--no-repos", "--json"]),
      beam(["graph", "--json"]),
      beam(["graph"]),
      beam(["log", "--json"]),
      beam(["log"]),
      beam(["peek", "beta", "--json"]),
      beam(["peek", "beta", "--show", "all"]),
      beam(["peek", "beta", "--id", ids.first, "--json"]),
      beam(["peek", "beta", "--thread", ids.second]),
      beam(["peek", "gamma", "--show", "sent", "--json"]),
    ];
    for (const o of outputs) expect(o.code, o.err).toBe(0);
    await snapshot(eco);
    await graph(eco);
    await timeline(eco, { limit: 2 });
    await peek(eco, "beta", { id: ids.second });
    await peek(eco, "alpha", { thread: ids.question });
    expect(fingerprint(root)).toEqual(before);
  });

  it("counts mail that hasn't been picked up yet, as the next inbox check will show it", async () => {
    const s = beamJson(["status"]);
    const beta = s.repos.find((r: { name: string }) => r.name === "beta");
    expect(beta.bus.pendingDelivery).toBe(2);
    expect(beta.bus.open).toEqual({ new: 2, seen: 0, accepted: 0 });
    expect(beta.bus.pendingFeed).toBe(1);
    expect(beta.bus.feedUnseen).toBe(1);
    const gamma = s.repos.find((r: { name: string }) => r.name === "gamma");
    expect(gamma.exposes).toEqual([]);
    expect(gamma.bus.pendingReceipts).toBe(1);
    expect(gamma.bus.waiting).toBe(1);
    const alpha = s.repos.find((r: { name: string }) => r.name === "alpha");
    expect(alpha.bus.waiting).toBe(2);
    expect(alpha.bus.open).toEqual({ new: 0, seen: 1, accepted: 0 });

    // The open counts match what beta's own inbox shows once it scans
    const inbox = await call("beta", "bridge_inbox");
    expect(inbox).toContain("Inbox for beta: 2 open");
    expect(beamJson(["status"]).repos.find((r: { name: string }) => r.name === "beta").bus.pendingDelivery).toBe(0);
  });

  it("reports pins with drift, and leaves the drift check of --no-repos to the reader", () => {
    const beta = beamJson(["status"]).repos.find((r: { name: string }) => r.name === "beta");
    expect(beta.pins).toEqual([
      expect.objectContaining({ contract: "api", from: "alpha", version: "1.0", current: "1.1", drift: true, status: "drift" }),
    ]);
    expect(beta.reachable).toBe(true);
    const offline = beamJson(["status", "--no-repos"]).repos.find((r: { name: string }) => r.name === "beta");
    expect(offline.reachable).toBeNull();
    expect(offline.pins[0]).toMatchObject({ contract: "api", status: "unchecked", current: null });
  });

  it("draws relations: pins and messages", () => {
    const g = beamJson(["graph"]);
    expect(g.nodes.map((n: { id: string }) => n.id)).toEqual(["alpha", "beta", "gamma"]);
    expect(g.edges).toContainEqual(expect.objectContaining({ from: "beta", to: "alpha", kind: "pin", labels: ["api"], drift: true }));
    expect(g.edges).toContainEqual(expect.objectContaining({ from: "alpha", to: "beta", kind: "message", count: 2, threads: 2 }));
    expect(g.edges).toContainEqual(expect.objectContaining({ from: "gamma", to: "alpha", kind: "message", count: 1 }));
  });

  it("merges the changelog and the bus in one timeline, without bodies, and pages without gaps", () => {
    const all = beamJson(["log"]);
    const kinds = all.items.map((i: { source: string; kind?: string; type?: string }) => i.kind ?? i.type);
    expect(kinds).toContain("contract");
    expect(kinds).toContain("message");
    expect(kinds).toContain("receipt");
    expect(JSON.stringify(all)).not.toContain("SECRET-BODY");

    const key = (i: { source: string; id?: string; line?: number }) => (i.source === "bus" ? i.id : `line ${i.line}`);
    const paged: string[] = [];
    let after: string | undefined;
    for (let guard = 0; guard < 50; guard++) {
      const page = beamJson(["log", "--limit", "2", ...(after ? ["--after", after] : [])]);
      paged.push(...page.items.map(key));
      after = page.next;
      if (page.items.length === 0) break;
    }
    expect(paged).toEqual(all.items.map(key));
    // Nothing new after the last cursor
    expect(beamJson(["log", "--after", all.next]).items).toEqual([]);
    expect(beam(["log", "--after", "garbage"]).code).toBe(1);

    const onlyGamma = beamJson(["log", "--repo", "gamma"]).items;
    expect(onlyGamma.length).toBeGreaterThan(0);
    for (const i of onlyGamma) expect([i.repo, ...(i.to ?? [])].flat()).toContain("gamma");
  });

  it("reads a message without telling its sender", async () => {
    const id = sentId(
      await call("alpha", "bridge_send", { to: "beta", subject: "Peek me", content: "SECRET-BODY-THREE", intent: "request" })
    );
    const p = beamJson(["peek", "beta", "--id", id]);
    expect(p.kind).toBe("message");
    expect(p.body.text).toBe("SECRET-BODY-THREE");
    expect(p.ref.item.state).toBe("new");
    expect(await call("alpha", "bridge_inbox", { show: "sent" })).toMatch(new RegExp(`\\[${id}\\].*beta: not read yet`));
    const listing = beamJson(["peek", "beta"]);
    expect(listing.pending.map((x: { id: string }) => x.id)).toContain(id);
  });

  it("joins activity to the agent's session (CLAUDE_CODE_SESSION_ID)", () => {
    const log = beamJson(["log"]).items;
    const fromAlpha = log.filter((i: { source: string; from?: string }) => i.source === "bus" && i.from === "alpha");
    expect(fromAlpha.length).toBeGreaterThan(0);
    for (const i of fromAlpha) expect(i.agent).toBe(AGENT);
    const contract = log.find((i: { source: string; type?: string; repo: string }) => i.source === "changelog" && i.repo === "alpha");
    expect(contract.agent).toBe(AGENT);
    expect(contract.session).toMatch(/^alpha#[0-9a-f]{4}$/);
    for (const i of log.filter((x: { repo: string }) => x.repo === "gamma")) expect(i.agent).toBeUndefined();

    const beta = beamJson(["peek", "beta", "--show", "all"]);
    for (const item of beta.open) expect(item.agent).toBe(AGENT);
  });

  it("never shows a repo's path, nor the ecosystem root", async () => {
    await call("alpha", "bridge_send", { to: "beta", subject: "paths", content: `alpha=${dirs.alpha} eco=${eco}` });
    const out = [
      beam(["status", "--json"]).out,
      beam(["graph", "--json"]).out,
      beam(["log", "--json"]).out,
      beam(["peek", "beta", "--show", "all", "--json"]).out,
      beam(["peek", "beta", "--thread", ids.first, "--json"]).out,
    ];
    const id = beamJson(["peek", "beta"]).pending.find((x: { subject?: string }) => x.subject === "paths").id;
    out.push(beam(["peek", "beta", "--id", id, "--json"]).out);
    for (const o of out) {
      for (const d of [dirs.alpha, dirs.beta, dirs.gamma, eco]) expect(o).not.toContain(d);
    }
    expect(out.at(-1)).toContain("<repo:alpha>");
    expect(out.at(-1)).toContain("<ECOSYSTEM_ROOT>");
  });

  it("is not an MCP tool", async () => {
    const { tools } = await bridges.alpha.client.listTools();
    const names = tools.map((t) => t.name);
    for (const c of ["status", "graph", "log", "peek"]) expect(names).not.toContain(`bridge_${c}`);
  });

  it("reports a malformed pin instead of failing", () => {
    const file = join(eco, "ecosystem.json");
    const data = JSON.parse(readFileSync(file, "utf-8"));
    data.repos.beta.consumedVersions["../../escape"] = { version: "1", source: "alpha", consumedAt: "2026-01-01T00:00:00Z" };
    writeFileSync(file, JSON.stringify(data));
    const beta = beamJson(["status"]).repos.find((r: { name: string }) => r.name === "beta");
    expect(beta.pins.find((p: { contract: string }) => p.contract === "../../escape")).toMatchObject({ status: "unreachable" });
    expect(beta.pins.find((p: { contract: string }) => p.contract === "api")).toMatchObject({ status: "drift" });
  });

  it("gives the cases a caller acts on stable error codes", async () => {
    const code = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (err) {
        return bridgeErrorCode(err);
      }
      return "no error";
    };
    expect(await code(timeline(eco, { after: "garbage" }))).toBe("bad_cursor");
    expect(await code(peek(eco, "nobody"))).toBe("unknown_repo");
    expect(await code(peek(eco, "beta", { id: "m-doesnotexist" }))).toBe("not_found");
    expect(await code(peek(eco, "beta", { id: "m-" }))).toBe("ambiguous");
    expect(await code(snapshot(""))).toBe("bad_root");
    expect(pathKind("E:\\work")).toBe("drive");
    expect(pathKind("\\\\wsl.localhost\\Ubuntu\\home")).toBe("wsl");
    expect(pathKind("/home/me")).toBe("posix");
    expect(pathKind("relative/dir")).toBeNull();
  });

  it("refuses unknown repos and bad flags", () => {
    const r = beam(["peek", "nobody"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('No repo "nobody"');
    expect(beam(["status", "--bogus", "x"]).code).toBe(2);
    expect(beam(["peek", "beta", "--show", "weird"]).code).toBe(2);
  });
});

describe("beam register", () => {
  let root: string;
  let eco: string;
  const beam = (args: string[], cwd: string) => {
    const r = spawnSync(process.execPath, [BEAM, ...args], {
      cwd,
      env: { ...process.env, ECOSYSTEM_ROOT: eco, CONTEXT_ROOT: "" },
      encoding: "utf-8",
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const registry = () => JSON.parse(readFileSync(join(eco, "ecosystem.json"), "utf-8"));

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "bridge-register-"));
    eco = join(root, "eco");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("derives name, exposes and stack from the manifest", () => {
    const dir = makeRepo(root, "delta-folder", { project: "delta", stack: "Go", domains: { api: {}, events: {} } });
    mkdirSync(join(dir, ".context", "skills", "helper"), { recursive: true });
    writeFileSync(join(dir, ".context", "skills", "helper", "SKILL.md"), "---\nname: helper\ndescription: x\n---\n");
    const r = beam(["register"], join(dir, ".context", "skills"));
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('✓ Registered "delta"');
    expect(registry().repos.delta).toMatchObject({ exposes: ["api", "events", "contracts", "skills"], stack: "Go" });
    expect(r.out).not.toContain(dir);
  });

  it("does nothing when already registered, and keeps registeredAt when re-registering", () => {
    const dir = join(root, "delta-folder");
    const ecoFile = join(eco, "ecosystem.json");
    const data = registry();
    data.repos.delta.registeredAt = "2020-01-01";
    writeFileSync(ecoFile, JSON.stringify(data));
    const again = beam(["register", dir], root);
    expect(again.code).toBe(0);
    expect(again.out).toContain("already registered");
    const changed = beam(["register", dir, "--exposes", "api", "--json"], root);
    expect(JSON.parse(changed.out)).toMatchObject({ name: "delta", changed: true, exposes: ["api"], reregistered: true });
    expect(registry().repos.delta).toMatchObject({ exposes: ["api"], registeredAt: "2020-01-01" });
  });

  it("refuses to move a name or to give a folder a second name, without --force", () => {
    const other = makeRepo(root, "elsewhere", { project: "delta" });
    const moved = beam(["register", other], root);
    expect(moved.code).toBe(1);
    expect(moved.err).toContain('"delta" is already registered for another folder');
    const twin = beam(["register", join(root, "delta-folder"), "--name", "delta2"], root);
    expect(twin.code).toBe(1);
    expect(twin.err).toContain('already registered as "delta"');
    expect(registry().repos.delta2).toBeUndefined();
  });

  it("registers a mailbox-only identity with --exposes none", () => {
    const dir = makeRepo(root, "operator", { project: "operator" });
    const r = beam(["register", dir, "--exposes", "none"], root);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("exposes: nothing (mailbox only)");
    expect(registry().repos.operator.exposes).toEqual([]);
  });

  it("needs a .context folder", () => {
    mkdirSync(join(root, "bare"));
    const r = beam(["register", join(root, "bare")], root);
    expect(r.code).toBe(1);
    expect(r.err).toContain("No .context/ folder");
  });
});
