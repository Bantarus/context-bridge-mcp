import { readFile } from "fs/promises";
import { existsSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { loadConfig, setConfig } from "./config.js";
import { openBus } from "./bus/core.js";
import { BUS_NAME_RE } from "./bus/envelope.js";
import { findObserverCommand, OBSERVER_COMMANDS, UsageError, type Flags } from "./cli-observe.js";
import { ALIASES, OPERATIONS, findOperation, validateInput, type Input, type Operation } from "./ops.js";
import { readEcosystem } from "./ecosystem.js";
import { BridgeError } from "./errors.js";
import { safeRead } from "./fsutil.js";
import { toCanonicalPath } from "./paths.js";
import { buildPathRedactor } from "./redact.js";
import { formatExposes, namesAtPath, registerRepo } from "./register.js";
import { listPublishedSkills } from "./skills.js";

// ─── CLI adapter: `beam <command>` ───────────────────────────────────────────
//
// The same operations as the bridge_* bus tools, for the human (or an agent
// in a shell). Same rendering, same path redaction. Exit codes: 0 done,
// 1 refused or not found (reason on stderr), 2 usage error.
//
// Two groups live only here, never as MCP tools: the read-only observer
// (`status`, `graph`, `log`, `peek`, see cli-observe.ts) and `register`,
// a registration the human runs.

export const CLI_NAME = "beam";

export interface CliIO {
  out: (s: string) => void;
  err: (s: string) => void;
  readStdin: () => Promise<string | null>;
}

const defaultIO: CliIO = {
  out: (s) => process.stdout.write(s.endsWith("\n") ? s : `${s}\n`),
  err: (s) => process.stderr.write(s.endsWith("\n") ? s : `${s}\n`),
  readStdin: async () => {
    if (process.stdin.isTTY) return null;
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf-8");
  },
};

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** Flags that take no value. */
const BOOLEAN_FLAGS = new Set(["json", "no-repos", "force"]);
/** Flags every observer command accepts. */
const OBSERVER_COMMON = ["json", "no-repos", "ecosystem-root"];
const REGISTER_FLAGS = ["name", "exposes", "stack", "contracts-path", "force", "json"];

const REGISTER = {
  usage: "[<dir>] [--name <name>] [--exposes a,b | --exposes none] [--stack \"...\"] [--contracts-path <dir>] [--force]",
  description:
    "Register a repo in the ecosystem (default: the nearest folder with a .context/). Name, exposes and stack " +
    "come from its .context/manifest.json — project, domain keys plus \"contracts\" and \"skills\" when those " +
    "folders hold anything, and stack — unless given. --exposes none registers a mailbox-only identity. " +
    "Refuses to move a name to another folder, or to give a folder a second name, without --force.",
};

/** The nearest directory at or above `start` that has a .context/ folder. */
export function findRepoRoot(start: string): string {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".context"))) return dir;
    if (dirname(dir) === dir) return resolve(start);
  }
}

function helpText(cmd?: string): string {
  const alias = ALIASES.find((a) => a.name === cmd);
  const op = cmd ? findOperation(cmd) : undefined;
  const obs = cmd ? findObserverCommand(cmd) : undefined;
  if (alias) return `${CLI_NAME} ${alias.name} ${alias.usage}\n\n${alias.description}.`;
  if (op) {
    const params = Object.entries(op.params)
      .map(([k, s]) => `  ${s.positional !== undefined ? `<${k}>` : `--${s.flag ?? kebab(k)}`}  ${s.description}`)
      .join("\n");
    return `${CLI_NAME} ${op.name} ${op.usage}\n\n${op.description}\n\n${params}`;
  }
  if (obs) {
    return (
      `${CLI_NAME} ${obs.name} ${obs.usage}\n\n${obs.description}\n\n` +
      "  --no-repos         read only ECOSYSTEM_ROOT, not repo folders (never wakes a stopped WSL distro)\n" +
      "  --ecosystem-root   the ecosystem folder (default: ECOSYSTEM_ROOT, or ~/.context-bridge)"
    );
  }
  if (cmd === "register") return `${CLI_NAME} register ${REGISTER.usage}\n\n${REGISTER.description}`;
  const rows = [
    ...OPERATIONS.map((o) => [`${o.name} ${o.usage}`, ""]),
    ...ALIASES.map((a) => [`${a.name} ${a.usage}`, a.description]),
  ];
  return [
    `${CLI_NAME} — messages between the repos of a Context Bridge ecosystem`,
    "",
    "Commands (acting as one repo):",
    ...rows.map(([u, d]) => `  ${CLI_NAME} ${u}${d ? `\n      ${d}` : ""}`),
    `  ${CLI_NAME} register ${REGISTER.usage}`,
    "",
    "Observe the whole ecosystem (read-only: nothing is marked read, no cursor or pin moves):",
    ...OBSERVER_COMMANDS.map((c) => `  ${CLI_NAME} ${c.name} ${c.usage}`),
    "",
    `  ${CLI_NAME} help [command]`,
    "",
    "Options: --json (structured output), --repo <path> (act for that repo; default: the nearest",
    "folder with a .context/ at or above the current directory). CONTEXT_ROOT and ECOSYSTEM_ROOT are",
    "honoured as by the MCP server.",
  ].join("\n");
}

