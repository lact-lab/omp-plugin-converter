import { dirContains, type SkillCandidate } from "../discover/discover.ts";
import type { ReadmeModeRow, ReadmeUsage } from "./readme.ts";
import type { SkillResources } from "./resources.ts";
import type { ParsedSkillEntry } from "./skillmd.ts";

/**
 * Mode estimation & local-skill discrimination (TASKS 2-6).
 * Fuses README usage rows, entry level hints and the resource graph into
 * per-skill mode candidates. Every candidate carries evidence tagged as
 * source-derived (read from the repo) or converter-inferred (fused/decided).
 */

export interface ModeEvidence {
  origin: "source-derived" | "converter-inferred";
  source: string;
  detail: string;
}

export interface ModeCandidate {
  label: string;
  files: string[];
  usage: string;
  evidence: ModeEvidence[];
}

export interface SkillModeEstimate {
  skillName: string;
  canonicalDir: string;
  /** mode-attached = 常用スキル(モード付属), local = 局所Skill/Command,
   * single = モード不要の単体スキル. */
  kind: "mode-attached" | "local" | "single";
  modes: ModeCandidate[];
  defaultMode: string | null;
  switchCommand: { command: string; values: string[] } | null;
  offValue: string | null;
  confidence: "high" | "medium" | "low";
  localCommandHints: { command: string; arg: string | null }[];
  ambiguities: string[];
}

export interface ModeEstimation {
  skills: SkillModeEstimate[];
  userConfirmationList: string[];
}

export interface EstimateModesInput {
  candidates: SkillCandidate[];
  entries: ParsedSkillEntry[];
  readme: ReadmeUsage | null;
  resources: SkillResources[];
}

const OFF_VALUES: Record<string, true> = {
  off: true,
  disabled: true,
  disable: true,
  none: true,
};
const DEFAULT_MARKER = /\b([a-z0-9_-]{1,20})\s*\((?:default|既定|デフォルト)\)/i;
const ALWAYS_LOADED_KEY = /読み込まれ方|always|every time/i;
const ALWAYS_LOADED_VALUE = /毎回|always/i;

export function estimateModes(input: EstimateModesInput): ModeEstimation {
  const byName = new Map<string, SkillCandidate[]>();
  for (const candidate of input.candidates) {
    const list = byName.get(candidate.dirName) ?? [];
    list.push(candidate);
    byName.set(candidate.dirName, list);
  }

  const skills: SkillModeEstimate[] = [];
  for (const [name, dirs] of byName) {
    const canonicalDir = pickCanonical(
      dirs.map((candidate) => candidate.dir),
      name,
    );
    const dirEntries = input.entries.filter((entry) =>
      dirContains(canonicalDir, entry.entryPath),
    );
    const resources = input.resources.find((r) => r.skillDir === canonicalDir);
    skills.push(
      estimateForSkill({
        name,
        canonicalDir,
        dirEntries,
        resources,
        readme: input.readme,
        duplicated: new Set(dirs.map((candidate) => candidate.dir)).size > 1,
      }),
    );
  }

  return {
    skills,
    userConfirmationList: skills.flatMap((skill) =>
      skill.ambiguities.map((item) => `[${skill.skillName}] ${item}`),
    ),
  };
}

function pickCanonical(dirs: string[], name: string): string {
  const preferred = dirs.find((dir) => dir === `skills/${name}`);
  if (preferred !== undefined) return preferred;
  return [...dirs].sort((a, b) => a.length - b.length)[0] ?? "";
}

interface EstimateArgs {
  name: string;
  canonicalDir: string;
  dirEntries: ParsedSkillEntry[];
  resources: SkillResources | undefined;
  readme: ReadmeUsage | null;
  duplicated: boolean;
}

