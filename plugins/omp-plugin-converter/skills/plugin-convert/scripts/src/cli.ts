import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { GeneratorError, InputParseError, SourceError } from "./errors.ts";
import { analyzeSnapshot, buildFetchRecord } from "./analyze/pipeline.ts";
import {
  generateMarketplace,
  isUpToDate,
  readPreviousGeneration,
  repoNameFromOrigin,
  slugifyName,
  sourceAuthorName,
  type GenerationRecord,
} from "./generate/generate.ts";
import { parseSourceInput } from "./input/parse-input.ts";
import {
  ompMarketplacesCacheDir,
  ompMarketplacesRegistryPath,
} from "./ompdir.ts";
import { resolveSource } from "./source/resolve.ts";
import { isRecord, type FetchRecord } from "./types.ts";

const HELP = `usage: bun run convert <command> [args]

commands:
  fetch <github-url|owner/repo|local-path> [--out <file>]
      Resolve the source (no code execution) and write a fetch record (JSON).
      With --out the record is written to that file; otherwise printed to stdout.
  analyze <github-url|owner/repo|local-path> [--out <dir>]
      Fetch and analyze the source; write fetch.json, discovery.json,
      readme.json, skillmd.json, resources.json, modes.json and ir.json
      into --out dir (or print discovery JSON to stdout).
  generate <github-url|owner/repo|local-path> [--out <dir>] [--owner <name>]
      [--no-register]
      Full pipeline (fetch → analyze → IR → generate). Writes the marketplace
      tree plus generation.json into --out dir. Default: omp's marketplace
      cache, <omp>/plugins/cache/marketplaces/<plugin> (~/.omp; PI_CONFIG_DIR,
      OMP_PROFILE/PI_PROFILE and $XDG_DATA_HOME/omp resolve like omp itself).
      The default target must be new or a previous converter output — a git
      checkout there (omp's own marketplace clone of the same name) is
      refused. Explicit --out keeps cwd-relative semantics.
      Afterwards registers the marketplace via "omp plugin marketplace add"
      (pass --no-register to skip; "already exists" is reported as a note,
      with a repoint hint when the registered source points elsewhere).
      The catalog owner defaults to the source author (manifest author or
      GitHub owner); local sources prompt for it when run interactively.
`;

/** Shared `<source> [--out <target>] [--owner <name>] [--no-register]`
 * argument parsing. Exported for tests. A missing, blank, or flag-like
 * `--owner` value counts as unset (the bare flag, or a stray `--out`-style
 * token) so it falls through to the generator's author resolution chain.
 * `register` defaults to true — generate registers the output with
 * `omp plugin marketplace add` unless `--no-register` is passed. */
export function parseOutArgs(rest: string[]): {
  source: string | undefined;
  out: string | undefined;
  outGiven: boolean;
  owner: string | undefined;
  register: boolean;
} {
  const outFlag = rest.indexOf("--out");
  const ownerFlag = rest.indexOf("--owner");
  const out = outFlag >= 0 ? rest[outFlag + 1] : undefined;
  const rawOwner = ownerFlag >= 0 ? rest[ownerFlag + 1] : undefined;
  const owner =
    rawOwner !== undefined &&
    rawOwner.trim() !== "" &&
    !rawOwner.startsWith("--")
      ? rawOwner.trim()
      : undefined;
  const register = !rest.includes("--no-register");
  const positional = rest.filter(
    (arg, index) =>
      arg !== "--out" &&
      arg !== "--owner" &&
      arg !== "--register" &&
      arg !== "--no-register" &&
      !(outFlag >= 0 && index === outFlag + 1) &&
      !(ownerFlag >= 0 && index === ownerFlag + 1),
  );
  return { source: positional[0], out, outGiven: outFlag >= 0, owner, register };
}

/** Default generate output: omp's marketplace cache, one directory per
 * converted marketplace (`<omp>/plugins/cache/marketplaces/<plugin>`).
 * The omp root resolves like omp itself (Windows `%USERPROFILE%\.omp`,
 * Linux/macOS `~/.omp` or a migrated `$XDG_DATA_HOME/omp`, profiles too), so
 * conversions land in the same omp-managed tree on every machine and cwd
 * stops mattering (the /plugin-convert extension spawns without a cwd override). */
export function defaultGenerateDir(origin: string, home?: string): string {
  const cache = ompMarketplacesCacheDir(home === undefined ? {} : { home });
  return join(cache, slugifyName(repoNameFromOrigin(origin), origin));
}

/** Refuse to write the DEFAULT target over a directory that is not a
 * previous converter output. omp manages marketplace cache dirs itself and
 * replaces same-named git clones wholesale (promoteCloneToCache rm's the
 * target), so a git checkout there must never be rewritten; anything else
 * without a generation record is not converter's either. Explicit --out targets
 * keep the old semantics — the user picked the path. */