interface Tokens {
  positionals: string[];
  flags: Flags;
  help: boolean;
}

function tokenize(argv: string[]): Tokens {
  const args = [...argv];
  const flags: Flags = {};
  const positionals: string[] = [];
  let help = false;
  while (args.length > 0) {
    const a = args.shift()!;
    if (a === "-h" || a === "--help") help = true;
    else if (a.startsWith("--") || a === "-m") {
      const eq = a.indexOf("=");
      const key = a === "-m" ? "message" : eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (BOOLEAN_FLAGS.has(key) && eq < 0) {
        flags[key] = true;
        continue;
      }
      const value = eq > 0 && a !== "-m" ? a.slice(eq + 1) : args.shift();
      if (value === undefined) throw new UsageError(`${a} needs a value`);
      const prev = flags[key];
      flags[key] = prev === undefined || prev === true ? value : [...[prev].flat(), value];
    } else positionals.push(a);
  }
  return { positionals, flags, help };
}

const flagValue = (flags: Flags, name: string): string | undefined => {
  const v = flags[name];
  return typeof v === "string" ? v : Array.isArray(v) ? v.at(-1) : undefined;
};

function checkFlags(cmd: string, flags: Flags, allowed: string[]): void {
  for (const f of Object.keys(flags)) {
    if (!allowed.includes(f)) throw new UsageError(`Unknown option --${f} for "${cmd}". Run "${CLI_NAME} help ${cmd}".`);
  }
}

type Parsed =
  | { kind: "op"; op: Operation; input: Input; json: boolean; repo?: string; file?: string }
  | { kind: "observer"; name: string; positionals: string[]; flags: Flags }
  | { kind: "register"; positionals: string[]; flags: Flags }
  | { kind: "help"; help: string };

export function parseArgs(argv: string[]): Parsed {
  const { positionals, flags, help } = tokenize(argv);
  const [cmd, ...rest] = positionals;
  if (help) return { kind: "help", help: helpText(cmd) };
  if (!cmd || cmd === "help") return { kind: "help", help: helpText(rest[0]) };

  const obs = findObserverCommand(cmd);
  if (obs) {
    checkFlags(cmd, flags, [...OBSERVER_COMMON, ...obs.flags]);
    return { kind: "observer", name: cmd, positionals: rest, flags };
  }
  if (cmd === "register") {
    checkFlags(cmd, flags, REGISTER_FLAGS);
    if (rest.length > 1) throw new UsageError(`Too many arguments. Usage: ${CLI_NAME} register ${REGISTER.usage}`);
    return { kind: "register", positionals: rest, flags };
  }

  const alias = ALIASES.find((a) => a.name === cmd);
  const op = findOperation(alias?.of ?? cmd);
  if (!op) throw new UsageError(`Unknown command "${cmd}". Run "${CLI_NAME} help".`);

  const input: Input = {};
  if (alias) {
    if (rest.length !== 1) throw new UsageError(`Usage: ${CLI_NAME} ${alias.name} ${alias.usage}`);
    input[alias.param] = rest[0];
  } else {
    const byPosition = Object.entries(op.params).filter(([, s]) => s.positional !== undefined);
    if (rest.length > byPosition.length) {
      throw new UsageError(`Too many arguments. Usage: ${CLI_NAME} ${op.name} ${op.usage}`);
    }
    for (const [key, spec] of byPosition) {
      if (rest[spec.positional!] !== undefined) input[key] = rest[spec.positional!];
    }
  }
  for (const [name, value] of Object.entries(flags)) {
    if (name === "json" || name === "repo" || name === "file") continue;
    const hit = Object.entries(op.params).find(
      ([k, s]) => name === (s.flag ?? kebab(k)) || name === k || name === kebab(k)
    );
    if (!hit || value === true) throw new UsageError(`Unknown option --${name} for "${cmd}". Run "${CLI_NAME} help ${cmd}".`);
    input[hit[0]] = value;
  }
  return {
    kind: "op",
    op,
    input,
    json: flags.json === true,
    repo: flagValue(flags, "repo"),
    file: flagValue(flags, "file"),
  };
}