function estimateForSkill(args: EstimateArgs): SkillModeEstimate {
  const { name, canonicalDir: dir, dirEntries, resources, readme, duplicated } = args;
  const ambiguities: string[] = [];
  const inventoryRels = new Set(resources?.entries.map((entry) => entry.relPath) ?? []);
  const entryBases = new Set(
    dirEntries.map((entry) => entry.entryPath.split("/").pop() ?? ""),
  );
  const entryPaths = new Set(dirEntries.map((entry) => entry.entryPath));
  const skillEntries = dirEntries.filter((entry) => entry.kind === "skill");
  const alwaysEntries = dirEntries.filter((entry) => entry.kind === "always");
  const hints = dirEntries.flatMap((entry) => entry.levelHints);

  const hasArgumentHint = hints.some((hint) => hint.source === "argument-hint");
  const selfSwitch = hints.some(
    (hint) => hint.source === "slash" && hint.command === name,
  );
  const tableHint = hints.some((hint) => hint.source === "table");
  const descHint = hints.some((hint) => hint.source === "description");
  const mentionsLevels = tableHint || descHint;

  const localCommandHints = (readme?.slashCommands ?? []).filter(
    (slash) => slash.command.toLowerCase() === name.toLowerCase(),
  );

  const relatedRows = (readme?.modeRows ?? []).filter((row) =>
    row.files.some((file) => fileRelatesToSkill(file, dir, inventoryRels, entryBases)),
  );

  if (duplicated) {
    ambiguities.push(
      "同一skillの複数配置を検出(配布コピー)。canonical選択はConverterの推定(skills/優先)。",
    );
  }

  if (hasArgumentHint || selfSwitch) {
    return estimateModeAttached({
      name,
      dir,
      hints,
      skillEntries,
      relatedRows,
      resources,
      readme,
      localCommandHints,
      ambiguities,
    });
  }

  if (alwaysEntries.length > 0 && relatedRows.length > 0) {
    return estimateFileBasedModes({
      name,
      dir,
      alwaysEntries,
      relatedRows,
      resources,
      entryBases,
      entryPaths,
      inventoryRels,
      readme,
      ambiguities,
    });
  }

  if (mentionsLevels) {
    ambiguities.push(
      "Levels/モード表を含むが本skill自身のargument-hint・切替指示がない。局所skillとして扱うことを推奨(モード対象の可能性は要確認)。",
    );
    return {
      skillName: name,
      canonicalDir: dir,
      kind: "local",
      modes: [],
      defaultMode: null,
      switchCommand: null,
      offValue: null,
      confidence: "low",
      localCommandHints,
      ambiguities,
    };
  }

  if (localCommandHints.length > 0) {
    return {
      skillName: name,
      canonicalDir: dir,
      kind: "local",
      modes: [],
      defaultMode: null,
      switchCommand: null,
      offValue: null,
      confidence: "medium",
      localCommandHints,
      ambiguities,
    };
  }

  return {
    skillName: name,
    canonicalDir: dir,
    kind: "single",
    modes: [],
    defaultMode: null,
    switchCommand: null,
    offValue: null,
    confidence: "medium",
    localCommandHints: [],
    ambiguities,
  };
}

interface ModeAttachedArgs {
  name: string;
  dir: string;
  hints: ParsedSkillEntry["levelHints"];
  skillEntries: ParsedSkillEntry[];
  relatedRows: ReadmeModeRow[];
  resources: SkillResources | undefined;
  readme: ReadmeUsage | null;
  localCommandHints: { command: string; arg: string | null }[];
  ambiguities: string[];
}

