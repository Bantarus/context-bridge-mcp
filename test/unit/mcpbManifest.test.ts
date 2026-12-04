import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TOOLS } from "../../src/tools/index.js";
import { loadConfig } from "../../src/config.js";

describe("MCPB bundle manifest", () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "../../manifest.json"), "utf-8"));

  it("lists exactly the tools the server registers", () => {
    const listed = manifest.tools.map((t: { name: string }) => t.name).sort();
    expect(listed).toEqual(TOOLS.map((t) => t.name).sort());
  });

  it("lets the host choose the identity (CONTEXT_ROOT)", () => {
    expect(manifest.server.mcp_config.env.CONTEXT_ROOT).toBe("${user_config.context_root}");
    expect(manifest.user_config.context_root.required).toBe(false);
  });

  it("treats an unfilled placeholder as unset", () => {
    const c = loadConfig({ CONTEXT_ROOT: "${user_config.context_root}", ECOSYSTEM_ROOT: "/eco" }, "/work/repo");
    expect(c.contextRoot).toBe(join("/work/repo", ".context"));
    expect(c.ecosystemRoot).toBe("/eco");
  });
});
