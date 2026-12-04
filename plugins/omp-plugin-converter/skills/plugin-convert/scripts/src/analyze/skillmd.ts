import { parse as parseYaml } from "yaml";
import { isRecord } from "../types.ts";
import {
  cleanLabel,
  fileTokens,
  isSeparatorRow,
  splitTableRows,
} from "./tokens.ts";

/**
 * SKILL.md / ALWAYS.md entry analysis (TASKS 2-4).
 * Frontmatter validation against the OMP Agent Skills closed key set,
 * trigger hints, and reference detection for the 2-5 resource pass.
 */

/** Closed frontmatter key set for Agent Plugins packages (Findings:
 * omp-skill-loading-spec). Other keys are tolerated but flagged. */
export const AGENT_SKILLS_KEYS: Record<string, true> = {
  name: true,
  description: true,
  license: true,
  compatibility: true,
  metadata: true,
  "allowed-tools": true,
};

export type ReferenceKind = "references" | "scripts" | "agents" | "other";

export interface SplitFrontmatter {
  /** A `---` fence exists, even when its YAML fails to parse. */
  hasFence: boolean;
  frontmatter: Record<string, unknown> | null;
  /** Body after the fence (BOM stripped), or the whole text. */
  body: string;
}

/** Split SKILL.md/ALWAYS.md-shaped text into frontmatter and body.
 * Shared by the analyzer and the generator (single fence + YAML rule). */
export function splitFrontmatter(text: string): SplitFrontmatter {
  const trimmed = text.replace(/^\uFEFF/, "");
  const fence = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(trimmed);
  if (!fence?.[1]) return { hasFence: false, frontmatter: null, body: trimmed };
  try {
    const parsed: unknown = parseYaml(fence[1]);
    return {
      hasFence: true,
      frontmatter: isRecord(parsed) ? parsed : null,
      body: trimmed.slice(fence[0].length),
    };
  } catch {
    return { hasFence: true, frontmatter: null, body: trimmed };
  }
}

export type LevelHintSource = "argument-hint" | "description" | "table" | "slash";

/** A candidate level/mode enumeration found in the entry (TASKS 2-6 input).
 * Values are candidates only; mode-vs-local-command fusion happens later. */
export interface LevelHint {
  source: LevelHintSource;
  /** Slash command the hint is attached to (when known). */
  command: string | null;
  values: string[];
  evidence: string;
}

export interface SkillRef {
  path: string;
  kind: ReferenceKind;
}

export interface ParsedSkillEntry {
  entryPath: string;
  kind: "skill" | "always";
  hasFrontmatter: boolean;
  frontmatter: Record<string, unknown> | null;
  frontmatterError: string | null;
  name: string | null;
  description: string | null;
  /** Frontmatter keys outside the Agent Skills closed set. */
  extraKeys: string[];
  /** Normalization candidates discovered while parsing. */
  warnings: string[];
  nameMatchesDir: boolean | null;
  references: SkillRef[];
  triggerHints: string[];
  levelHints: LevelHint[];
}

export function parseSkillEntry(
  content: string,
  entryPath: string,
  dirName: string,
): ParsedSkillEntry {
  const kind: "skill" | "always" = entryPath.endsWith("ALWAYS.md")
    ? "always"
    : "skill";
  const warnings: string[] = [];

  const { hasFence, frontmatter, body } = splitFrontmatter(content);
  const frontmatterError: string | null =
    hasFence && frontmatter === null
      ? "frontmatter is not a mapping or failed to parse"
      : null;

  const name =
    frontmatter && typeof frontmatter.name === "string" && frontmatter.name.trim() !== ""
      ? frontmatter.name.trim()
      : null;
  const description =
    frontmatter &&
    typeof frontmatter.description === "string" &&
    frontmatter.description.trim() !== ""
      ? frontmatter.description.trim()
      : null;

  const extraKeys: string[] = [];
  if (frontmatter) {
    for (const key of Object.keys(frontmatter)) {
      if (!AGENT_SKILLS_KEYS[key]) extraKeys.push(key);
      if (key === "disable-model-invocation") {
        warnings.push("normalize: disable-model-invocation → disableModelInvocation");
      }
    }
  }
  // ALWAYS.md variants are passive rule files without the OMP skill
  // contract; only SKILL.md entries must carry name/description.
  if (kind === "skill") {
    if (!name) warnings.push("missing frontmatter name");
    if (!description) warnings.push("missing frontmatter description");
  }
  const nameMatchesDir = name === null ? null : name === dirName;
  if (nameMatchesDir === false) {
    warnings.push(`frontmatter name (${name}) differs from dir name (${dirName})`);
  }
  if (name && /[\\/]/.test(name)) {
    warnings.push("frontmatter name contains / or \\ (reserved for namespace)");
  }

  const references: SkillRef[] = [];
  for (const token of new Set(fileTokens(body))) {
    const kindOfRef: ReferenceKind = token.startsWith("references/")
      ? "references"
      : token.startsWith("scripts/")
        ? "scripts"
        : token.startsWith("agents/")
          ? "agents"
          : "other";
    if (references.every((ref) => ref.path !== token)) {
      references.push({ path: token, kind: kindOfRef });
    }
  }

  const triggerHints: string[] = [];
  if (description) triggerHints.push(`description: ${description}`);
  const triggerLine =
    /Use (?:this|when)|トリガー|呼び出し|whenever|自動で(?:読み込|適用)|使用する(?:とき|時)/i;
  for (const line of body.split(/\r?\n/)) {
    if (triggerHints.length >= 12) break;
    if (triggerLine.test(line)) {
      const hint = line.trim();
      if (!triggerHints.includes(hint)) triggerHints.push(hint);
    }
  }

  const levelHints = extractLevelHints(body, frontmatter, description, name);

  return {
    entryPath,
    kind,
    hasFrontmatter: hasFence,
    frontmatter,
    frontmatterError,
    name,
    description,
    extraKeys,
    warnings,
    nameMatchesDir,
    references,
    triggerHints,
    levelHints,
  };
}

