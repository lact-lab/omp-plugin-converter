import { cp, mkdir, readFile, readdir, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { stringify as yamlStringify } from "yaml";
import { GeneratorError } from "../errors.ts";
import { comparePaths, expandHomePath, isRecord } from "../types.ts";
import { splitFrontmatter } from "../analyze/skillmd.ts";
import {
  buildModesDefinition,
  type ModeSwitchRecord,
} from "../extension/modes.ts";
import {
  resolveImportCandidates,
  runtimeEntrySource,
  type ExtensionRuntimeInfo,
} from "../extension/runtime.ts";
import type { ForgeIr, IrCommand, IrMode, IrSkill } from "../ir/ir.ts";

/**
 * Plugin Generator (TASKS 3-2/3-3/3-4). Consumes a ForgeIr plus a read-only
 * source root (byte access for verbatim copies) and writes a marketplace-repo
 * shaped distribution tree. All conversion decisions come from the IR and
 * `10_Knowledge/Decisions/phase3-generator-design.md`; no analysis is re-run.
 */

/** OMP plugin/marketplace name rule: ASCII alnum, hyphen, dot; ≤64 chars;
 * must start and end alphanumeric (Findings omp-marketplace-spec). A
 * single alphanumeric character is valid. */
const NAME_RE = /^(?:[A-Za-z0-9][A-Za-z0-9.-]{0,62})?[A-Za-z0-9]$/;

export interface GeneratedFile {
  path: string;
  bytes: number;
  origin: "copy" | "generate";
}

export interface GenerationRecord {
  plugin: string;
  marketplace: string;
  version: { value: string; source: string };
  /** Update state: first conversion, or a source update that was rebumped. */
  update: "first" | "regenerated";
  /** Source identity carried forward for update detection (TASKS 5-1). */
  source: { origin: string; transport: string; commit: string | null; contentHash: string };
  description: string | null;
  files: GeneratedFile[];
  /** Stale files from earlier runs deleted this run (paths as in `files`). */
  removed: string[];
  modeSwitches: ModeSwitchRecord[];
  extensionRuntime: ExtensionRuntimeInfo;
  bundlePolicy: "all-skill-dir-files";
  excluded: string[];
  warnings: string[];
}

/** State of the last conversion in an output dir (generation.json summary). */
export interface PreviousGeneration {
  commit: string | null;
  contentHash: string | null;
  version: string;
  /** Names as written in the record (absent/null in legacy records). */
  plugin?: string | null;
  marketplace?: string | null;
}

export interface SourceIdentity {
  commit: string | null;
  contentHash: string;
}

/** Same source as the last conversion → nothing to do (TASKS 5-1). Git
 * commits anchor identity, but a commit alone cannot prove freshness: a
 * local git repo can change without a new commit (dirty tree), so equal
 * commits also need an equal content hash. Commit-less sources (local
 * non-git dirs) compare by hash only. */
export function isUpToDate(
  previous: PreviousGeneration | null,
  current: SourceIdentity | null,
): boolean {
  if (previous === null || current === null) return false;
  if (previous.commit !== null && current.commit !== null) {
    return (
      previous.commit === current.commit &&
      previous.contentHash !== null &&
      previous.contentHash === current.contentHash
    );
  }
  if (previous.contentHash !== null) {
    return previous.contentHash === current.contentHash;
  }
  return false;
}

/** Next distribution version after a source update. Semver gets a patch bump
 * (suffix kept: `3.1.1→3.1.2`, `1.0.0-beta→1.0.1-beta`); non-semver gets a
 * `-converter.N` counter (D-4, Decisions phase5-marketplace-design). */
export function bumpVersion(version: string): string {
  const semver = /^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)(?<rest>.*)$/.exec(
    version,
  );
  if (semver?.groups) {
    return `${semver.groups.major}.${semver.groups.minor}.${Number(semver.groups.patch) + 1}${semver.groups.rest}`;
  }
  const counter = /-converter\.(?<n>\d+)$/.exec(version);
  if (counter?.groups) {
    return `${version.slice(0, counter.index)}-converter.${Number(counter.groups.n) + 1}`;
  }
  return `${version}-converter.1`;
}

/** Summarize the last conversion recorded in `<outDir>/generation.json`
 * (null when absent or malformed). */
export async function readPreviousGeneration(
  outDir: string,
): Promise<PreviousGeneration | null> {
  const text = await readFile(join(outDir, "generation.json"), "utf8").catch(
    () => null,
  );
  if (text === null) return null;
  const json = readJson(text);
  if (json === null) return null;
  if (!isRecord(json.version) || typeof json.version.value !== "string") {
    return null;
  }
  const source = isRecord(json.source) ? json.source : null;
  const commit = typeof source?.commit === "string" ? source.commit : null;
  const contentHash =
    typeof source?.contentHash === "string" ? source.contentHash : null;
  const plugin = typeof json.plugin === "string" ? json.plugin : null;
  const marketplace =
    typeof json.marketplace === "string" ? json.marketplace : null;
  return {
    commit,
    contentHash,
    version: json.version.value,
    plugin,
    marketplace,
  };
}

interface ContainerInfo {
  description: string | null;
  author: { name: string; url?: string } | null;
  version: string | null;
  versionSource: string | null;
}

/** Record paths are posix (snapshot/IR convention); only the fs target uses
 * the platform join. */
const relPath = (...parts: string[]): string => parts.join("/");