export async function assertConverterTarget(dir: string): Promise<void> {
  if (!existsSync(dir)) return;
  if (existsSync(join(dir, ".git"))) {
    throw new GeneratorError(
      `refusing to write ${dir}: it is a git checkout (omp's marketplace clone of the same name, or another repo). Remove it or pass --out <dir>`,
    );
  }
  if ((await readPreviousGeneration(dir)) === null) {
    throw new GeneratorError(
      `refusing to write ${dir}: it exists but holds no converter generation.json. Remove it or pass --out <dir>`,
    );
  }
}

/** Ask the user for the marketplace owner (author) name on a TTY; empty
 * input resolves to "unknown" via the generator's fallback chain. */
async function promptAuthor(): Promise<string | null> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (
    await rl.question("marketplace owner.name (author) [empty = unknown]: ")
  ).trim();
  rl.close();
  return answer === "" ? null : answer;
}

/** Register the written marketplace tree with omp via its own CLI
 * (`omp plugin marketplace add <dir>`). Local marketplaces are read from the
 * registered path, so no omp-internal state is written here. Never throws:
 * registration trouble is reported, the conversion itself already succeeded.
 * "already exists" is a note, not an error — re-running generate against a
 * registered marketplace is the normal idempotent case.
 * Exported for tests: the omp invocation is mocked there. */