const SLASH_ALTERNATION =
  /(?:^|[^A-Za-z0-9_.\-/<])\/([a-z][a-z0-9_-]+)[ \t]+([a-z0-9_|-]+)(?![\w.\-/])/g;
// Short-window global match: descriptions often say "dev mode:" early and
// "Levels: lite, full, ultra." late; each match is filtered by value tokens.
const LEVELS_LINE = /(?:levels?|modes?|レベル|モード)\s*[:：]\s*(.{0,120})/gi;

function splitModeValues(text: string): string[] {
  const cleaned = text.replace(/\([^)]*\)|（[^）]*）/g, "");
  const values: string[] = [];
  for (const raw of cleaned.split(/[|,、]/)) {
    const value = raw.trim().toLowerCase().replace(/[.。]+$/, "");
    if (!/^[a-z0-9_-]{1,20}$/.test(value)) continue;
    if (!values.includes(value)) values.push(value);
  }
  return values;
}

function bodyTables(body: string): string[][][] {
  const tables: string[][][] = [];
  let buffer: string[] = [];
  const flush = (): void => {
    if (buffer.length > 0) {
      tables.push(splitTableRows(buffer));
      buffer = [];
    }
  };
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*\|.*\|\s*$/.test(line)) {
      buffer.push(line.trim());
      continue;
    }
    flush();
  }
  flush();
  return tables;
}

/** Collect level/mode enumerations from the entry text. */
function extractLevelHints(
  body: string,
  frontmatter: Record<string, unknown> | null,
  description: string | null,
  name: string | null,
): LevelHint[] {
  const hints: LevelHint[] = [];
  const push = (hint: LevelHint): void => {
    if (hint.values.length > 0) hints.push(hint);
  };

  const argumentHint = frontmatter?.["argument-hint"];
  if (typeof argumentHint === "string") {
    push({
      source: "argument-hint",
      command: name,
      values: splitModeValues(argumentHint.replace(/^[\[\s]+|[\]\s]+$/g, "")),
      evidence: `frontmatter argument-hint: ${argumentHint}`,
    });
  }

  if (description) {
    for (const match of description.matchAll(LEVELS_LINE)) {
      const rest = match[1];
      if (rest === undefined) continue;
      const values = splitModeValues(rest);
      if (values.length === 0) continue;
      push({
        source: "description",
        command: name,
        values,
        evidence: `description: ${rest.trim().slice(0, 80)}`,
      });
    }
  }

  for (const match of body.matchAll(SLASH_ALTERNATION)) {
    const command = match[1];
    const rest = match[2] ?? "";
    if (!rest.includes("|")) continue;
    push({
      source: "slash",
      command: command ?? null,
      values: splitModeValues(rest),
      evidence: match[0],
    });
  }

  for (const rows of bodyTables(body)) {
    const header = rows[0] ?? [];
    if (!/^(level|mode|レベル|モード)/i.test(header[0] ?? "")) continue;
    const values: string[] = [];
    for (const row of rows.slice(1)) {
      if (isSeparatorRow(row)) continue;
      const label = cleanLabel(row[0] ?? "").toLowerCase();
      if (!label) continue;
      values.push(label);
    }
    push({
      source: "table",
      command: name,
      values,
      evidence: `table: ${values.join(", ")}`,
    });
  }

  return hints;
}