function estimateModeAttached(args: ModeAttachedArgs): SkillModeEstimate {
  const { name, dir, hints, skillEntries, relatedRows, resources, readme, localCommandHints, ambiguities } = args;
  const hasArgumentHint = hints.some((hint) => hint.source === "argument-hint");

  const evidenceFor = (value: string): ModeEvidence[] =>
    hints
      .filter((hint) => hint.values.includes(value))
      .map((hint) => ({
        origin: "source-derived" as const,
        source:
          hint.source === "argument-hint"
            ? "argument-hint"
            : hint.source === "slash"
              ? "slash-alternation"
              : hint.source === "table"
                ? "levels-table"
                : "description",
        detail: hint.evidence,
      }));

  const allValues = [...new Set(hints.flatMap((hint) => hint.values))];
  const offValue = allValues.find((value) => OFF_VALUES[value]) ?? null;
  const modeValues = allValues.filter((value) => !OFF_VALUES[value]);

  const defaultMode =
    skillEntries
      .map((entry) => entry.description ?? "")
      .map((description) => DEFAULT_MARKER.exec(description)?.[1] ?? null)
      .find((found) => found !== null && modeValues.includes(found.toLowerCase())) ?? null;

  // README rows whose label is a mode value refine usage; rows for other
  // values (e.g. new features) become ambiguity items.
  const modes: ModeCandidate[] = modeValues.map((value) => {
    const rows = relatedRows.filter(
      (row) => row.label.toLowerCase() === value.toLowerCase(),
    );
    const files = mergeRowFiles(rows, dir, resources, [`${dir}/SKILL.md`]);
    return {
      label: rows[0]?.label ?? value,
      files: files.length > 0 ? files : [`${dir}/SKILL.md`],
      usage: rows.map((row) => row.usage).find(Boolean) ?? "",
      evidence: [
        ...evidenceFor(value),
        ...rows.map((row) => ({
          origin: "source-derived" as const,
          source: `readme-${row.source}`,
          detail: `${row.label}: ${row.files.join(", ")}`,
        })),
        {
          origin: "converter-inferred" as const,
          source: "level-fusion",
          detail: "README・SKILL.mdの記述からモード値を統合",
        },
      ],
    };
  });

  const switchUsage = (readme?.slashCommands ?? []).filter(
    (slash) =>
      slash.command.toLowerCase() === name.toLowerCase() &&
      slash.arg !== null &&
      modeValues.includes(slash.arg.toLowerCase()),
  );
  const unknownArgs = (readme?.slashCommands ?? []).filter(
    (slash) =>
      slash.command.toLowerCase() === name.toLowerCase() &&
      slash.arg !== null &&
      !modeValues.includes(slash.arg.toLowerCase()),
  );
  for (const slash of unknownArgs) {
    ambiguities.push(
      `slash使用例 /${slash.command} ${slash.arg} はモード値(${modeValues.join("/")})に含まれない。別機能か要確認。`,
    );
  }

  return {
    skillName: name,
    canonicalDir: dir,
    kind: "mode-attached",
    modes,
    defaultMode,
    switchCommand:
      switchUsage.length > 0 || modeValues.length > 0
        ? { command: name, values: modeValues }
        : null,
    offValue,
    confidence: hasArgumentHint ? "high" : "medium",
    localCommandHints,
    ambiguities,
  };
}

interface FileBasedArgs {
  name: string;
  dir: string;
  alwaysEntries: ParsedSkillEntry[];
  relatedRows: ReadmeModeRow[];
  resources: SkillResources | undefined;
  entryBases: Set<string>;
  entryPaths: Set<string>;
  inventoryRels: Set<string>;
  readme: ReadmeUsage | null;
  ambiguities: string[];
}

