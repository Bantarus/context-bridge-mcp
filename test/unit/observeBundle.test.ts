import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

/**
 * Hosts bundle the observer into an Electron main process, often as
 * CommonJS, where import.meta is empty: nothing may depend on it at load.
 * Uses the esbuild that the dev toolchain (tsx, vite) already installs.
 */
const esbuild = await import("esbuild").catch(() => null);

describe("context-bridge-mcp/observe bundled as CommonJS", () => {
  it.skipIf(!esbuild)("loads, with no plugin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "observe-cjs-"));
    try {
      const outfile = join(dir, "observe.cjs");
      await esbuild!.build({
        entryPoints: [resolve(import.meta.dirname, "../../dist/observe.js")],
        bundle: true,
        format: "cjs",
        platform: "node",
        outfile,
        logLevel: "silent",
      });
      const m = createRequire(import.meta.url)(outfile);
      for (const fn of ["snapshot", "graph", "timeline", "peek", "pathKind", "bridgeErrorCode"]) {
        expect(typeof m[fn]).toBe("function");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
