import { chmodSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_CSV_LIMITS, type Delimiter } from "./csv.ts";
import type { ImportKind } from "./finding.ts";
import { planImport, type PlanOptions } from "./plan.ts";
import { PROFILE_NAMES, type ProfileName } from "./profiles.ts";
import type { FileInput } from "./records.ts";
import { buildReport, rejectedCsv, renderReportText } from "./report.ts";
import { parseSnapshot, type Snapshot } from "./snapshot.ts";

export const USAGE = `Preview an import. This command only reads; it cannot write to a store.

  migrate [--profile generic|bookmanager|wordstock]
          [--catalogue c.csv] [--inventory i.csv] [--customers k.csv] [--credit s.csv]
          [--existing snapshot.json] [--json report.json] [--rejected rows.csv]
          [--locale en-CA|fr-CA] [--date-order mdy|dmy] [--delimiter ,|;|tab|pipe]
          [--map kind.field=Header]... [--allow-existing-balances] [--show-pii]

Exit codes: 0 clean, 1 errors found, 2 usage.
`;

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
  /** Relative paths are resolved against this. */
  cwd: string;
}

const FILE_FLAGS: Record<string, ImportKind> = {
  "--catalogue": "catalogue",
  "--inventory": "inventory",
  "--customers": "customers",
  "--credit": "store_credit",
};
const VALUE_FLAGS = new Set([...Object.keys(FILE_FLAGS), "--profile", "--existing", "--json", "--rejected", "--locale", "--date-order", "--delimiter", "--map"]);
const SWITCHES = new Set(["--allow-existing-balances", "--show-pii", "--help"]);
const DELIMITERS: Record<string, Delimiter> = { ",": ",", ";": ";", "|": "|", "\t": "\t", comma: ",", semicolon: ";", pipe: "|", tab: "\t" };

class UsageError extends Error {}

function choice<T extends string>(flag: string, value: string | undefined, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw new UsageError(`${flag} must be one of: ${allowed.join(", ")}`);
  return value as T;
}

function parseArgs(argv: readonly string[]) {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  const maps: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    if (SWITCHES.has(flag) && equals === -1) {
      switches.add(flag);
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) throw new UsageError(`unknown argument: ${arg}`);
    const value = equals === -1 ? argv[++i] : arg.slice(equals + 1);
    if (value === undefined || value === "" || (equals === -1 && value.startsWith("--"))) throw new UsageError(`${flag} needs a value`);
    if (flag === "--map") maps.push(value);
    else if (values.has(flag)) throw new UsageError(`${flag} was given twice`);
    else values.set(flag, value);
  }
  return { values, switches, maps };
}

function parseMaps(maps: readonly string[], files: Partial<Record<ImportKind, FileInput>>): void {
  for (const map of maps) {
    const match = /^([a-z_]+)\.([a-z0-9_]+)=(.+)$/s.exec(map);
    const kind = match?.[1] === "credit" ? "store_credit" : (match?.[1] as ImportKind);
    const file = match && Object.hasOwn(files, kind) ? files[kind] : undefined;
    if (!match || !file) throw new UsageError(`--map ${map}: use kind.field=Header for a file you passed`);
    file.mapping = { ...file.mapping, [match[2]!]: match[3]! };
  }
}

function read(path: string, flag: string): Uint8Array {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size > DEFAULT_CSV_LIMITS.maxBytes) throw new Error(`larger than ${DEFAULT_CSV_LIMITS.maxBytes} bytes`);
    return readFileSync(path);
  } catch (cause) {
    throw new UsageError(`${flag}: cannot read ${path}: ${(cause as Error).message}`);
  }
}

const identity = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  try {
    const { values, switches, maps } = parseArgs(argv);
    if (switches.has("--help")) {
      io.out(USAGE);
      return 0;
    }
    const at = (flag: string) => {
      const value = values.get(flag);
      return value === undefined ? undefined : resolve(io.cwd, value);
    };
    const options: PlanOptions = {
      profile: choice<ProfileName>("--profile", values.get("--profile"), PROFILE_NAMES) ?? "generic",
      locale: choice("--locale", values.get("--locale"), ["en-CA", "fr-CA"] as const),
      date_order: choice("--date-order", values.get("--date-order"), ["mdy", "dmy"] as const),
      allow_existing_balances: switches.has("--allow-existing-balances"),
    };
    const rawDelimiter = values.get("--delimiter");
    const delimiter = rawDelimiter === undefined ? undefined : DELIMITERS[rawDelimiter];
    if (rawDelimiter !== undefined && !delimiter) throw new UsageError("--delimiter must be a comma, semicolon, tab or pipe");

    const files: Partial<Record<ImportKind, FileInput>> = {};
    const inputs: string[] = [];
    for (const [flag, kind] of Object.entries(FILE_FLAGS)) {
      const path = at(flag);
      if (!path) continue;
      inputs.push(path);
      files[kind] = { data: read(path, flag), name: values.get(flag)!, delimiter };
    }
    if (inputs.length === 0) throw new UsageError("pass at least one of --catalogue, --inventory, --customers, --credit");
    parseMaps(maps, files);

    let existing: Snapshot | undefined;
    const existingPath = at("--existing");
    if (existingPath) {
      inputs.push(existingPath);
      const bytes = read(existingPath, "--existing");
      try {
        existing = parseSnapshot(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      } catch (cause) {
        throw new UsageError(`--existing: ${(cause as Error).message}`);
      }
    }

    const outputs = [at("--json"), at("--rejected")].filter((p): p is string => p !== undefined);
    const taken = new Set(inputs.map(identity));
    for (const path of outputs) {
      if (taken.has(identity(path))) throw new UsageError(`refusing to overwrite ${path}`);
      taken.add(identity(path));
    }

    const plan = await planImport({ files, existing, options });
    const report = buildReport(plan, { reveal_pii: switches.has("--show-pii") });
    io.out(renderReportText(report, options.locale));
    const write = (flag: string, text: string) => {
      const path = at(flag);
      if (!path) return;
      try {
        // Both outputs can hold business or personal data. `mode` only applies to a new file, so tighten an
        // old one first; devices and pipes are left as they are.
        if (statSync(path, { throwIfNoEntry: false })?.isFile()) chmodSync(path, 0o600);
        writeFileSync(path, text, { mode: 0o600 });
      } catch (cause) {
        throw new UsageError(`${flag}: cannot write ${path}: ${(cause as Error).message}`);
      }
    };
    write("--json", `${JSON.stringify(report, null, 2)}\n`);
    write("--rejected", rejectedCsv(plan));
    if (at("--rejected")) io.out("The rejected-rows file holds original values, including any personal information.\n");
    return plan.error_count > 0 ? 1 : 0;
  } catch (cause) {
    if (!(cause instanceof UsageError)) throw cause;
    io.err(`${cause.message}\n\n${USAGE}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await runCli(process.argv.slice(2), {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    // npm runs the script inside the package; INIT_CWD is where the user typed the command.
    cwd: process.env.INIT_CWD ?? process.cwd(),
  });
}