function estimateFileBasedModes(args: FileBasedArgs): SkillModeEstimate {
  const {
    name,
    dir,
    alwaysEntries,
    relatedRows,
    resources,
    entryBases,
    entryPaths,
    inventoryRels,
    readme,
    ambiguities,
  } = args;

  const isEntryFile = (file: string): boolean =>
    entryPaths.has(file) || entryBases.has(file);
  // Seeds: rows that reference an entry file of this skill.
  const seeds = relatedRows.filter((row) =>
    row.files.some((file) => isEntryFile(file)),
  );
  // Refinements: related rows whose label matches a seed label.
  const seedLabels = new Set(seeds.map((row) => row.label.toLowerCase()));
  const refinements = relatedRows.filter(
    (row) =>
      !seeds.includes(row) && seedLabels.has(row.label.toLowerCase()),
  );

  const grouped = new Map<string, ModeCandidate>();
  for (const row of [...seeds, ...refinements]) {
    const key = row.label.toLowerCase();
    const files = row.files
      .filter(
        (file) =>
          isEntryFile(file) ||
          file.endsWith("/") ||
          inventoryRels.has(file),
      )
      .map((file) => canonicalFile(file, dir, inventoryRels));
    const existing = grouped.get(key);
    if (existing) {
      existing.files = [...new Set([...existing.files, ...files])];
      existing.usage = existing.usage || row.usage;
      existing.evidence.push(rowEvidence(row));
    } else {
      grouped.set(key, {
        label: row.label,
        files,
        usage: row.usage,
        evidence: [rowEvidence(row)],
      });
    }
  }

  for (const always of alwaysEntries) {
    const covered = [...grouped.values()].some((mode) =>
      mode.files.includes(always.entryPath),
    );
    if (!covered) {
      grouped.set(`always\0${always.entryPath}`, {
        label: "always",
        files: [always.entryPath],
        usage: "",
        evidence: [
          {
            origin: "converter-inferred" as const,
            source: "always-md",
            detail: `ALWAYS.md exists: ${always.entryPath}`,
          },
        ],
      });
    }
  }

  const modes = [...grouped.values()];
  for (const mode of modes) {
    const expansion = expandReferencesDir(mode.files, dir, resources);
    if (expansion.refs.length === 0) continue;
    mode.files = expansion.files;
    mode.evidence.push({
      origin: "source-derived",
      source: "resource-inventory",
      detail: `expanded ${expansion.dirToken} → ${expansion.refs.length} files`,
    });
  }

  const switchSlash = (readme?.slashCommands ?? []).find(
    (slash) => slash.command.toLowerCase() === name.toLowerCase(),
  );
  if (switchSlash !== undefined && (switchSlash.arg ?? "") === "") {
    ambiguities.push(
      `READMEの /${name} にモード引数仕様(lite/full/off等)の明示がない。Command生成前に要確認。`,
    );
  }

  let defaultMode: string | null = null;
  for (const row of relatedRows) {
    const attr = row.attributes.find((attribute) => ALWAYS_LOADED_KEY.test(attribute.key));
    if (attr && ALWAYS_LOADED_VALUE.test(attr.value)) defaultMode = row.label;
  }

  return {
    skillName: name,
    canonicalDir: dir,
    kind: "mode-attached",
    modes,
    defaultMode,
    switchCommand: switchSlash !== undefined ? { command: name, values: [] } : null,
    offValue: null,
    confidence: "medium",
    localCommandHints: [],
    ambiguities,
  };
}

function rowEvidence(row: ReadmeModeRow): ModeEvidence {
  return {
    origin: "source-derived",
    source: `readme-${row.source}`,
    detail: `${row.heading} / ${row.evidence}: files=${row.files.join(", ")} usage=${row.usage}`,
  };
}

function mergeRowFiles(
  rows: ReadmeModeRow[],
  dir: string,
  resources: SkillResources | undefined,
  fallback: string[],
): string[] {
  const files: string[] = [...fallback];
  for (const row of rows) {
    for (const file of row.files) {
      const canonical = canonicalFile(file, dir, new Set());
      if (!files.includes(canonical)) files.push(canonical);
    }
  }
  return expandReferencesDir(files, dir, resources).files;
}

/** A README row may name the references directory itself
 * (`<dir>/references/`); expand it to the individual files the SKILL.md
 * actually references. */
function expandReferencesDir(
  files: string[],
  dir: string,
  resources: SkillResources | undefined,
): { files: string[]; dirToken: string | null; refs: string[] } {
  const dirToken = files.find((file) => file.endsWith("/references/")) ?? null;
  if (dirToken === null) return { files, dirToken: null, refs: [] };
  const refs = (resources?.entries ?? [])
    .filter((entry) => entry.kind === "references" && entry.referencedBy.length > 0)
    .map((entry) => `${dir}/${entry.relPath}`);
  if (refs.length === 0) return { files, dirToken, refs: [] };
  return {
    files: [...new Set(files.filter((file) => file !== dirToken).concat(refs))],
    dirToken,
    refs,
  };
}

function canonicalFile(
  file: string,
  dir: string,
  inventoryRels: Set<string>,
): string {
  if (file.startsWith(`${dir}/`)) return file;
  if (inventoryRels.has(file) || file.endsWith("/")) return `${dir}/${file}`;
  return file;
}

function fileRelatesToSkill(
  file: string,
  dir: string,
  inventoryRels: Set<string>,
  entryBases: Set<string>,
): boolean {
  return (
    file.startsWith(`${dir}/`) ||
    inventoryRels.has(file) ||
    entryBases.has(file)
  );
}
