import { comparePaths } from "../types.ts";

/**
 * Layouts a SKILL.md can legitimately appear in.
 * - skills-dir: `skills/<name>/SKILL.md` (one level under a skills/ dir)
 * - claude-skills: `.claude/skills/<name>/SKILL.md`
 * - claude-plugin: `.claude-plugin/skills/<name>/SKILL.md`
 * - agents-skills: `.agents/skills/<name>/SKILL.md`
 * - root: SKILL.md at the repository root (single-skill repo)
 */
export type SkillLayout =
  | "skills-dir"
  | "claude-skills"
  | "claude-plugin"
  | "agents-skills"
  | "single-dir"
  | "root";

/**
 * kind "skill" = SKILL.md (explicit invocation / full behavior).
 * kind "always" = ALWAYS.md (passive always-on variant, e.g. nihongo Lite).
 */
export type CandidateKind = "skill" | "always";

export interface SkillCandidate {
  kind: CandidateKind;
  /** Skill directory path (posix, relative to the snapshot root). */
  dir: string;
  /** Skill directory name; may be corrected against frontmatter later. */
  dirName: string;
  /** Entry file path within the snapshot (SKILL.md or ALWAYS.md). */
  entryPath: string;
  layout: SkillLayout;
}

export interface ContainerMarkers {
  /** `plugin.json` at the repository root. */
  pluginJson: string | null;
  /** `.claude-plugin/plugin.json`. */
  claudePluginJson: string | null;
  /** `.claude-plugin/marketplace.json`. */
  claudeMarketplaceJson: string | null;
  /** `marketplace.json` at the repository root (OMP style). */
  marketplaceJson: string | null;
}

export interface DiscoveryResult {
  candidates: SkillCandidate[];
  /** Skill dir names appearing in more than one location (e.g. the same
   * skill distributed under several platform dirs). */
  duplicateDirNames: string[];
  /** ALWAYS.md files with no SKILL.md in their dir — not skill candidates. */
  orphanAlwaysPaths: string[];
  /** SKILL.md files that do not follow any supported layout. */
  nonstandardSkillPaths: string[];
  markers: ContainerMarkers;
}

/**
 * Discover skill candidates from a snapshot's file paths (pure path scan,
 * no fs access, no recursion beyond one level under the skills dirs).
 */
export function discoverSkills(paths: string[], root = ""): DiscoveryResult {
  const candidates = new Map<string, SkillCandidate>();
  const nonstandard: string[] = [];

  for (const path of paths) {
    const segments = path.split("/");
    const base = segments[segments.length - 1];
    if (base !== "SKILL.md" && base !== "ALWAYS.md") continue;
    const dirSegments = segments.slice(0, -1);
    const layout = classifyLayout(dirSegments);
    if (layout === null) {
      nonstandard.push(path);
      continue;
    }
    const dir = dirSegments.join("/");
    const kind: CandidateKind = base === "ALWAYS.md" ? "always" : "skill";
    const key = `${kind}\0${dir}`;
    if (candidates.has(key)) continue;
    const dirName = dirSegments[dirSegments.length - 1] ?? dir;
    candidates.set(key, {
      kind,
      dir,
      dirName,
      entryPath: path,
      layout,
    });
  }

  // A repo-root ALWAYS.md (no directory) is not a skill: it has no name to
  // derive, and root always-files only matter inside a skill dir. Orphans in
  // a named skills-layout dir keep their name and stay visible to the
  // analyzer (mode evidence), so only the unnamed root case is dropped.
  const orphanAlwaysPaths: string[] = [];
  for (const [key, candidate] of [...candidates]) {
    if (candidate.kind !== "always" || candidate.dir !== "") continue;
    candidates.delete(key);
    orphanAlwaysPaths.push(candidate.entryPath);
  }

  const nameCounts = new Map<string, number>();
  for (const candidate of candidates.values()) {
    nameCounts.set(candidate.dirName, (nameCounts.get(candidate.dirName) ?? 0) + 1);
  }
  const duplicateDirNames = [...nameCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([name]) => name)
    .sort(comparePaths);

  return {
    candidates: [...candidates.values()].sort((a, b) =>
      comparePaths(a.dir, b.dir),
    ),
    duplicateDirNames,
    nonstandardSkillPaths: nonstandard.sort(comparePaths),
    orphanAlwaysPaths: orphanAlwaysPaths.sort(comparePaths),
    markers: findContainerMarkers(paths, root),
  };
}

/**
 * Classify the directory containing SKILL.md. Returns null when the path
 * does not follow a supported layout (skills/ candidates are one level
 * deep only — OMP discovers `skills/<name>/SKILL.md` non-recursively).
 */
function classifyLayout(dirSegments: string[]): SkillLayout | null {
  const depth = dirSegments.length;
  const parent = dirSegments[depth - 2];
  const grandparent = dirSegments[depth - 3];

  if (depth === 0) return "root";
  // Single skill dir at the repository root (anthropic agent-skills style:
  // `<skill-name>/SKILL.md`).
  if (depth === 1) return "single-dir";

  if (parent === "skills") {
    // One level under a skills dir. Accept .claude/.agents/.claude-plugin
    // prefixed forms; a bare `skills/` and `<plugin>/skills/` both count.
    return grandparent === ".claude"
      ? "claude-skills"
      : grandparent === ".claude-plugin"
        ? "claude-plugin"
        : grandparent === ".agents"
          ? "agents-skills"
          : "skills-dir";
  }
  return null;
}

/** Marker paths are full snapshot paths; `root` scopes the search for
 * `/tree/<ref>/<subpath>` sources whose files keep the subpath prefix. */
function findContainerMarkers(paths: string[], root: string): ContainerMarkers {
  const full = (target: string): string => (root ? `${root}/${target}` : target);
  const has = (target: string): boolean => paths.includes(full(target));
  return {
    pluginJson: has("plugin.json") ? full("plugin.json") : null,
    claudePluginJson: has(".claude-plugin/plugin.json")
      ? full(".claude-plugin/plugin.json")
      : null,
    claudeMarketplaceJson: has(".claude-plugin/marketplace.json")
      ? full(".claude-plugin/marketplace.json")
      : null,
    marketplaceJson: has("marketplace.json") ? full("marketplace.json") : null,
  };
}

/** Canonical "dir contains path" rule: the repo root dir is "" and contains
 * every top-level path. One definition — analyzer, IR, resources, and
 * pipeline must not re-derive it. */
export function dirContains(dir: string, path: string): boolean {
  return dir === "" ? !path.includes("/") : path.startsWith(`${dir}/`);
}

/** Collect candidate files belonging to a skill dir (resources, README...). */
export function filesUnder(
  paths: string[],
  dir: string,
): string[] {
  return paths.filter((path) => dirContains(dir, path) && path !== `${dir}/`);
}
