import type { ForgeIr, IrMode, IrOrigin, IrSkill } from "../ir/ir.ts";

/**
 * Mode definition generation (TASKS 4-1).
 *
 * Turns ForgeIr.modes (mode-attached skills) into the declarative mode
 * definition shipped as `plugins/<plugin>/pi-extension/modes.json`. The Pi
 * Extension runtime (TASKS 4-2) consumes this file; the generator implements
 * no runtime behavior itself.
 *
 * Decisions (10_Knowledge/Decisions/phase4-extension-design.md, 2026-12-03):
 * - the current mode lives in session entries (`pi.appendEntry`) and is
 *   restored on session_start/switch/branch/tree; a persistent default mode
 *   is stored by the runtime in a plugin-managed config file (ponytail-proven
 *   pattern; OMP itself persists nothing cross-session);
 * - the attached SKILL.md stays discoverable and verbatim (no frontmatter
 *   suppression); the runtime injects mode content via `before_agent_start`;
 * - switching is explicit command + auto-off + mode suggestion (enabled in
 *   the definition; concrete phrases are runtime (4-2) concerns and start
 *   empty);
 * - `/ponytail band` stays out of scope (policy ②); ponytail reuses its
 *   existing extension (runtime), so its modes.json is a declarative record.
 */

/** Files above this size are recorded as non-injectable (status/usage only). */
export const MODE_INJECT_CAP_BYTES = 16_384;

/** Cumulative inject budget per mode: files beyond this total (in IR order)
 * are recorded non-injectable so a mode cannot bloat every system prompt. */
export const MODE_INJECT_TOTAL_CAP_BYTES = 32_768;

/** Default deactivation phrases for `autoOff` (whole-message match, runtime
 * side). Converter-inferred template defaults; refined during 4-5 real-machine
 * verification. */
export const DEFAULT_OFF_PATTERNS = [
  "normal mode",
  "通常モード",
  "ノーマルモード",
  "普通に戻して",
  "モード解除",
];

export interface ModeFileDefinition {
  /** Path relative to the generated skill directory. */
  path: string;
  /** inject = prompt-injected while active; skill = the attached SKILL.md
   * (normal skill loading); reference = on-demand via skill://. */
  role: "inject" | "skill" | "reference";
  injectable: boolean;
  /** Snapshot bytes; null when the file is missing from the snapshot. */
  bytes: number | null;
}

export interface ModeDefinition {
  name: string;
  usage: string;
  isDefault: boolean;
  files: ModeFileDefinition[];
  suggestTriggers: string[];
}

export interface ModeSwitchDefinition {
  /** 常用スキル the switch attaches to. */
  skill: string;
  statusKey: string;
  /** Generated skill directory name under `skills/` (generator fills; defaults
   * to the skill name when no collision rename happened). */
  skillDir?: string;
  command: { name: string; origin: IrOrigin };
  defaultMode: string;
  off: { value: string; origin: IrOrigin };
  autoOff: { enabled: boolean; patterns: string[] };
  suggest: { enabled: boolean };
  modes: ModeDefinition[];
}

export interface ModesDefinition {
  schema: 1;
  generatedBy: "omp-plugin-converter";
  plugin: string;
  switches: ModeSwitchDefinition[];
}

/** Summary entry for GenerationRecord. */
export interface ModeSwitchRecord {
  skill: string;
  command: string;
  defaultMode: string;
  off: string;
  modes: string[];
}

/** Reads one snapshot-relative file's size; null when absent. */
export type FileBytesResolver = (
  snapshotRelPath: string,
) => Promise<number | null>;

function skillFileSet(skill: IrSkill): string[] {
  const paths = new Set<string>();
  for (const entry of skill.entries) paths.add(entry.entryPath);
  for (const ref of skill.fileRefs) paths.add(ref.path);
  return [...paths].sort();
}

/** Map a mode file path (snapshot- or doc-relative) into the skill-dir
 * relative space of the generated layout. Un-prefixed README-style paths
 * match by basename inside the canonical skill dir. */
function toSkillRelative(
  path: string,
  skill: IrSkill,
  files: string[],
): string | null {
  const base = path.split("/").pop() ?? path;
  if (skill.dir !== "" && path.startsWith(`${skill.dir}/`)) {
    return path.slice(skill.dir.length + 1);
  }
  if (files.includes(path)) {
    return skill.dir === "" ? path : path.slice(skill.dir.length + 1);
  }
  for (const candidate of files) {
    if ((candidate.split("/").pop() ?? candidate) === base) {
      return skill.dir === "" ? candidate : candidate.slice(skill.dir.length + 1);
    }
  }
  return null;
}

function roleFor(skillRelative: string): ModeFileDefinition["role"] {
  if (skillRelative === "SKILL.md") return "skill";
  if (
    skillRelative.startsWith("references/") ||
    skillRelative.startsWith("scripts/")
  ) {
    return "reference";
  }
  return "inject";
}

/** Suggest triggers are split from the source-derived usage text (e.g.
 * "メール、お知らせ、ES、資料" → per-scene keywords). Converter-inferred. */
