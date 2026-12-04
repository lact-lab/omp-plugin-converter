import { dirContains, type DiscoveryResult, type SkillLayout } from "../discover/discover.ts";
import type { ModeEstimation } from "../analyze/modes.ts";
import type { ReadmeUsage } from "../analyze/readme.ts";
import type { ParsedSkillEntry } from "../analyze/skillmd.ts";
import type { SkillResources } from "../analyze/resources.ts";

/**
 * Normalized Intermediate Representation (TASKS 2-8).
 *
 * Decouples Source Analyzer (2-2〜2-7) from Plugin Generator (Phase 3).
 * Every piece of information carries provenance: `source-derived` facts are
 * read from the original repository; `converter-inferred` values are produced by
 * Converter's fusion/estimation. The generator must be able to tell them apart.
 *
 * Element kinds: Skill / Agent / Command / Extension / Mode / Dependencies /
 * FileReferences (MODES and FILE REFERENCES are first-class, not stringly
 * attached to skills).
 */

export type IrOrigin = "source-derived" | "converter-inferred";

export interface IrProvenance {
  origin: IrOrigin;
  /** Where it came from: "frontmatter", "readme-table:<heading>",
   * "resource-inventory", "level-fusion", ... */
  source: string;
  detail: string;
}

export type IrFileRefKind = "reference" | "script" | "agent" | "other";

export interface IrFileRef {
  /** Posix path relative to the source repo root. */
  path: string;
  kind: IrFileRefKind;
  referencedBy: string[];
  provenance: IrProvenance;
}

export interface IrSkillEntry {
  entryPath: string;
  entryKind: "skill" | "always";
  hasFrontmatter: boolean;
}

export interface IrSkill {
  name: string;
  /** Canonical directory (duplicated distribution copies are noted). */
  dir: string;
  layout: SkillLayout;
  entries: IrSkillEntry[];
  frontmatter: Record<string, unknown> | null;
  /** Keys outside the strict Agent Skills 6-key set (normalization candidates). */
  extraFrontmatterKeys: string[];
  frontmatterWarnings: string[];
  triggers: string[];
  fileRefs: IrFileRef[];
  /** Distribution copies of the same skill under other directories. */
  duplicateDirs: string[];
  provenance: IrProvenance[];
}

export interface IrMode {
  label: string;
  /** Skill the mode attaches to (常用スキル). */
  attachSkill: string;
  files: string[];
  usage: string;
  isDefault: boolean;
  off: boolean;
  switchCommand: string | null;
  /** Off word of the switch command (e.g. "off"); identical for every mode of
   * the attached skill. Null when the source exposes no switch command. */
  offValue: string | null;
  evidence: IrProvenance[];
}

export interface IrCommand {
  name: string;
  /** local = 局所Skill/Command, mode-switch = mode切替コマンド. */
  nature: "local" | "mode-switch";
  sourcePath: string | null;
  usageExamples: string[];
  provenance: IrProvenance;
}

export interface IrAgent {
  name: string;
  path: string;
  provenance: IrProvenance;
}

export interface IrExtension {
  name: string;
  path: string;
  kind: "pi-extension" | "opencode-plugin" | "hooks" | "unknown";
  entry: string | null;
  /** All snapshot paths under the extension root (posix, sorted). */
  files: string[];
  provenance: IrProvenance;
}

export interface IrDependencies {
  edges: {
    from: string;
    to: string;
    kind: "references" | "entry-link" | "mode-file";
  }[];
}

export interface IrSourceRepo {
  origin: string;
  transport: "github" | "local";
  ref: string | null;
  commit: string | null;
  contentHash: string;
}

export interface ForgeIr {
  source: IrSourceRepo;
  /** Plugin container markers (plugin boundary detection is a Phase 3 task). */
  container: DiscoveryResult["markers"];
  /** Root AGENTS.md (approved conversion scope, policy ④); null when absent. */
  agentsMd: string | null;
  skills: IrSkill[];
  modes: IrMode[];
  commands: IrCommand[];
  agents: IrAgent[];
  extensions: IrExtension[];
  dependencies: IrDependencies;
  /** Items the analyzer could not handle (e.g. oversized archives). */
  unhandled: string[];
  /** Items needing user confirmation (A方式: 達成報告で依頼). */
  ambiguities: string[];
}

export interface ForgeAnalysis {
  source: IrSourceRepo;
  discovery: DiscoveryResult;
  readme: ReadmeUsage | null;
  entries: ParsedSkillEntry[];
  resources: SkillResources[];
  modes: ModeEstimation;
  /** Snapshot file paths (posix, relative to root). */
  paths: string[];
  /** Subpath prefix the analysis was scoped to (undefined = repo root). */
  subpath?: string;
  unhandled?: string[];
}

/** Derive the plugin/repo slug base from a source origin (GitHub URL or
 * local path). The naming anchor for repo-root skills (a root SKILL.md has
 * no directory name — the repo name is the skill name). */