export async function registerMarketplace(
  dir: string,
  plugin: string | null,
  marketplace: string | null,
): Promise<void> {
  if (plugin === null || marketplace === null) {
    process.stderr.write(
      `warning: cannot derive install ID from generation.json; register manually: omp plugin marketplace add ${dir}\n`,
    );
    return;
  }
  const installCmd = `omp plugin install ${plugin}@${marketplace}`;
  const omp = process.platform === "win32" ? "omp.exe" : "omp";
  try {
    const proc = Bun.spawn(
      [omp, "plugin", "marketplace", "add", dir],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode === 0) {
      process.stdout.write(
        `marketplace registered: ${marketplace} → install with: ${installCmd}\n`,
      );
    } else {
      const detail = `${stdout}\n${stderr}`.trim();
      if (/already exists/i.test(detail)) {
        const repoint = repointNote(
          marketplace,
          dir,
          await readFile(ompMarketplacesRegistryPath(), "utf8").catch(() => null),
        );
        process.stdout.write(
          `marketplace ${marketplace} is already registered; install with: ${installCmd}\n${repoint}`,
        );
      } else {
        process.stderr.write(
          `warning: marketplace add failed: ${detail || `exit code ${exitCode}`}\nregister manually: omp plugin marketplace add ${dir}\nthen: ${installCmd}\n`,
        );
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `warning: marketplace add failed: ${message}\nregister manually: omp plugin marketplace add ${dir}\nthen: ${installCmd}\n`,
    );
  }
}

/** When a marketplace of this name is already registered but its stored
 * source points elsewhere (e.g. an older default output dir), say how to
 * repoint it — omp registers one source per name, so "already exists"
 * would otherwise hide that installs would keep coming from the old tree.
 * Pure over the already-read registry text (test seam); the caller reads the
 * file. Windows registry paths may differ only in letter case, so the
 * comparison ignores case there. */
export function repointNote(
  marketplace: string,
  dir: string,
  registryText: string | null,
): string {
  try {
    if (registryText === null) return "";
    const json: unknown = JSON.parse(registryText);
    if (!isRecord(json) || !Array.isArray(json.marketplaces)) return "";
    for (const entry of json.marketplaces) {
      if (!isRecord(entry) || typeof entry.name !== "string") continue;
      if (entry.name.toLowerCase() !== marketplace.toLowerCase()) continue;
      const { sourceUri, sourceType } = entry;
      if (typeof sourceUri !== "string") return "";
      // Only a LOCAL registration can be "pointing at the old default" —
      // git/github registrations are expected to differ from a local output
      // dir (release flows regenerate there on purpose).
      if (sourceType !== "local") return "";
      const registered = resolve(sourceUri);
      const target = resolve(dir);
      const same =
        process.platform === "win32"
          ? registered.toLowerCase() === target.toLowerCase()
          : registered === target;
      if (!same) {
        return [
          `note: registered source points elsewhere: ${sourceUri}`,
          `repoint it to the new output dir:`,
          `  omp plugin marketplace remove ${marketplace}`,
          `  omp plugin marketplace add ${dir}`,
          "",
        ].join("\n");
      }
      return "";
    }
    return "";
  } catch {
    return "";
  }
}

async function cmdFetch(input: string, out: string | undefined): Promise<void> {
  const request = parseSourceInput(input);
  const snapshot = await resolveSource(request);
  try {
    const record = buildFetchRecord({ ...snapshot, source: request.raw });
    await writeJson(record, out, "fetch record written");
  } finally {
    await snapshot.cleanup();
  }
}

async function cmdAnalyze(
  input: string,
  outDir: string | undefined,
): Promise<void> {
  const request = parseSourceInput(input);
  const snapshot = await resolveSource(request);
  try {
    const analysis = await analyzeSnapshot(request.raw, snapshot);
    if (outDir) {
      const dir = resolve(outDir);
      await mkdir(dir, { recursive: true });
      const records: Record<string, unknown> = {
        "fetch.json": analysis.fetchRecord,
        "discovery.json": analysis.discovery,
        "readme.json": analysis.readmeRecord,
        "skillmd.json": analysis.skillMdRecord,
        "resources.json": analysis.resourcesRecord,
        "modes.json": analysis.modes,
        "ir.json": analysis.forgeIr,
      };
      for (const [name, record] of Object.entries(records)) {
        await writeFile(
          join(dir, name),
          `${JSON.stringify(record, null, 2)}\n`,
          "utf8",
        );
      }
      process.stdout.write(`analysis records written: ${dir}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(analysis.discovery, null, 2)}\n`);
    }
  } finally {
    await snapshot.cleanup();
  }
}

async function cmdGenerate(
  input: string,
  outDir: string | undefined,
  outGiven: boolean,
  ownerOverride: string | undefined,
  register: boolean,
): Promise<void> {
  const request = parseSourceInput(input);
  const snapshot = await resolveSource(request);
  try {
    const analysis = await analyzeSnapshot(request.raw, snapshot);
    const dir = resolve(
      outDir ?? defaultGenerateDir(analysis.forgeIr.source.origin),
    );
    if (!outGiven) {
      await assertConverterTarget(dir);
    }
    const previous = await readPreviousGeneration(dir);
    // An explicit --owner is a user-visible metadata change: regenerate (and
    // bump) even when the source is unchanged — nothing in the generation
    // record carries the owner, so the plain up-to-date check cannot see it.
    if (
      ownerOverride === undefined &&
      isUpToDate(previous, analysis.forgeIr.source)
    ) {
      process.stdout.write(
        `up to date: ${dir} (source ${analysis.forgeIr.source.commit?.slice(0, 7) ?? analysis.forgeIr.source.contentHash.slice(0, 12)} matches the last conversion, version ${previous?.version})\n`,
      );
      if (register) {
        await registerMarketplace(
          dir,
          previous?.plugin ?? null,
          previous?.marketplace ?? null,
        );
      }
      return;
    }
    let owner = ownerOverride ?? null;
    // Local self-made sources ask for the author interactively (user policy
    // 2026-12-04); GitHub sources resolve it from the URL, spawned/non-TTY
    // runs skip the prompt and fall through to "unknown".
    if (
      owner === null &&
      analysis.forgeIr.source.transport === "local" &&
      process.stdin.isTTY &&
      (await sourceAuthorName(analysis.forgeIr, snapshot.root)) === null
    ) {
      owner = await promptAuthor();
    }
    const record: GenerationRecord = await generateMarketplace(
      analysis.forgeIr,
      snapshot.root,
      dir,
      previous,
      owner,
    );
    await writeFile(
      join(dir, "generation.json"),
      `${JSON.stringify(record, null, 2)}\n`,
      "utf8",
    );
    process.stdout.write(
      `marketplace written: ${dir} (plugin ${record.plugin}@${record.marketplace}, version ${record.version.value}, ${record.files.length} files)\n`,
    );
    for (const warning of record.warnings) {
      process.stdout.write(`warning: ${warning}\n`);
    }
    for (const file of record.removed) {
      process.stdout.write(`removed: ${file}\n`);
    }
    if (register) {
      await registerMarketplace(dir, record.plugin, record.marketplace);
    }
  } finally {
    await snapshot.cleanup();
  }
}

async function writeJson(
  record: FetchRecord,
  out: string | undefined,
  label: string,
): Promise<void> {
  const json = JSON.stringify(record, null, 2);
  if (out) {
    const target = resolve(out);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${json}\n`, "utf8");
    process.stdout.write(`${label}: ${target}\n`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(HELP);
    return command ? 0 : 2;
  }
  try {
    switch (command) {
      case "fetch": {
        const { source, out, outGiven } = parseOutArgs(rest);
        if (!source || (outGiven && !out)) {
          process.stderr.write(
            "fetch requires <source> and optional --out <file>\n",
          );
          return 2;
        }
        await cmdFetch(source, out);
        return 0;
      }
      case "analyze": {
        const { source, out, outGiven } = parseOutArgs(rest);
        if (!source || (outGiven && !out)) {
          process.stderr.write(
            "analyze requires <source> and optional --out <dir>\n",
          );
          return 2;
        }
        await cmdAnalyze(source, out);
        return 0;
      }
      case "generate": {
        const { source, out, outGiven, owner, register } = parseOutArgs(rest);
        if (!source) {
          process.stderr.write(
            "generate requires <source> and optional --out <dir>\n",
          );
          return 2;
        }
        await cmdGenerate(source, out, outGiven, owner, register);
        return 0;
      }
      default:
        process.stderr.write(`unknown command: ${command}\n${HELP}`);
        return 2;
    }
  } catch (error) {
    if (
      error instanceof InputParseError ||
      error instanceof SourceError ||
      error instanceof GeneratorError
    ) {
      process.stderr.write(`${error.name}: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

// Runs only when bun executes this file directly (pi-extension spawn); unit
// tests import parseOutArgs without triggering the CLI.
if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