export async function runCli(argv: string[], io: CliIO = defaultIO): Promise<number> {
  let parsed: Parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 2;
  }
  switch (parsed.kind) {
    case "help":
      io.out(parsed.help);
      return 0;
    case "observer":
      return runObserver(parsed.name, parsed.positionals, parsed.flags, io);
    case "register":
      return runRegister(parsed.positionals, parsed.flags, io);
    case "op":
      return runOperation(parsed, io);
  }
}

async function runOperation(parsed: Extract<Parsed, { kind: "op" }>, io: CliIO): Promise<number> {
  const { op, json, repo, file } = parsed;
  const input = { ...parsed.input };

  const root = findRepoRoot(repo ?? process.cwd());
  setConfig(loadConfig(process.env, root));

  let redact = (t: string) => t;
  try {
    redact = buildPathRedactor(await readEcosystem());
  } catch {
    // a malformed ecosystem.json surfaces below with its own message
  }

  try {
    if (op.params.content && input.content === undefined) {
      if (file) input.content = await readFile(resolve(file), "utf-8");
      else {
        const piped = await io.readStdin();
        if (piped !== null) input.content = piped;
      }
    }
    let valid: Input;
    try {
      valid = validateInput(op, input);
    } catch (err) {
      io.err(`${redact(err instanceof Error ? err.message : String(err))}\nUsage: ${CLI_NAME} ${op.name} ${op.usage}`);
      return 2;
    }
    const { result, text } = await op.run({ bus: () => openBus("cli") }, valid);
    io.out(redact(json ? JSON.stringify(result, null, 2) : text));
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.err(redact(err instanceof BridgeError ? message : `Error: ${message}`));
    return 1;
  }
}

async function runObserver(name: string, positionals: string[], flags: Flags, io: CliIO): Promise<number> {
  const cmd = findObserverCommand(name)!;
  const root = resolve(flagValue(flags, "ecosystem-root") ?? loadConfig(process.env).ecosystemRoot);
  try {
    // The observer redacts its own output and errors
    const { result, text } = await cmd.run(root, positionals, flags);
    io.out(flags.json === true ? JSON.stringify(result, null, 2) : text);
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof UsageError) {
      io.err(`${message}\nUsage: ${CLI_NAME} ${cmd.name} ${cmd.usage}`);
      return 2;
    }
    io.err(err instanceof BridgeError ? message : `Error: ${message}`);
    return 1;
  }
}

/** Domains a repo advertises by default: its manifest's domains, plus contracts and skills it holds. */
async function derivedExposes(manifest: Record<string, unknown>, contextDir: string): Promise<string[]> {
  const out = new Set<string>();
  const domains = manifest.domains;
  if (domains && typeof domains === "object" && !Array.isArray(domains)) for (const d of Object.keys(domains)) out.add(d);
  const contracts = join(contextDir, "contracts");
  if (existsSync(contracts)) out.add("contracts");
  if ((await listPublishedSkills(contextDir)).length > 0) out.add("skills");
  return [...out];
}