export function repoNameFromOrigin(origin: string): string {
  const trimmed = origin.replace(/\/+$/, "").replace(/\.git$/, "");
  const candidate = trimmed.split(/[\\/]/).filter(Boolean).pop() ?? "";
  return candidate;
}

export function buildForgeIr(analysis: ForgeAnalysis): ForgeIr {
  const { modes, discovery, entries, resources } = analysis;
  // Repo-root skills (dir "") have no directory name; the repo name anchors
  // their identity so modes/commands/skills stay consistent (1 source =
  // 1 skill/plugin for that layout).
  const repoName = repoNameFromOrigin(analysis.source.origin);
  const estimates = modes.skills.map((estimate) =>
    estimate.skillName === "" ? { ...estimate, skillName: repoName } : estimate,
  );

  const canonicalByName = new Map(
    estimates.map((estimate) => [estimate.skillName, estimate.canonicalDir]),
  );

  // Non-distribution content: skills under tests/ are repo fixtures, not
  // conversion targets (policy ④ scope). Recorded in `unhandled` so the
  // generation record surfaces the exclusion.
  const fixtureSkills: string[] = [];
  for (const [name, dir] of [...canonicalByName]) {
    if (dir.startsWith("tests/")) {
      canonicalByName.delete(name);
      fixtureSkills.push(`${name} (${dir})`);
    }
  }
  const duplicateDirsByName = new Map<string, string[]>();
  for (const candidate of discovery.candidates) {
    const canonical = canonicalByName.get(candidate.dirName);
    if (canonical === undefined || candidate.dir === canonical) continue;
    const list = duplicateDirsByName.get(candidate.dirName) ?? [];
    if (!list.includes(candidate.dir)) list.push(candidate.dir);
    duplicateDirsByName.set(candidate.dirName, list);
  }

  const skills: IrSkill[] = [];
  for (const [name, canonicalDir] of canonicalByName) {
    const dirEntries = entries.filter((entry) =>
      dirContains(canonicalDir, entry.entryPath),
    );
    const skillResources = resources.find((r) => r.skillDir === canonicalDir);
    const fileRefs: IrFileRef[] = (skillResources?.entries ?? []).map((resource) => ({
      path: canonicalDir === "" ? resource.relPath : `${canonicalDir}/${resource.relPath}`,
      kind:
        resource.kind === "references"
          ? "reference"
          : resource.kind === "scripts"
            ? "script"
            : resource.kind === "agents"
              ? "agent"
              : "other",
      referencedBy: resource.referencedBy,
      provenance: {
        origin: "source-derived",
        source: "resource-inventory",
        detail: `${resource.relPath} (${resource.kind})`,
      },
    }));
    skills.push({
      name,
      dir: canonicalDir,
      layout: discovery.candidates.find(
        (candidate) => candidate.dir === canonicalDir,
      )?.layout ?? "skills-dir",
      entries: dirEntries.map((entry) => ({
        entryPath: entry.entryPath,
        entryKind: entry.kind,
        hasFrontmatter: entry.hasFrontmatter,
      })),
      frontmatter:
        dirEntries.find((entry) => entry.kind === "skill")?.frontmatter ?? null,
      extraFrontmatterKeys: [
        ...new Set(dirEntries.flatMap((entry) => entry.extraKeys)),
      ],
      frontmatterWarnings: [
        ...new Set(dirEntries.flatMap((entry) => entry.warnings)),
      ],
      triggers: [
        ...new Set(dirEntries.flatMap((entry) => entry.triggerHints)),
      ],
      fileRefs,
      duplicateDirs: duplicateDirsByName.get(name) ?? [],
      provenance: [
        {
          origin: "source-derived",
          source: "discovery",
          detail: `canonical dir ${canonicalDir} (layout ${
            discovery.candidates.find((candidate) => candidate.dir === canonicalDir)?.layout
          })`,
        },
      ],
    });
  }

  const modesIr: IrMode[] = estimates.flatMap((estimate) =>
    estimate.modes.map((mode) => ({
      label: mode.label,
      attachSkill: estimate.skillName,
      files: mode.files,
      usage: mode.usage,
      isDefault:
        estimate.defaultMode !== null &&
        estimate.defaultMode.toLowerCase() === mode.label.toLowerCase(),
      off: false,
      switchCommand:
        estimate.switchCommand !== null && estimate.switchCommand.values.length > 0
          ? `/${estimate.switchCommand.command}`
          : null,
      offValue: estimate.offValue,
      evidence: mode.evidence,
    })),
  );

  const commands: IrCommand[] = [];
  for (const estimate of estimates) {
    if (estimate.kind !== "local") continue;
    commands.push({
      name: estimate.skillName,
      nature: "local",
      sourcePath: estimate.canonicalDir === "" ? null : `${estimate.canonicalDir}/SKILL.md`,
      usageExamples: estimate.localCommandHints.map(
        (hint) => `/${hint.command}${hint.arg ? ` ${hint.arg}` : ""}`,
      ),
      provenance: {
        origin: "converter-inferred",
        source: "local-skill-discrimination",
        detail: estimate.confidence,
      },
    });
  }
  for (const path of analysis.paths) {
    // Policy ④ (2026-12-03 approved): non-OMP adapter command sources
    // (.opencode/command/, .claude/commands/, ...) never enter the IR.
    // `commands/` is the portable distribution form and is converted to
    // OMP `commands/<name>.md` by the generator.
    const commandMatch = /^commands\/([^/]+)\.(?:md|toml)$/.exec(path);
    if (commandMatch === null) continue;
    commands.push({
      name: commandMatch[1] ?? path,
      nature: "local",
      sourcePath: path,
      usageExamples: [],
      provenance: {
        origin: "source-derived",
        source: "command-file",
        detail: path,
      },
    });
  }

  // Agents: tests/ fixtures are non-distribution; agents under a skill dir
  // are skill resources (already bundled via the skill's fileRefs) and must
  // not be duplicated as top-level `agents/` copies.
  const agentCandidates = analysis.paths.filter((path) =>
    /(^|\/)agents\/[^/]+\.(?:md|json)$/.test(path),
  );
  const fixtureAgents = agentCandidates.filter((path) => path.startsWith("tests/"));
  const bundledAgents = agentCandidates.filter(
    (path) =>
      !path.startsWith("tests/") &&
      skills.some((skill) => skill.dir !== "" && path.startsWith(`${skill.dir}/`)),
  );
  const agents: IrAgent[] = agentCandidates
    .filter((path) => !fixtureAgents.includes(path) && !bundledAgents.includes(path))
    .map((path) => ({
      name: path.split("/").pop() ?? path,
      path,
      provenance: { origin: "source-derived", source: "agents-dir", detail: path },
    }));

  const extensions: IrExtension[] = [];
  const extensionRoots = new Map<string, IrExtension["kind"]>();
  for (const path of analysis.paths) {
    const kind = path.startsWith("pi-extension/")
      ? "pi-extension"
      : path.startsWith(".opencode/plugins/")
        ? "opencode-plugin"
        : path.startsWith("hooks/")
          ? "hooks"
          : null;
    if (kind === null) continue;
    const root = path.split("/")[0] ?? path;
    if (!extensionRoots.has(root)) extensionRoots.set(root, kind);
  }
  for (const [root, kind] of extensionRoots) {
    const entry =
      analysis.paths.find(
        (candidate) =>
          candidate.startsWith(`${root}/`) &&
          /(?:^|\/)(?:index|main)\.[cm]?[jt]s$/.test(candidate),
      ) ?? null;
    extensions.push({
      name: root,
      path: root,
      kind,
      entry,
      files: analysis.paths.filter((path) => path.startsWith(`${root}/`)).sort(),
      provenance: {
        origin: "source-derived",
        source: "extension-dir",
        detail: `${root}/ (${kind})`,
      },
    });
  }

  const dependencies: IrDependencies = { edges: [] };
  for (const skill of skills) {
    for (const fileRef of skill.fileRefs) {
      for (const from of fileRef.referencedBy) {
        dependencies.edges.push({
          from,
          to: fileRef.path,
          kind: "references",
        });
      }
    }
  }
  for (const resource of resources) {
    for (const link of resource.entryLinks) {
      dependencies.edges.push({ from: link.from, to: link.to, kind: "entry-link" });
    }
  }
  for (const mode of modesIr) {
    for (const file of mode.files) {
      dependencies.edges.push({
        from: `mode:${mode.attachSkill}/${mode.label}`,
        to: file,
        kind: "mode-file",
      });
    }
  }

  const unhandled = [
    ...(analysis.unhandled ?? []),
    ...discovery.nonstandardSkillPaths.map(
      (path) => `nonstandard SKILL.md layout: ${path}`,
    ),
    ...fixtureSkills.map(
      (item) => `tests/ fixture skill excluded (non-distribution): ${item}`,
    ),
    ...fixtureAgents.map(
      (path) => `tests/ fixture agent excluded (non-distribution): ${path}`,
    ),
    ...discovery.orphanAlwaysPaths.map(
      (path) => `orphan ALWAYS.md excluded (no SKILL.md in its dir): ${path}`,
    ),
    ...(bundledAgents.length > 0
      ? [
          `agents under skill dirs bundled as skill resources (not top-level agents): ${bundledAgents.length} paths`,
        ]
      : []),
  ];

  const agentsMdPath = analysis.subpath ? `${analysis.subpath}/AGENTS.md` : "AGENTS.md";
  return {
    source: analysis.source,
    container: discovery.markers,
    agentsMd: analysis.paths.includes(agentsMdPath) ? agentsMdPath : null,
    skills,
    modes: modesIr,
    commands,
    agents,
    extensions,
    dependencies,
    unhandled,
    ambiguities: modes.userConfirmationList,
  };
}
