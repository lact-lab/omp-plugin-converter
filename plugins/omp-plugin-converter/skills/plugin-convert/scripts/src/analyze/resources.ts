import { dirContains, filesUnder } from "../discover/discover.ts";
import type { ParsedSkillEntry } from "./skillmd.ts";

/**
 * Skill resource classification (TASKS 2-5).
 * Splits a skill dir's files into references / scripts / agents / other and
 * computes which entries reference each file (pure path analysis).
 * References that match no inventory file are reported as external
 * (referenced-but-missing or runtime-external paths).
 */

export type ResourceKind = "references" | "scripts" | "agents" | "other";

export interface ResourceEntry {
  /** File path relative to the skill dir (posix). */
  relPath: string;
  kind: ResourceKind;
  /** Entry paths (SKILL.md / ALWAYS.md) that reference this file. */
  referencedBy: string[];
}

export interface SkillResources {
  skillDir: string;
  entryPaths: string[];
  entries: ResourceEntry[];
  /** Entry-to-entry references (e.g. ALWAYS.md → SKILL.md). */
  entryLinks: { from: string; to: string }[];
  /** Referenced paths with no matching file in the skill dir. */
  externalRefs: { from: string; path: string; kind: ResourceKind }[];
}

function kindFor(relPath: string): ResourceKind {
  if (relPath.startsWith("references/")) return "references";
  if (relPath.startsWith("scripts/")) return "scripts";
  if (relPath.startsWith("agents/")) return "agents";
  return "other";
}

function refMatchesResource(ref: string, relPath: string): boolean {
  return relPath === ref || relPath.endsWith(`/${ref}`);
}

/** Classify one skill directory's files and resolve its reference graph. */
export function analyzeSkillResources(
  skillDir: string,
  paths: string[],
  parsedEntries: ParsedSkillEntry[],
): SkillResources {
  const entryPaths = parsedEntries.map((entry) => entry.entryPath);
  const entryPathsInDir = new Set(
    entryPaths.filter((path) => dirContains(skillDir, path)),
  );
  const inventory = filesUnder(paths, skillDir).filter(
    (path) => !entryPathsInDir.has(path),
  );

  const entries: ResourceEntry[] = inventory.map((path) => {
    const relPath = skillDir === "" ? path : path.slice(skillDir.length + 1);
    return { relPath, kind: kindFor(relPath), referencedBy: [] };
  });

  const entryLinks: SkillResources["entryLinks"] = [];
  const externalRefs: SkillResources["externalRefs"] = [];
  for (const entry of parsedEntries) {
    for (const ref of entry.references) {
      const resource = entries.find((candidate) =>
        refMatchesResource(ref.path, candidate.relPath),
      );
      if (resource) {
        resource.referencedBy.push(entry.entryPath);
        continue;
      }
      const linkTarget = parsedEntries.find(
        (other) =>
          other !== entry &&
          (other.entryPath === ref.path || other.entryPath.endsWith(`/${ref.path}`)),
      );
      if (linkTarget) {
        entryLinks.push({ from: entry.entryPath, to: linkTarget.entryPath });
        continue;
      }
      externalRefs.push({ from: entry.entryPath, path: ref.path, kind: ref.kind });
    }
  }
  for (const entry of entries) {
    entry.referencedBy = [...new Set(entry.referencedBy)];
  }

  return { skillDir, entryPaths, entries, entryLinks, externalRefs };
}
