import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { GeneratorError, InputParseError, SourceError } from "./errors.ts";
import { analyzeSnapshot, buildFetchRecord } from "./analyze/pipeline.ts";
import {
  generateMarketplace,
  isUpToDate,
  readPreviousGeneration,
  repoNameFromOrigin,
  sourceAuthorName,
  type GenerationRecord,
} from "./generate/generate.ts";
import { parseSourceInput } from "./input/parse-input.ts";
import { resolveSource } from "./source/resolve.ts";
import type { FetchRecord } from "./types.ts";

const HELP = `usage: bun run forge <command> [args]

commands:
  fetch <github-url|owner/repo|local-path> [--out <file>]
      Resolve the source (no code execution) and write a fetch record (JSON).
      With --out the record is written to that file; otherwise printed to stdout.
  analyze <github-url|owner/repo|local-path> [--out <dir>]
      Fetch and analyze the source; write fetch.json, discovery.json,
      readme.json, skillmd.json, resources.json, modes.json and ir.json
      into --out dir (or print discovery JSON to stdout).
  generate <github-url|owner/repo|local-path> [--out <dir>] [--owner <name>]
      Full pipeline (fetch → analyze → IR → generate). Writes the marketplace
      tree plus generation.json into --out dir (default: dist/<plugin>).
      The catalog owner defaults to the source author (manifest author or
      GitHub owner); local sources prompt for it when run interactively.
`;

/** Shared `<source> [--out <target>] [--owner <name>]` argument parsing.
 * Exported for tests. A missing, blank, or flag-like `--owner` value counts
 * as unset (the bare flag, or a stray `--out`-style token) so it falls
 * through to the generator's author resolution chain. */
export function parseOutArgs(rest: string[]): {
  source: string | undefined;
  out: string | undefined;
  outGiven: boolean;
  owner: string | undefined;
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
  const positional = rest.filter(
    (arg, index) =>
      arg !== "--out" &&
      arg !== "--owner" &&
      !(outFlag >= 0 && index === outFlag + 1) &&
      !(ownerFlag >= 0 && index === ownerFlag + 1),
  );
  return { source: positional[0], out, outGiven: outFlag >= 0, owner };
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
  ownerOverride: string | undefined,
): Promise<void> {
  const request = parseSourceInput(input);
  const snapshot = await resolveSource(request);
  try {
    const analysis = await analyzeSnapshot(request.raw, snapshot);
    const dir = resolve(
      outDir ?? join("dist", repoNameFromOrigin(analysis.forgeIr.source.origin)),
    );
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
        const { source, out, owner } = parseOutArgs(rest);
        if (!source) {
          process.stderr.write(
            "generate requires <source> and optional --out <dir>\n",
          );
          return 2;
        }
        await cmdGenerate(source, out, owner);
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
