import { describe, it, expect } from "vitest";
import { cleanCell, parseTables, queryTables, toConditions } from "../../src/tables.js";

const REGISTER = `# Species register

## Version
1.2

### Rules
1. **Canon names only.**

### Peoples (4 — playable)
| id | Canon name (FR) | Flux | Status | Generation keywords (EN) |
|---|---|:---:|---|---|
| \`humain\` | Humains | none | locked | \`human\` |
| \`halbrin\` | Halbrins | Liance | locked (for now) | \`elf-like, four arms\` |
| \`fournel\` | Fournels | Ardence | proposed | \`orc, tusks\` |
| \`huppe\` | Huppés | Ardence | species locked, name proposed | \`griffin, **no wings**\` |

\`\`\`
| not | a | table |
|---|---|---|
| in | a | fence |
\`\`\`

### Beasts
id | Flux
---|---
\`fileciel\` | Élan
\`pipe\` | a \\| b
`;

describe("markdown tables", () => {
  it("names each table by the heading above it and skips fenced code", () => {
    const tables = parseTables(REGISTER);
    expect(tables.map((t) => t.heading)).toEqual(["Peoples (4 — playable)", "Beasts"]);
    expect(tables[0].columns).toEqual(["id", "Canon name (FR)", "Flux", "Status", "Generation keywords (EN)"]);
    expect(tables[0].rows[3]).toMatchObject({ id: "huppe", "Generation keywords (EN)": "griffin, no wings" });
  });

  it("parses tables without outer pipes and keeps escaped pipes in cells", () => {
    const beasts = parseTables(REGISTER)[1];
    expect(beasts.rows).toEqual([
      { id: "fileciel", Flux: "Élan" },
      { id: "pipe", Flux: "a | b" },
    ]);
  });

  it("strips inline formatting from cells", () => {
    expect(cleanCell(" `id` ")).toBe("id");
    expect(cleanCell("**bold** and *italic* and __b__")).toBe("bold and italic and b");
    expect(cleanCell("2 * 3 * 4")).toBe("2 * 3 * 4");
  });

  it("selects a table by heading prefix, ignoring case", () => {
    const tables = parseTables(REGISTER);
    expect(queryTables(tables, { table: "peoples" }).count).toBe(4);
    expect(() => queryTables(tables, {})).toThrow(/has 2 tables — pass table, one of: "Peoples \(4 — playable\)", "Beasts"/);
    expect(() => queryTables(tables, { table: "Heroes" })).toThrow(/No table "Heroes"/);
    expect(() => queryTables(parseTables("# none"), {})).toThrow(/no markdown tables/);
  });

  it("filters with equals and contains, ignoring case and accents", () => {
    const tables = parseTables(REGISTER);
    const ids = (where: unknown, table = "Peoples") =>
      queryTables(tables, { table, where: toConditions(where) }).rows.map((r) => r.id);
    expect(ids({ flux: "ardence" })).toEqual(["fournel", "huppe"]);
    expect(ids(["Status=locked"])).toEqual(["humain"]);
    expect(ids("status~LOCKED")).toEqual(["humain", "halbrin", "huppe"]);
    expect(ids({ "status~": "locked", flux: "Ardence" })).toEqual(["huppe"]);
    expect(ids({ id: ["humain", "fournel"] })).toEqual(["humain", "fournel"]);
    expect(ids({ flux: "elan" }, "Beasts")).toEqual(["fileciel"]);
  });

  it("projects fields in the order asked, by header text", () => {
    const r = queryTables(parseTables(REGISTER), {
      table: "Peoples",
      where: toConditions({ id: "huppe" }),
      fields: ["generation keywords (en)", "ID"],
    });
    expect(r.columns).toEqual(["Generation keywords (EN)", "id"]);
    expect(r.rows).toEqual([{ "Generation keywords (EN)": "griffin, no wings", id: "huppe" }]);
  });

  it("names the columns when one is unknown, and rejects malformed conditions", () => {
    const tables = parseTables(REGISTER);
    expect(() => queryTables(tables, { table: "Beasts", fields: ["colour"] })).toThrow(
      /no column "colour" — columns: "id", "Flux"/
    );
    expect(() => toConditions("no operator")).toThrow(/column=value/);
  });
});
