import { trackConsumedVersion } from "./contracts.js";
import { invalidParams } from "./errors.js";
import { findContract, readContextFile } from "./sources.js";
import { parseTables, queryTables, toConditions, type QueryResult } from "./tables.js";
import { extractVersion } from "./text.js";
import type { Input } from "./ops.js";

// ─── bridge_query / beam query ───────────────────────────────────────────────

export interface QueryOutput extends QueryResult {
  /** "contract <name> from <repo>" or "<repo>:<domain>/<component>". */
  source: string;
  /** The document's `## Version`, or null. */
  version: string | null;
}

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);

function fieldList(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  const list = Array.isArray(v) ? v.map(String) : String(v).split(",");
  return list.map((f) => f.trim()).filter(Boolean);
}

export async function runQuery(input: Input): Promise<QueryOutput> {
  const contract = str(input.contract);
  const repo = str(input.repo);
  const domain = str(input.domain);
  const component = str(input.component);

  let content: string;
  let source: string;
  if (contract) {
    if (domain || component || repo) {
      throw invalidParams("Give either contract, or repo/domain/component — not both");
    }
    const found = await findContract(contract);
    // Same pin as bridge_get_contract: bridge_changes then reports drift
    await trackConsumedVersion(contract, found.content, found.source);
    content = found.content;
    source = `contract ${contract} from ${found.source === "local" ? "this repo" : found.source}`;
  } else {
    if (!domain || !component) {
      throw invalidParams("Give a contract, or a domain and component (or 'domain/component')");
    }
    content = await readContextFile(repo === "." ? undefined : repo, domain, component);
    source = `${repo && repo !== "." ? repo : "this repo"}:${domain}/${component}`;
  }

  const result = queryTables(parseTables(content), {
    table: str(input.table),
    where: toConditions(input.where),
    fields: fieldList(input.fields),
  });
  return { source, version: extractVersion(content), ...result };
}
