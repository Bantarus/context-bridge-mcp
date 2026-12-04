import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * `readRepos` as a per-repo predicate: a refused repo's folder is never
 * opened or stat'ed, and the other repos are read as usual. Every path the
 * observer hands to fs is recorded.
 */

const seen = vi.hoisted(() => {
  const paths: string[] = [];
  const wrap = <T extends Record<string, unknown>>(mod: T, names: string[]): T => {
    const out: Record<string, unknown> = { ...mod };
    for (const n of names) {
      const fn = mod[n] as (...a: unknown[]) => unknown;
      out[n] = (...a: unknown[]) => {
        if (typeof a[0] === "string") paths.push(a[0]);
        return fn(...a);
      };
    }
    return out as T;
  };
  return { paths, wrap };
});

vi.mock("fs", async (orig) => {
  const m = await orig<typeof import("fs")>();
  const w = seen.wrap(m as unknown as Record<string, unknown>, ["existsSync", "statSync", "readFileSync", "readdirSync"]);
  return { ...w, default: w };
});
vi.mock("fs/promises", async (orig) => {
  const m = await orig<typeof import("fs/promises")>();
  const w = seen.wrap(m as unknown as Record<string, unknown>, ["readFile", "stat", "lstat", "readdir", "open", "access"]);
  return { ...w, default: w };
});

const { graph, peek, snapshot, timeline } = await import("../../src/observe.js");

const env = { platform: "linux", wslDrivesRoot: "/mnt", wslDistrosRoot: "/mnt/wsl" };

describe("readRepos per repo", () => {
  let root: string;
  let eco: string;
  let alpha: string;
  let beta: string;

  const write = (file: string, content: string) => {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "bridge-readrepos-"));
    eco = join(root, "eco");
    alpha = join(root, "alpha");
    beta = join(root, "beta");
    write(join(alpha, ".context", "manifest.json"), JSON.stringify({ project: "alpha", description: "provider" }));
    write(join(alpha, ".context", "contracts", "api.md"), "# API\n\n## Version\n1.1\n");
    write(join(alpha, ".context", "skills", "helper", "SKILL.md"), "---\nname: helper\nmetadata:\n  version: 2\n---\n");
    write(join(alpha, ".context", "notes", "hello.md"), "Old-style message body");
    write(
      join(beta, ".context", "manifest.json"),
      JSON.stringify({
        project: "beta",
        description: "consumer",
        consumes: { api: "1.0" },
        installedSkills: { helper: { from: "alpha", version: "1" } },
      })
    );
    write(
      join(eco, "ecosystem.json"),
      JSON.stringify({
        version: "1.0",
        repos: {
          alpha: { path: alpha, exposes: ["contracts", "skills"], registeredAt: "2026-01-01" },
          beta: {
            path: beta,
            exposes: [],
            registeredAt: "2026-01-01",
            consumedVersions: { api: { version: "1.0", source: "alpha", consumedAt: "2026-01-02T00:00:00Z" } },
          },
        },
      })
    );
    // An old-style message from alpha to beta: its body lives in alpha's folder
    write(
      join(eco, "changelog.jsonl"),
      JSON.stringify({ timestamp: "2026-01-03T00:00:00Z", repo: "alpha", type: "message", domain: "notes", component: "hello", summary: "hello", to: "beta" }) + "\n"
    );
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const touched = (dir: string) => seen.paths.filter((p) => p === dir || p.startsWith(`${dir}/`));

  it("reads every folder by default (the recorder sees them)", async () => {
    seen.paths.length = 0;
    const s = await snapshot(eco, { pathEnv: env });
    expect(touched(alpha).length).toBeGreaterThan(0);
    expect(s.repos.find((r) => r.name === "beta")!.pins[0]).toMatchObject({ status: "drift", current: "1.1" });
  });

  it("never opens or stats a refused repo, and fills the others", async () => {
    const asked: string[] = [];
    const readRepos = (r: { name: string; kind: string | null }) => {
      asked.push(r.name);
      return r.name !== "alpha";
    };
    seen.paths.length = 0;
    const s = await snapshot(eco, { pathEnv: env, readRepos });
    const g = await graph(eco, { pathEnv: env, readRepos });
    const legacy = await peek(eco, "beta", { pathEnv: env, readRepos, id: "legacy-0" });
    const box = await peek(eco, "beta", { pathEnv: env, readRepos });
    await timeline(eco, { pathEnv: env, readRepos });

    expect(touched(alpha)).toEqual([]);
    expect(touched(beta).length).toBeGreaterThan(0);

    expect(s.readRepos).toBe("some");
    const a = s.repos.find((r) => r.name === "alpha")!;
    expect(a).toMatchObject({ reachable: null, description: null, subscriptions: null });
    expect(a.skills.published).toEqual([]);
    const b = s.repos.find((r) => r.name === "beta")!;
    expect(b).toMatchObject({ reachable: true, description: "consumer" });
    expect(b.pins[0]).toMatchObject({ contract: "api", status: "unchecked", current: null, drift: false });
    expect(b.skills.installed[0]).toMatchObject({ name: "helper", status: "unchecked" });

    // The provider wasn't read, so drift is unknown and the consumes edge can't be resolved
    expect(g.edges.find((e) => e.kind === "pin")).toMatchObject({ from: "beta", to: "alpha" });
    expect(g.edges.find((e) => e.kind === "pin")!.drift).toBeUndefined();
    expect(g.edges.find((e) => e.kind === "consumes")).toBeUndefined();

    expect(legacy.kind === "message" && legacy.body).toEqual({ error: 'not read: the folder of "alpha" is not read in this call' });
    expect(box.kind === "inbox" && box.open.map((i) => i.id)).toEqual(["legacy-0"]);
  });

  it("asks once per repo per call", async () => {
    const asked: string[] = [];
    await snapshot(eco, { pathEnv: env, readRepos: (r) => (asked.push(r.name), true) });
    expect(asked.sort()).toEqual(["alpha", "beta"]);
  });

  it("tells the predicate where a repo lives, never its path", async () => {
    const asked: unknown[] = [];
    await snapshot(eco, { pathEnv: env, readRepos: (r) => (asked.push(r), true) });
    expect(asked).toContainEqual({ name: "alpha", env: "posix", kind: "posix" });
    expect(JSON.stringify(asked)).not.toContain(root);
  });
});