function readJson(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Bare package specifiers (no ./, /, drive, node:, bun:, data:, #) imported
 * by a bundled JS/TS file — candidates for shipping as plugin dependencies
 * (audit follow-up 1: the CLI bundled into a plugin must resolve its deps
 * from the shared plugin node_modules OMP installs per package.json). */
function bareSpecifiers(text: string): string[] {
  const specs: string[] = [];
  for (const match of text.matchAll(
    /(?:require\(\s*|from\s+|import\s+|import\s*\(\s*)["']([^"']+)["']/g,
  )) {
    const spec = match[1] ?? "";
    if (!/^(?:\.{1,2}\/|\/|[A-Za-z]:[\\/]|node:|bun:|data:|#)/.test(spec)) {
      specs.push(spec);
    }
  }
  return specs;
}

/** Package name of a bare specifier ("yaml/x" → "yaml", "@s/p/x" → "@s/p"). */
function depName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@")
    ? parts.slice(0, 2).join("/")
    : (parts[0] ?? specifier);
}

/** Source package.json dependencies (name → range). For subpath sources the
 * subpath-root manifest wins; {} when the source has no dependencies. */
async function readSourceDependencies(
  ir: ForgeIr,
  sourceRoot: string,
): Promise<Record<string, string>> {
  const candidates = ["package.json"];
  for (const marker of [ir.container.pluginJson, ir.container.claudePluginJson]) {
    if (marker !== null && marker.includes("/")) {
      candidates.push(`${marker.split("/")[0]}/package.json`);
    }
  }
  for (const candidate of candidates) {
    const text = await readSnapshotText(sourceRoot, candidate);
    if (text === null) continue;
    const deps = readJson(text)?.dependencies;
    if (!isRecord(deps)) continue;
    const out: Record<string, string> = {};
    for (const [name, range] of Object.entries(deps)) {
      if (typeof range === "string") out[name] = range;
    }
    if (Object.keys(out).length > 0) return out;
  }
  return {};
}

async function readSnapshotText(
  sourceRoot: string,
  relPath: string,
): Promise<string | null> {
  return readFile(join(sourceRoot, ...relPath.split("/")), "utf8").catch(
    () => null,
  );
}

/** Derive the plugin slug from a repo origin (GitHub URL or local path).
 * Defined in the IR module (naming anchor for repo-root skills). */
import { repoNameFromOrigin } from "../ir/ir.ts";
export { repoNameFromOrigin };

export function slugifyName(input: string, context: string): string {
  let slug = input
    .replace(/[^A-Za-z0-9.-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  if (slug.length > 64) slug = slug.slice(0, 64).replace(/[.-]+$/, "");
  if (!NAME_RE.test(slug)) {
    throw new GeneratorError(
      `cannot derive a valid OMP plugin name from ${context}: "${slug}"`,
    );
  }
  return slug;
}

/** Container manifest chain (design: .claude-plugin/plugin.json → plugin.json).
 * Reads the manifests once per generation run. */
export async function readContainer(
  ir: ForgeIr,
  sourceRoot: string,
): Promise<ContainerInfo> {
  const info: ContainerInfo = {
    description: null,
    author: null,
    version: null,
    versionSource: null,
  };
  const manifests: { path: string | null; label: string }[] = [
    { path: ir.container.claudePluginJson, label: ".claude-plugin/plugin.json" },
    { path: ir.container.pluginJson, label: "plugin.json" },
  ];
  for (const manifest of manifests) {
    if (manifest.path === null) continue;
    const text = await readSnapshotText(sourceRoot, manifest.path);
    if (text === null) continue;
    const json = readJson(text);
    if (json === null) continue;
    if (info.description === null && typeof json.description === "string") {
      info.description = json.description;
    }
    if (info.author === null && isRecord(json.author)) {
      info.author = {
        name: typeof json.author.name === "string" ? json.author.name : "",
        ...(typeof json.author.url === "string" ? { url: json.author.url } : {}),
      };
      if (info.author.name === "") info.author = null;
    }
    if (
      info.version === null &&
      typeof json.version === "string" &&
      /\d/.test(json.version)
    ) {
      info.version = json.version;
      info.versionSource = manifest.label;
    }
  }
  return info;
}

export function deriveVersion(
  ir: ForgeIr,
  container: ContainerInfo,
): { value: string; source: string } {
  if (container.version !== null) {
    return { value: container.version, source: container.versionSource ?? "" };
  }
  for (const skill of ir.skills) {
    const metadata = isRecord(skill.frontmatter?.metadata)
      ? (skill.frontmatter?.metadata as Record<string, unknown>)
      : null;
    const version = metadata?.version;
    if (typeof version === "string" && /\d/.test(version)) {
      return { value: version, source: `${skill.name} frontmatter metadata.version` };
    }
  }
  return { value: "0.0.0", source: "fallback" };
}

/** name/description presence decides verbatim copy vs frontmatter rebuild. */
function frontmatterIsCompliant(
  frontmatter: Record<string, unknown> | null,
): boolean {
  if (frontmatter === null) return false;
  return (
    typeof frontmatter.name === "string" &&
    frontmatter.name.length > 0 &&
    typeof frontmatter.description === "string" &&
    frontmatter.description.length > 0
  );
}

/** Rebuild SKILL.md frontmatter when the source lacks name/description
 * (design: verbatim copy otherwise). `parts` is the already-parsed file.
 * Returns null when the skill cannot comply (no description anywhere) —
 * the caller skips the whole skill instead of synthesizing content. */
function rebuildSkillMd(
  skill: IrSkill,
  parts: { frontmatter: Record<string, unknown> | null; body: string },
): string | null {
  const { frontmatter, body } = parts;
  if (frontmatter === null) return null;
  const compliant: Record<string, unknown> = {
    name: typeof frontmatter.name === "string" ? frontmatter.name : skill.name,
    description:
      typeof frontmatter.description === "string"
        ? frontmatter.description
        : null,
  };
  if (compliant.description === null) return null;
  for (const key of ["license", "compatibility", "metadata", "allowed-tools"]) {
    const value = frontmatter[key];
    if (value !== undefined) compliant[key] = value;
  }
  for (const [key, value] of Object.entries(frontmatter)) {
    if (!(key in compliant)) compliant[key] = value;
  }
  return `---\n${yamlStringify(compliant, { lineWidth: 0 })}---\n${body}`;
}

/** TOML basic-string escapes. `\\` must resolve in the same pass as the
 * other escapes: sequential `.replace()` calls turned `"a\\nb"` into
 * backslash + newline instead of the literal `\n`. */
const BASIC_ESCAPES: Record<string, string> = {
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  '"': '"',
  "\\": "\\",
};

/** Minimal TOML command parser for the `{description,prompt}` shape used by
 * Pi-style command files. Supports basic and literal single-line strings
 * plus `"""` multiline basic strings. */
export function parseCommandToml(
  text: string,
): { description: string | null; prompt: string | null } {
  const result: { description: string | null; prompt: string | null } = {
    description: null,
    prompt: null,
  };
  const lines = text.split(/\r?\n/);
  let index = 0;
  const decodeBasic = (raw: string): string =>
    raw.replace(
      /\\u([0-9a-fA-F]{4})|\\(.)/g,
      (_, hex: string | undefined, ch: string | undefined) =>
        hex !== undefined
          ? String.fromCharCode(Number.parseInt(hex, 16))
          : (BASIC_ESCAPES[ch ?? ""] ?? ch ?? ""),
    );
  while (index < lines.length) {
    const line = lines[index] ?? "";
    index += 1;
    if (/^\s*(#.*)?$/.test(line)) continue;
    const match = /^\s*([A-Za-z_][\w-]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1] ?? "";
    let value = match[2] ?? "";
    if (value.startsWith('"""')) {
      // Same-line form: prompt = """text"""
      const inline = value.slice(3).indexOf('"""');
      if (inline >= 0) {
        result[key as "description" | "prompt"] = decodeBasic(
          value.slice(3, 3 + inline),
        );
        continue;
      }
      const body: string[] = [value.slice(3)];
      let closed = false;
      while (index <= lines.length) {
        const current = lines[index] ?? "";
        index += 1;
        const end = current.indexOf('"""');
        if (end >= 0) {
          body.push(current.slice(0, end));
          closed = true;
          break;
        }
        body.push(current);
      }
      if (!closed) throw new GeneratorError(`unterminated TOML string for ${key}`);
      // TOML: newlines immediately following the opening delimiter are trimmed.
      const joined = body.join("\n").replace(/^\n+/, "");
      result[key as "description" | "prompt"] = decodeBasic(joined);
      continue;
    }
    const basic = /^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(value);
    if (basic?.[1] !== undefined) {
      result[key as "description" | "prompt"] = decodeBasic(basic[1]);
      continue;
    }
    const literal = /^'([^']*)'\s*(?:#.*)?$/.exec(value);
    if (literal?.[1] !== undefined) {
      result[key as "description" | "prompt"] = literal[1];
      continue;
    }
  }
  return result;
}

function adaptArguments(text: string): string {
  return text.replace(/\{\{\s*args\s*\}\}/g, "$ARGUMENTS");
}

/** Convert a Pi-style TOML command to an OMP markdown command. */
export function tomlToCommandMd(toml: {
  description: string | null;
  prompt: string | null;
}): string {
  if (toml.prompt === null) {
    throw new GeneratorError("command TOML has no prompt key");
  }
  const frontmatter = toml.description === null
    ? ""
    : yamlStringify({ description: toml.description }, { lineWidth: 0 });
  return `---\n${frontmatter}---\n\n${adaptArguments(toml.prompt).trim()}\n`;
}

/** Convert a markdown command file (adapter form) to the OMP command shape. */
export function mdCommandToCommandMd(text: string): string {
  const { frontmatter, body } = splitFrontmatter(text);
  const fm: Record<string, unknown> = {};
  if (frontmatter !== null) {
    if (typeof frontmatter.description === "string") {
      fm.description = frontmatter.description;
    }
    if (typeof frontmatter["argument-hint"] === "string") {
      fm["argument-hint"] = frontmatter["argument-hint"];
    }
  }
  const serialized = Object.keys(fm).length > 0
    ? yamlStringify(fm, { lineWidth: 0 })
    : "";
  return `---\n${serialized}---\n\n${adaptArguments(body).trim()}\n`;
}

/** Fallback for local skills with no portable command source (design:
 * prefer commands/ sources; shim from the skill otherwise). */
function shimFromSkill(skill: IrSkill): string {
  const description =
    typeof skill.frontmatter?.description === "string"
      ? skill.frontmatter.description.split(/\r?\n/)[0]?.trim() ?? ""
      : `Invoke the ${skill.name} skill`;
  const fm = yamlStringify(
    { description },
    { lineWidth: 0 },
  );
  return `---\n${fm}---\n\nFollow the '${skill.name}' skill (read it via skill://${skill.name} if it is not loaded) and complete the user's request: $ARGUMENTS\n`;
}

/** Synthesize the approved mode-switch command (policy ①: `/nihongo
 * lite|full|off`) from IR mode data. No source command exists in this case. */
function synthesizeModeCommand(
  skill: IrSkill,
  modes: IrMode[],
): string {
  if (modes.length === 0) {
    throw new GeneratorError(`skill ${skill.name} has no modes to switch`);
  }
  const labels = modes.map((mode) =>
    mode.isDefault ? `${mode.label} (default)` : mode.label,
  );
  const offValue = modes.map((mode) => mode.offValue).find(Boolean) ?? "off";
  const description = `Switch ${skill.name} mode: ${labels.join(" / ")} / ${offValue}`;
  const rows = modes.map((mode) => {
    const files = mode.files.length > 6
      ? `${mode.files[0]} … (${mode.files.length} files)`
      : mode.files.join(", ");
    const usage = mode.usage.length > 0 ? `${mode.usage} — ` : "";
    const marker = mode.isDefault ? "(default)" : "";
    return `- \`${mode.label}\`${marker}: ${usage}files: ${files}`;
  });
  const body = [
    `Switch the \`${skill.name}\` mode to \`$ARGUMENTS\`.`,
    "",
    ...rows,
    `- \`${offValue}\`: clear the mode and return to the normal response style.`,
    "",
    "With no argument, list the available modes and ask which one to apply.",
    "",
    `Mode files live under \`skill://${skill.name}/\`.`,
    "(Phase 4: state handling connects to the Pi Extension mode runtime.)",
  ].join("\n");
  const fm = yamlStringify(
    {
      description,
      "argument-hint": `[${[...modes.map((m) => m.label.toLowerCase()), offValue].join("|")}]`,
    },
    { lineWidth: 0 },
  );
  return `---\n${fm}---\n\n${body}\n`;
}

interface CommandPlan {
  name: string;
  content: string;
  origin: "convert" | "shim" | "synth";
  sourcePath: string | null;
}

/** Resolve the command set: dedupe by name, prefer portable `commands/`
 * sources, shim local skills, synthesize approved mode switches (design). */
function planCommands(ir: ForgeIr, warnings: string[]): CommandPlan[] {
  const byName = new Map<string, IrCommand[]>();
  for (const command of ir.commands) {
    const list = byName.get(command.name) ?? [];
    list.push(command);
    byName.set(command.name, list);
  }
  const plans: CommandPlan[] = [];
  for (const [name, candidates] of byName) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
      warnings.push(`command name "${name}" is not OMP-safe; skipped`);
      continue;
    }
    const portable = candidates.find((candidate) =>
      candidate.sourcePath?.startsWith("commands/"),
    );
    if (portable) {
      const portables = candidates.filter((candidate) =>
        candidate.sourcePath?.startsWith("commands/"),
      );
      if (portables.length > 1) {
        warnings.push(
          `command ${name}: multiple portable sources (${portables.map((candidate) => candidate.sourcePath).join(", ")}); used ${portable.sourcePath}`,
        );
      }
      const sourcePath = portable.sourcePath ?? "";
      const ext = sourcePath.split(".").pop() ?? "";
      const source =
        ext === "toml"
          ? "toml"
          : ext === "md"
            ? "md"
            : null;
      if (source === null) {
        warnings.push(`unsupported command source ${sourcePath}; skipped`);
        continue;
      }
      plans.push({
        name,
        content: "",
        origin: "convert",
        sourcePath,
      });
      continue;
    }
    const localSkill = candidates.find(
      (candidate) => candidate.sourcePath === null || candidate.sourcePath?.endsWith("/SKILL.md"),
    );
    if (localSkill) {
      plans.push({ name, content: "", origin: "shim", sourcePath: localSkill.sourcePath });
    }
  }
  // Approved mode-switch synthesis: a mode-attached skill with modes but no
  // source command gets `/skill` (policy ①, Decisions phase3-generator-design).
  for (const skill of ir.skills) {
    if (byName.has(skill.name)) continue;
    const modes = ir.modes.filter((mode) => mode.attachSkill === skill.name);
    if (modes.length === 0) continue;
    plans.push({
      name: skill.name,
      content: "",
      origin: "synth",
      sourcePath: null,
    });
  }
  return plans.sort((a, b) => comparePaths(a.name, b.name));
}

async function readCommandPlanSource(
  plan: CommandPlan,
  ir: ForgeIr,
  sourceRoot: string,
): Promise<string> {
  if (plan.origin === "synth") {
    const skill = ir.skills.find((candidate) => candidate.name === plan.name);
    if (!skill) {
      throw new GeneratorError(`synth command ${plan.name}: skill missing in IR`);
    }
    const modes = ir.modes.filter((mode) => mode.attachSkill === skill.name);
    return synthesizeModeCommand(skill, modes);
  }
  if (plan.origin === "shim") {
    const skill =
      ir.skills.find(
        (candidate) =>
          plan.sourcePath !== null &&
          plan.sourcePath === `${candidate.dir === "" ? "" : `${candidate.dir}/`}SKILL.md`,
      ) ?? ir.skills.find((candidate) => candidate.name === plan.name);
    if (!skill) {
      throw new GeneratorError(`shim command ${plan.name}: local skill missing in IR`);
    }
    return shimFromSkill(skill);
  }
  const text = await readSnapshotText(sourceRoot, plan.sourcePath ?? "");
  if (text === null) {
    throw new GeneratorError(
      `command source missing from snapshot: ${plan.sourcePath}`,
    );
  }
  if (plan.sourcePath?.endsWith(".toml")) {
    return tomlToCommandMd(parseCommandToml(text));
  }
  return mdCommandToCommandMd(text);
}

function collectSkillFiles(skill: IrSkill): string[] {
  const paths = new Set<string>();
  for (const entry of skill.entries) paths.add(entry.entryPath);
  for (const fileRef of skill.fileRefs) paths.add(fileRef.path);
  return [...paths].sort();
}

function relativeToSkillDir(skill: IrSkill, path: string): string {
  if (skill.dir === "") return path;
  if (path.startsWith(`${skill.dir}/`)) return path.slice(skill.dir.length + 1);
  throw new GeneratorError(
    `file ${path} is outside the canonical dir ${skill.dir} of skill ${skill.name}`,
  );
}

const toPosix = (base: string, absolute: string): string =>
  relative(base, absolute).split(sep).join("/");

/** Every file under `dir` (absolute paths), depth-first — used to record
 * shipped dependency trees in the generation record so prune keeps them. */
async function* walkTree(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) yield* walkTree(abs);
    else if (entry.isFile()) yield abs;
  }
}

/** Delete files under `outDir/<subtree>` that the new generation no longer
 * writes, then prune directories left empty. The subtree is converter-managed;
 * nothing outside it is touched. Rel paths are posix, relative to outDir. */
async function pruneStaleOutput(
  outDir: string,
  subtree: string,
  kept: Set<string>,
): Promise<string[]> {
  const removed: string[] = [];
  const root = join(outDir, ...subtree.split("/"));
  const dirs: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
    if (entries === null) return;
    dirs.push(dir);
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
      } else if (entry.isFile()) {
        const relPath = toPosix(outDir, absolute);
        if (!kept.has(relPath)) {
          await rm(absolute, { force: true });
          removed.push(relPath);
        }
      }
    }
  }
  await walk(root);
  for (const dir of dirs.reverse()) {
    const rest = await readdir(dir).catch(() => null);
    if (rest !== null && rest.length === 0) {
      // rm() without recursive refuses directories; rmdir() takes empty ones.
      await rmdir(dir).catch(() => undefined);
    }
  }
  return removed.sort(comparePaths);
}