function suggestTriggers(usage: string): string[] {
  return usage
    .split(/[、,・/]/)
    .map((token) => token.trim())
    .filter((token) => token.length > 1);
}

function resolveCommand(
  skill: IrSkill,
  modes: IrMode[],
  ir: ForgeIr,
): { name: string; origin: IrOrigin } {
  const switchCommand = modes.map((mode) => mode.switchCommand).find(Boolean);
  if (switchCommand) {
    return { name: switchCommand.slice(1), origin: "source-derived" };
  }
  const portable = ir.commands.some(
    (command) =>
      command.name === skill.name && command.sourcePath?.startsWith("commands/"),
  );
  if (portable) return { name: skill.name, origin: "source-derived" };
  // Policy ①: the generator synthesizes `/skill` for mode-attached skills
  // with no source command.
  return { name: skill.name, origin: "converter-inferred" };
}

export async function buildModesDefinition(
  ir: ForgeIr,
  plugin: string,
  getFileBytes?: FileBytesResolver,
): Promise<{
  definition: ModesDefinition | null;
  switches: ModeSwitchRecord[];
  warnings: string[];
}> {
  const warnings: string[] = [];
  const bySkill = new Map<string, IrMode[]>();
  for (const mode of ir.modes) {
    const list = bySkill.get(mode.attachSkill) ?? [];
    list.push(mode);
    bySkill.set(mode.attachSkill, list);
  }

  const switches: ModeSwitchDefinition[] = [];
  const records: ModeSwitchRecord[] = [];
  for (const [skillName, modes] of bySkill) {
    const skill = ir.skills.find((candidate) => candidate.name === skillName);
    if (!skill) {
      warnings.push(
        `mode switch ${skillName}: skill missing in IR; skipped`,
      );
      continue;
    }
    const files = skillFileSet(skill);
    const definitionModes: ModeDefinition[] = [];
    for (const mode of modes) {
      const resolved = new Map<string, ModeFileDefinition>();
      let injectBudget = MODE_INJECT_TOTAL_CAP_BYTES;
      for (const raw of mode.files) {
        const rel = toSkillRelative(raw, skill, files);
        if (rel === null) {
          warnings.push(
            `mode ${skillName}/${mode.label}: file ${raw} is not part of skill dir ${skill.dir || "."}; dropped`,
          );
          continue;
        }
        if (resolved.has(rel)) continue;
        const role = roleFor(rel);
        const snapshotRel = skill.dir === "" ? rel : `${skill.dir}/${rel}`;
        const bytes = (await getFileBytes?.(snapshotRel)) ?? null;
        let injectable = false;
        if (role === "inject") {
          if (bytes === null) {
            warnings.push(
              `mode ${skillName}/${mode.label}: file ${rel} missing from snapshot; kept as reference`,
            );
          } else if (bytes > MODE_INJECT_CAP_BYTES) {
            warnings.push(
              `mode ${skillName}/${mode.label}: file ${rel} (${bytes} bytes) exceeds the ${MODE_INJECT_CAP_BYTES}-byte inject cap; kept as reference-only`,
            );
          } else if (bytes > injectBudget) {
            warnings.push(
              `mode ${skillName}/${mode.label}: file ${rel} exceeds the remaining ${injectBudget}-byte inject budget (${MODE_INJECT_TOTAL_CAP_BYTES}/mode); kept as reference-only`,
            );
          } else {
            injectable = true;
            injectBudget -= bytes;
          }
        }
        resolved.set(rel, {
          path: rel,
          role,
          injectable,
          bytes,
        });
      }
      const fileList = [...resolved.values()];
      if (fileList.length === 0) {
        warnings.push(
          `mode ${skillName}/${mode.label}: no files resolve inside the skill dir; status-only mode`,
        );
      }
      definitionModes.push({
        name: mode.label,
        usage: mode.usage,
        isDefault: mode.isDefault,
        files: fileList,
        suggestTriggers: suggestTriggers(mode.usage),
      });
    }

    const markedDefault = definitionModes.find((mode) => mode.isDefault);
    if (markedDefault === undefined) {
      warnings.push(
        `mode switch ${skillName}: no default marked; falling back to "${definitionModes[0]?.name ?? ""}"`,
      );
    }
    const defaultMode = markedDefault?.name ?? definitionModes[0]?.name ?? "";
    const offValue = modes.map((mode) => mode.offValue).find(Boolean) ?? null;
    const command = resolveCommand(skill, modes, ir);
    switches.push({
      skill: skillName,
      statusKey: skillName,
      command,
      defaultMode,
      off: {
        value: offValue ?? "off",
        origin: offValue === null ? "converter-inferred" : "source-derived",
      },
      autoOff: { enabled: true, patterns: [...DEFAULT_OFF_PATTERNS] },
      suggest: { enabled: true },
      modes: definitionModes,
    });
    records.push({
      skill: skillName,
      command: command.name,
      defaultMode,
      off: offValue ?? "off",
      modes: definitionModes.map((mode) => mode.name),
    });
  }

  if (switches.length === 0) {
    return { definition: null, switches: records, warnings };
  }
  return {
    definition: { schema: 1, generatedBy: "omp-plugin-converter", plugin, switches },
    switches: records,
    warnings,
  };
}