async function runRegister(positionals: string[], flags: Flags, io: CliIO): Promise<number> {
  const dir = resolve(positionals[0] ?? findRepoRoot(process.cwd()));
  const contextDir = join(dir, ".context");
  // The repo being registered is <dir>, whatever CONTEXT_ROOT says
  const env: NodeJS.ProcessEnv = { ...process.env, CONTEXT_ROOT: contextDir };
  delete env.CONTRACTS_ROOT;
  setConfig(loadConfig(env, dir));

  let redact = (t: string) => t;
  try {
    redact = buildPathRedactor(await readEcosystem(), undefined, dir);
  } catch {
    // reported below
  }
  const fail = (message: string, code = 1) => {
    io.err(redact(message));
    return code;
  };

  try {
    if (!existsSync(contextDir)) {
      return fail(`No .context/ folder in ${dir}. Start the bridge there once (it creates one), then register.`);
    }
    const raw = await safeRead(join(contextDir, "manifest.json"));
    let manifest: Record<string, unknown> = {};
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) manifest = parsed;
      } catch {
        return fail(`${join(contextDir, "manifest.json")} is malformed — fix it first`);
      }
    }
    const project = typeof manifest.project === "string" && manifest.project.trim() ? manifest.project.trim() : null;
    const name = flagValue(flags, "name") ?? project ?? basename(dir);
    const exposesFlag = flagValue(flags, "exposes");
    const exposes =
      exposesFlag === undefined
        ? await derivedExposes(manifest, contextDir)
        : exposesFlag.trim().toLowerCase() === "none"
          ? []
          : exposesFlag.split(",").map((s) => s.trim()).filter(Boolean);
    const stack =
      flagValue(flags, "stack") ?? (typeof manifest.stack === "string" && manifest.stack.trim() ? manifest.stack.trim() : undefined);
    const contractsPath = flagValue(flags, "contracts-path");
    const force = flags.force === true;

    const eco = await readEcosystem();
    const existing = eco.repos[name];
    const canonical = toCanonicalPath(dir);
    const samePath = !!existing && existing.path.toLowerCase() === canonical?.toLowerCase();
    if (existing && !samePath && !force) {
      return fail(`"${name}" is already registered for another folder. Choose another --name, or pass --force to move it here.`);
    }
    const twins = await namesAtPath(dir, name);
    if (twins.length > 0 && !force) {
      return fail(
        `This folder is already registered as ${twins.map((t) => `"${t}"`).join(", ")}: a second name would make its ` +
          `bus identity ambiguous. Re-register it under that name, or pass --force.`
      );
    }
    const changing = ["exposes", "stack", "contracts-path"].some((f) => flags[f] !== undefined);
    if (existing && samePath && !changing && !force) {
      const msg = `"${name}" is already registered for this folder (exposes: ${formatExposes(existing.exposes)}). Nothing changed; pass --exposes or --stack to change it.`;
      io.out(redact(flags.json === true ? JSON.stringify({ name, changed: false, exposes: existing.exposes }, null, 2) : msg));
      return 0;
    }

    const warnings: string[] = [];
    if (!BUS_NAME_RE.test(name)) warnings.push(`"${name}" can't be used on the bus: use letters, digits, ".", "_" and "-"`);
    if (project && project !== name) {
      warnings.push(`its manifest says "project": "${project}"; set it to "${name}" so its changelog entries are signed with this name`);
    }
    if (!project) warnings.push(`its manifest has no "project"; set it to "${name}" so its changelog entries are signed with this name`);
    for (const t of twins) warnings.push(`this folder is also registered as "${t}"`);

    const r = await registerRepo({ name, path: dir, exposes, stack, contractsPath });
    if (r.unreachable) warnings.push(r.unreachable);
    const lines = [
      `✓ ${r.previous ? "Re-registered" : "Registered"} "${r.name}"`,
      `  exposes: ${formatExposes(r.exposes)}`,
      ...(r.stack ? [`  stack: ${r.stack}`] : []),
      ...warnings.map((w) => `  ⚠ ${w}`),
    ];
    io.out(
      redact(
        flags.json === true
          ? JSON.stringify({ name: r.name, changed: true, exposes: r.exposes, stack: r.stack ?? null, reregistered: !!r.previous, warnings }, null, 2)
          : lines.join("\n")
      )
    );
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail(err instanceof BridgeError ? message : `Error: ${message}`);
  }
}