/** Generate the marketplace tree for one ForgeIr. `previous` (the last
 * conversion in this outDir) bumps the distribution version on every update
 * — same-version reinstalls share the OMP cache, so an update must move the
 * version (Decisions phase5-marketplace-design D-4). The caller decides
 * up-to-date skips via `isUpToDate`. */
/** Owner segment of a GitHub origin URL (null for non-GitHub origins —
 * local paths never match). */
function githubOwnerFromOrigin(origin: string): string | null {
  // Local paths can legitimately contain a `github.com/` directory segment;
  // only a real URL identifies the source author.
  if (!/^https?:\/\//.test(origin)) return null;
  const match = /github\.com\/([^/?#]+)\//.exec(origin);
  return match?.[1] ?? null;
}

/** Author name declared by the source's container manifests (null when the
 * source declares none) — lets the CLI decide whether to prompt. */
export async function sourceAuthorName(
  ir: ForgeIr,
  sourceRoot: string,
): Promise<string | null> {
  return (await readContainer(ir, sourceRoot)).author?.name ?? null;
}

export async function generateMarketplace(
  ir: ForgeIr,
  sourceRoot: string,
  outDir: string,
  previous: PreviousGeneration | null = null,
  ownerOverride: string | null = null,
): Promise<GenerationRecord> {
  const warnings: string[] = [...ir.unhandled.map((item) => `unhandled: ${item}`)];
  const plugin = slugifyName(repoNameFromOrigin(ir.source.origin), ir.source.origin);
  // Marketplace name = plugin name (2026-12-04: the `-converter` suffix was
  // dropped — install IDs and cache dir names read cleaner as
  // `<plugin>@<plugin>` / `<plugin>___<plugin>___<version>`. Adding fails
  // when a marketplace of that name already exists; OMP rejects it.)
  const marketplace = plugin;
  // A renamed plugin (or a different source converted into the same outDir)
  // leaves the old plugins/<name>/ tree behind; the previous record names
  // it, so it is provably converter's own stale output — remove it.
  if (previous !== null && typeof previous.plugin === "string" && previous.plugin !== plugin) {
    await rm(join(outDir, "plugins", previous.plugin), {
      recursive: true,
      force: true,
    });
    warnings.push(
      `previous plugin tree removed: plugins/${previous.plugin} (this run generates ${plugin})`,
    );
  }
  const container = await readContainer(ir, sourceRoot);
  // Catalog owner = the SOURCE's author, never the converter (user decision
  // 2026-12-04): --owner override > manifest author > GitHub owner segment >
  // "unknown" (the CLI prompts interactively for local sources).
  const ownerName =
    ownerOverride ??
    container.author?.name ??
    githubOwnerFromOrigin(ir.source.origin) ??
    "unknown";
  const version =
    previous !== null
      ? {
          value: bumpVersion(previous.version),
          source: `version bump (source updated: ${ir.source.commit?.slice(0, 7) ?? "unknown"} ≠ previous ${previous.commit?.slice(0, 7) ?? "unknown"})`,
        }
      : deriveVersion(ir, container);
  const update: GenerationRecord["update"] =
    previous !== null ? "regenerated" : "first";
  const description =
    container.description ??
    (typeof ir.skills[0]?.frontmatter?.description === "string"
      ? (ir.skills[0]?.frontmatter?.description as string)
      : null);

  const outPluginDir = join(outDir, "plugins", plugin);
  const files: GeneratedFile[] = [];
  const excluded: string[] = [];
  const bundledSpecifiers = new Set<string>();
  const sourceDependencies = await readSourceDependencies(ir, sourceRoot);

  const writeOutput = async (
    outputRel: string,
    data: string | Uint8Array,
    origin: GeneratedFile["origin"],
  ): Promise<void> => {
    const target = join(outDir, ...outputRel.split("/"));
    await mkdir(dirname(target), { recursive: true });
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    await writeFile(target, bytes);
    files.push({ path: outputRel, bytes: bytes.length, origin });
  };

  // skills/<name>/… — verbatim copies (bundle policy: all skill-dir files).
  const usedSkillDirs = new Map<string, string>();
  const skillToOutName = new Map<string, string>();
  for (const skill of ir.skills) {
    if (!/^[^/\\]+$/.test(skill.name)) {
      warnings.push(
        `skill name "${skill.name}" is not OMP-safe; renamed via slug`,
      );
    }
    let outName = slugifyName(
      /^[^/\\]+$/.test(skill.name) ? skill.name : skill.name.split("/").pop() ?? skill.name,
      `skill ${skill.name}`,
    );
    while (usedSkillDirs.has(outName)) {
      const namespaced = slugifyName(`${plugin}-${outName}`, `namespace ${outName}`);
      // Truncation to the 64-char limit can stop changing the name — fail
      // loudly instead of silently merging two skills into one directory.
      if (namespaced === outName) {
        throw new GeneratorError(
          `cannot derive a unique skill directory name for ${skill.name} (plugin ${plugin})`,
        );
      }
      outName = namespaced;
      warnings.push(
        `skill name collision: ${skill.name} → namespaced to ${outName}`,
      );
    }
    usedSkillDirs.set(outName, skill.name);
    skillToOutName.set(skill.name, outName);
    // Precheck: a skill whose SKILL.md cannot comply (no description in the
    // source) is skipped whole — the generator never synthesizes content.
    let rebuiltSkillMd: string | null = null;
    const skillFiles = collectSkillFiles(skill);
    const skillMdSource = skillFiles.find(
      (sourcePath) => relativeToSkillDir(skill, sourcePath) === "SKILL.md",
    );
    if (skillMdSource !== undefined) {
      const text = await readSnapshotText(sourceRoot, skillMdSource);
      if (text !== null) {
        const parts = splitFrontmatter(text);
        if (!frontmatterIsCompliant(parts.frontmatter)) {
          const rebuilt = rebuildSkillMd(skill, parts);
          if (rebuilt === null) {
            warnings.push(
              `skill ${skill.name}: SKILL.md lacks name/description; skipped (generator does not synthesize)`,
            );
            excluded.push(
              `skills/${outName}/ (skill skipped: missing description in source)`,
            );
            continue;
          }
          rebuiltSkillMd = rebuilt;
        }
      }
    }
    for (const sourcePath of skillFiles) {
      const rel = relativeToSkillDir(skill, sourcePath);
      const outputPath = relPath(
        "plugins",
        plugin,
        "skills",
        outName,
        ...rel.split("/"),
      );
      const bytes = await readFile(
        join(sourceRoot, ...sourcePath.split("/")),
      ).catch(() => {
        throw new GeneratorError(`source file missing: ${sourcePath}`);
      });
      if (/\.[cm]?[jt]s$/.test(rel)) {
        for (const spec of bareSpecifiers(Buffer.from(bytes).toString("utf8"))) {
          bundledSpecifiers.add(spec);
        }
      }
      let origin: GeneratedFile["origin"] = "copy";
      let data: string | Uint8Array = bytes;
      if (rel === "SKILL.md" && rebuiltSkillMd !== null) {
        data = rebuiltSkillMd;
        origin = "generate";
        warnings.push(
          `skill ${skill.name}: SKILL.md frontmatter rebuilt (name/description missing in source)`,
        );
      }
      await writeOutput(outputPath, data, origin);
    }
    for (const duplicate of skill.duplicateDirs) {
      excluded.push(`${duplicate}/ (duplicate distribution copy of ${skill.name})`);
    }
  }

  // pi-extension/modes.json — declarative mode definitions (TASKS 4-1); the
  // Pi Extension runtime (4-2) consumes this file.
  const modesDefinition = await buildModesDefinition(ir, plugin, async (rel) => {
    const info = await stat(join(sourceRoot, ...rel.split("/"))).catch(
      () => null,
    );
    return info?.size ?? null;
  });
  warnings.push(...modesDefinition.warnings);
  if (modesDefinition.definition !== null) {
    for (const modeSwitch of modesDefinition.definition.switches) {
      modeSwitch.skillDir = skillToOutName.get(modeSwitch.skill) ?? modeSwitch.skill;
    }
    await writeOutput(
      relPath("plugins", plugin, "pi-extension", "modes.json"),
      `${JSON.stringify(modesDefinition.definition, null, 2)}\n`,
      "generate",
    );
  }

  // pi-extension runtime (TASKS 4-2). Policy D-2 (2026-12-03): reuse the
  // source extension when the repo ships one (byte copy + hooks closure);
  // otherwise emit the data-driven template that reads modes.json.
  const extensionRuntime: ExtensionRuntimeInfo = {
    mode: "none",
    entry: null,
    files: [],
  };
  const sourceExtension = ir.extensions.find(
    (ext) => ext.kind === "pi-extension",
  );
  if (sourceExtension !== undefined) {
    extensionRuntime.mode = "reuse";
    const runtimeFiles = sourceExtension.files.filter(
      (file) => !/(?:^|\/)test(?:\/|$)/.test(file),
    );
    for (const file of runtimeFiles) {
      const bytes = await readFile(
        join(sourceRoot, ...file.split("/")),
      ).catch(() => null);
      if (bytes === null) {
        warnings.push(`extension runtime file ${file} missing from snapshot; skipped`);
        continue;
      }
      if (/\.[cm]?[jt]s$/.test(file)) {
        for (const spec of bareSpecifiers(Buffer.from(bytes).toString("utf8"))) {
          bundledSpecifiers.add(spec);
        }
      }
      await writeOutput(relPath("plugins", plugin, ...file.split("/")), bytes, "copy");
      extensionRuntime.files.push(file);
    }
    // Closure: modules required/imported by the copied runtime files from
    // outside the already-copied set (hooks/, lib/, siblings in pi-extension/,
    // …) — fixpoint scan. A relative spec may name a file (`.js`/`.json`) or a
    // directory (`./lib` → `lib.js` or `lib/index.js`); the first snapshot
    // path that exists wins. Unresolvable specs warn; distribution code never
    // leaves the snapshot's own files.
    const scanned = new Set<string>(extensionRuntime.files);
    const queue = [...extensionRuntime.files];
    const closureTexts = new Map<string, string>();
    while (queue.length > 0) {
      const file = queue.shift() ?? "";
      const text = await readSnapshotText(sourceRoot, file);
      if (text === null) continue;
      const specs = [
        ...text.matchAll(/require\(\s*["']([^"']+)["']\s*\)|from\s+["']([^"']+)["']/g),
      ].map((match) => match[1] ?? match[2]);
      const dir = file.split("/").slice(0, -1).join("/");
      for (const spec of specs) {
        if (spec === undefined || !spec.startsWith(".")) continue;
        let resolvedAny = false;
        for (const candidate of resolveImportCandidates(dir, spec)) {
          if (/(?:^|\/)tests?(?:\/|$)/.test(candidate)) continue;
          if (!/\.(?:[cm]?[jt]s|json)$/.test(candidate)) continue;
          if (scanned.has(candidate)) {
            resolvedAny = true;
            break;
          }
          const target = await readSnapshotText(sourceRoot, candidate);
          if (target === null) continue;
          closureTexts.set(candidate, target);
          scanned.add(candidate);
          queue.push(candidate);
          resolvedAny = true;
          break;
        }
        if (!resolvedAny) {
          warnings.push(`extension closure ${spec} (from ${file}) has no matching snapshot file; skipped`);
        }
      }
    }
    for (const [file, text] of closureTexts) {
      await writeOutput(
        relPath("plugins", plugin, ...file.split("/")),
        Buffer.from(text, "utf8"),
        "copy",
      );
      extensionRuntime.files.push(file);
    }
    if (extensionRuntime.files.length === 0) {
      warnings.push(
        modesDefinition.definition !== null
          ? "extension runtime missing from snapshot; generated template emitted instead"
          : "extension runtime missing from snapshot; no runtime declared",
      );
      extensionRuntime.mode = "none";
      extensionRuntime.entry = null;
    } else {
      const entryCandidate =
        sourceExtension.entry ?? `${sourceExtension.path}/index.js`;
      extensionRuntime.entry = extensionRuntime.files.includes(entryCandidate)
        ? entryCandidate
        : null;
      if (extensionRuntime.entry === null) {
        warnings.push(`source extension ${sourceExtension.path} has no entry file; generated template emitted instead`);
        extensionRuntime.mode = "none";
      }
    }
  }
  if (extensionRuntime.mode === "reuse") {
    // The copied code runs on the user's machine after install — say so at
    // the point the user sees the conversion result.
    warnings.push(
      `extension runtime reused from source (${extensionRuntime.files.length} files): review the copied code before installing`,
    );
  }
  if (extensionRuntime.mode === "none" && modesDefinition.definition !== null) {
    extensionRuntime.mode = "generated";
    extensionRuntime.entry = "pi-extension/index.js";
    await writeOutput(
      relPath("plugins", plugin, "pi-extension", "index.js"),
      runtimeEntrySource(plugin),
      "generate",
    );
    await writeOutput(
      relPath("plugins", plugin, "pi-extension", "package.json"),
      `${JSON.stringify(
        { name: `${plugin}-runtime`, private: true, type: "module" },
        null,
        2,
      )}\n`,
      "generate",
    );
    // Keep any source-runtime files copied during a failed reuse attempt.
    extensionRuntime.files = [...new Set([
      ...extensionRuntime.files,
      "pi-extension/index.js",
      "pi-extension/package.json",
    ])].sort(comparePaths);
  }

  // commands/<name>.md — plan → source → OMP markdown. Static twins of
  // runtime-registered commands are skipped; see the runtimeOwnedCommands
  // note below (extension DESIGN open item 1, generalized 2026-12-04).
  // Commands the plugin runtime registers programmatically. omp reads static
  // commands/<name>.md in installed marketplace plugins as `<plugin>:<name>`
  // (claude-plugins provider), so a static twin of a runtime-registered
  // command shows up twice in the composer (e.g. /plugin-convert and
  // /omp-plugin-converter:converter). Generated runtimes own their mode switches; a
  // reused source runtime owns every command it registers via a literal
  // registerCommand("name") call — scan the copied runtime files. Dynamic
  // names cannot be seen here and keep the static file.
  const runtimeOwnedCommands = new Set<string>();
  if (extensionRuntime.mode === "generated") {
    for (const record of modesDefinition.switches) {
      runtimeOwnedCommands.add(record.command);
    }
  } else {
    for (const file of extensionRuntime.files) {
      if (!/\.[cm]?js$/.test(file)) continue;
      const text = await readSnapshotText(sourceRoot, file);
      if (text === null) continue;
      for (const match of text.matchAll(/registerCommand\(\s*["']([^"']+)["']/g)) {
        const name = match[1];
        if (name !== undefined && name !== "") runtimeOwnedCommands.add(name);
      }
    }
  }
  const commandPlans = planCommands(ir, warnings);
  for (const plan of commandPlans) {
    if (runtimeOwnedCommands.has(plan.name)) {
      warnings.push(
        `command ${plan.name}: static file skipped, the plugin runtime registers /${plan.name}`,
      );
      excluded.push(
        `commands/${plan.name}.md (command /${plan.name} is registered by the plugin runtime)`,
      );
      continue;
    }
    const content = await readCommandPlanSource(plan, ir, sourceRoot);
    await writeOutput(
      relPath("plugins", plugin, "commands", `${plan.name}.md`),
      content,
      plan.origin === "convert" ? "copy" : "generate",
    );
  }

  // agents/<name> — direct copies when the IR carries any.
  const usedAgentNames = new Set<string>();
  for (const agent of ir.agents) {
    const name = basename(agent.path);
    if (usedAgentNames.has(name)) {
      warnings.push(
        `agent name collision: ${name} (first occurrence wins); skipped ${agent.path}`,
      );
      continue;
    }
    usedAgentNames.add(name);
    const bytes = await readFile(join(sourceRoot, ...agent.path.split("/"))).catch(
      () => {
        throw new GeneratorError(`agent file missing: ${agent.path}`);
      },
    );
    await writeOutput(
      relPath("plugins", plugin, "agents", name),
      bytes,
      "copy",
    );
  }

  // AGENTS.md (approved conversion scope, policy ④) → plugin root.
  if (ir.agentsMd !== null) {
    const bytes = await readFile(
      join(sourceRoot, ...ir.agentsMd.split("/")),
    ).catch(() => {
      throw new GeneratorError(`AGENTS.md missing from snapshot: ${ir.agentsMd}`);
    });
    await writeOutput(relPath("plugins", plugin, "AGENTS.md"), bytes, "copy");
  }

  // Phase 4 deferrals + adapter dirs are recorded, never generated.
  for (const extension of ir.extensions) {
    if (extension.kind === "pi-extension") {
      if (extensionRuntime.mode !== "none") continue; // runtime copied/generated
      excluded.push(`${extension.path}/ (pi-extension; runtime copy failed, not generated)`);
      continue;
    }
    const note =
      extension.kind === "hooks"
        ? "hooks; Claude/Codex form excluded per D-3 (closure modules are copied separately)"
        : `${extension.kind}; Phase 4`;
    excluded.push(`${extension.path}/ (${note})`);
  }
  for (const marker of [
    ir.container.pluginJson,
    ir.container.claudePluginJson,
    ir.container.claudeMarketplaceJson,
    ir.container.marketplaceJson,
  ]) {
    if (marker !== null) excluded.push(`${marker} (reference only, not generated)`);
  }

  // package.json (plugin manifest; omp.extensions joins in Phase 4).
  // Dependencies: what the bundled JS/TS actually imports, intersected with
  // the source package.json ranges — OMP installs these into the shared
  // plugin node_modules so a bundled CLI resolves them (audit follow-up 1).
  const bundledDependencies: Record<string, string> = {};
  for (const spec of bundledSpecifiers) {
    const name = depName(spec);
    const range = sourceDependencies[name];
    if (range !== undefined) bundledDependencies[name] = range;
  }
  const sortedDependencies = Object.fromEntries(
    Object.entries(bundledDependencies).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    ),
  );
  const packageJson: Record<string, unknown> = {
    name: plugin,
    version: version.value,
    ...(description !== null ? { description } : {}),
    ...(container.author !== null ? { author: container.author } : {}),
    ...(ir.skills.some((skill) => typeof skill.frontmatter?.license === "string")
      ? {
          license: ir.skills.find((skill) =>
            typeof skill.frontmatter?.license === "string",
          )?.frontmatter?.license,
        }
      : {}),
    ...(Object.keys(sortedDependencies).length > 0
      ? { dependencies: sortedDependencies }
      : {}),
  };
  if (extensionRuntime.mode !== "none" && extensionRuntime.entry !== null) {
    packageJson.omp = { extensions: [`./${extensionRuntime.entry}`] };
  }

  // node_modules — ship the runtime dependencies the bundled JS/TS imports
  // (audit follow-up 1). OMP installs only the plugin package itself into
  // the shared plugin node_modules, so a bundled CLI resolves deps from the
  // plugin root's own node_modules. Copied from the source repo's
  // node_modules; when absent (GitHub zipball), warn — resolution fails.
  for (const [name, range] of Object.entries(sortedDependencies)) {
    // The snapshot root excludes gitignored node_modules; a local git source
    // can still ship its real node_modules read from the origin path.
    const depRoots = [sourceRoot];
    if (ir.source.transport === "local") {
      depRoots.push(resolve(expandHomePath(ir.source.origin)));
    }
    let sourceDir: string | null = null;
    for (const root of depRoots) {
      const candidate = join(root, "node_modules", ...name.split("/"));
      const info = await stat(candidate).catch(() => null);
      if (info?.isDirectory()) {
        sourceDir = candidate;
        break;
      }
    }
    if (sourceDir === null) {
      warnings.push(
        `dependency ${name}@${range} not found in source node_modules; not shipped — the bundled CLI will fail to resolve it (install it in the source repo first)`,
      );
      continue;
    }
    const target = join(outPluginDir, "node_modules", ...name.split("/"));
    await rm(target, { recursive: true, force: true });
    await cp(sourceDir, target, { recursive: true });
    for await (const abs of walkTree(target)) {
      const rel = relative(target, abs).split(sep).join("/");
      files.push({
        path: relPath(
          "plugins",
          plugin,
          "node_modules",
          ...name.split("/"),
          ...rel.split("/"),
        ),
        bytes: (await stat(abs)).size,
        origin: "copy",
      });
    }
  }
  await writeOutput(
    relPath("plugins", plugin, "package.json"),
    `${JSON.stringify(packageJson, null, 2)}\n`,
    "generate",
  );

  // .omp-plugin/marketplace.json catalog (OMP-priority form).
  const catalog: Record<string, unknown> = {
    name: marketplace,
    owner: { name: ownerName },
    plugins: [
      {
        name: plugin,
        source: `./plugins/${plugin}`,
        ...(description !== null ? { description } : {}),
        version: version.value,
        ...(container.author !== null ? { author: container.author } : {}),
        ...(packageJson.license !== undefined ? { license: packageJson.license } : {}),
      },
    ],
  };
  await writeOutput(
    relPath(".omp-plugin", "marketplace.json"),
    `${JSON.stringify(catalog, null, 2)}\n`,
    "generate",
  );

  files.sort((a, b) => comparePaths(a.path, b.path));
  // The record is the source of truth: the tree must match it, so files an
  // earlier run wrote that this run no longer produces are removed.
  const removed = await pruneStaleOutput(
    outDir,
    relPath("plugins", plugin),
    new Set(files.map((file) => file.path)),
  );
  return {
    plugin,
    marketplace,
    version,
    update,
    source: {
      origin: ir.source.origin,
      transport: ir.source.transport,
      commit: ir.source.commit,
      contentHash: ir.source.contentHash,
    },
    description,
    files,
    removed,
    modeSwitches: modesDefinition.switches,
    extensionRuntime,
    bundlePolicy: "all-skill-dir-files",
    excluded,
    warnings,
  };
}
