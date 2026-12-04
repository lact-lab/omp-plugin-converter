import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { analyzeReadme } from "./readme.ts";
import { analyzeSkillResources } from "./resources.ts";
import { estimateModes, type ModeEstimation } from "./modes.ts";
import { parseSkillEntry, type ParsedSkillEntry } from "./skillmd.ts";
import { buildForgeIr, type ForgeIr } from "../ir/ir.ts";
import {
  dirContains,
  discoverSkills,
  type DiscoveryResult,
} from "../discover/discover.ts";
import type { FetchRecord, SourceSnapshot, SourceTransport } from "../types.ts";

/**
 * Shared fetch→analyze→IR assembly used by the CLI's `analyze` and
 * `generate` commands (TASKS 2-x / Phase 3). Reads entry files from the
 * snapshot root, runs the analyzers, and produces the ForgeIr plus the
 * per-step records the CLI persists.
 */

export interface AnalysisOutput {
  fetchRecord: FetchRecord;
  discovery: DiscoveryResult & {
    source: string;
    transport: SourceTransport;
    origin: string;
    ref: string | null;
    commit: string | null;
    contentHash: string;
  };
  readmeRecord: {
    source: string;
    origin: string;
    commit: string | null;
    readmePath: string | null;
  } & ReturnType<typeof analyzeReadme>;
  skillMdRecord: {
    source: string;
    origin: string;
    commit: string | null;
    entries: ParsedSkillEntry[];
    skipped: string[];
  };
  resourcesRecord: {
    source: string;
    origin: string;
    commit: string | null;
    duplicateDirNames: string[];
    skills: ReturnType<typeof analyzeSkillResources>[];
  };
  modes: ModeEstimation;
  forgeIr: ForgeIr;
}

export function buildFetchRecord(snapshot: {
  transport: SourceTransport;
  origin: string;
  ref?: string;
  commit?: string;
  subpath?: string;
  contentHash: string;
  files: { size: number }[];
  root: string;
  source: string;
}): FetchRecord {
  return {
    source: snapshot.source,
    transport: snapshot.transport,
    origin: snapshot.origin,
    ref: snapshot.ref ?? null,
    commit: snapshot.commit ?? null,
    subpath: snapshot.subpath ?? null,
    contentHash: snapshot.contentHash,
    fileCount: snapshot.files.length,
    totalBytes: snapshot.files.reduce((sum, file) => sum + file.size, 0),
    snapshotRoot: snapshot.root,
    fetchedAt: new Date().toISOString(),
  };
}

/** Scope the snapshot's file list to a `/tree/<ref>/<subpath>` source's
 * subdirectory. Everything outside it is invisible to discovery, analysis
 * and generation. */
export function scopedPaths(snapshot: SourceSnapshot): string[] {
  const paths = snapshot.files.map((file) => file.path);
  const subpath = snapshot.subpath;
  if (!subpath) return paths;
  return paths.filter(
    (path) => path === subpath || path.startsWith(`${subpath}/`),
  );
}

/** First path whose subpath-relative form is a root-level match. Snapshot
 * paths keep the subpath prefix, so root-level lookups (README, markers,
 * AGENTS.md) must strip it. */
function findRootLevelFile(
  paths: string[],
  subpath: string | undefined,
  pattern: RegExp,
): string | null {
  for (const path of paths) {
    const rel = !subpath
      ? path
      : path === subpath
        ? ""
        : path.startsWith(`${subpath}/`)
          ? path.slice(subpath.length + 1)
          : null;
    if (rel === null || rel.includes("/")) continue;
    if (pattern.test(rel)) return path;
  }
  return null;
}

/** Run the full analysis over a resolved snapshot (fetch already done). */
export async function analyzeSnapshot(
  source: string,
  snapshot: SourceSnapshot,
): Promise<AnalysisOutput> {
  const paths = scopedPaths(snapshot);
  const discovery = {
    source,
    transport: snapshot.transport,
    origin: snapshot.origin,
    ref: snapshot.ref ?? null,
    commit: snapshot.commit ?? null,
    contentHash: snapshot.contentHash,
    ...discoverSkills(paths, snapshot.subpath ?? ""),
  };
  const readmePath = findRootLevelFile(paths, snapshot.subpath, /^readme/i);
  const skillMdRecord: AnalysisOutput["skillMdRecord"] = {
    source,
    origin: snapshot.origin,
    commit: snapshot.commit ?? null,
    entries: [],
    skipped: [],
  };
  for (const candidate of discovery.candidates) {
    const content = await readFile(
      join(snapshot.root, ...candidate.entryPath.split("/")),
      "utf8",
    ).catch(() => null);
    if (content === null) {
      skillMdRecord.skipped.push(candidate.entryPath);
      continue;
    }
    skillMdRecord.entries.push(
      parseSkillEntry(content, candidate.entryPath, candidate.dirName),
    );
  }
  const dirs = [...new Set(discovery.candidates.map((c) => c.dir))];
  const resourcesRecord: AnalysisOutput["resourcesRecord"] = {
    source,
    origin: snapshot.origin,
    commit: snapshot.commit ?? null,
    duplicateDirNames: discovery.duplicateDirNames,
    skills: dirs.map((dir) => {
      const parsedInDir = skillMdRecord.entries.filter((entry) =>
        dirContains(dir, entry.entryPath),
      );
      return analyzeSkillResources(dir, paths, parsedInDir);
    }),
  };
  const readmeUsage = readmePath
    ? analyzeReadme(
        await readFile(join(snapshot.root, ...readmePath.split("/")), "utf8"),
      )
    : null;
  const modesEstimation = estimateModes({
    candidates: discovery.candidates,
    entries: skillMdRecord.entries,
    readme: readmeUsage,
    resources: resourcesRecord.skills,
  });
  const forgeIr = buildForgeIr({
    source: {
      origin: snapshot.origin,
      transport: snapshot.transport,
      ref: snapshot.ref ?? null,
      commit: snapshot.commit ?? null,
      contentHash: snapshot.contentHash,
    },
    discovery,
    readme: readmeUsage,
    entries: skillMdRecord.entries,
    resources: resourcesRecord.skills,
    modes: modesEstimation,
    paths,
    subpath: snapshot.subpath,
  });
  const readmeRecord: AnalysisOutput["readmeRecord"] = {
    source,
    origin: snapshot.origin,
    commit: snapshot.commit ?? null,
    readmePath,
    ...(readmeUsage ?? {
      headings: [],
      modeRows: [],
      slashCommands: [],
      installSnippets: [],
      fileRefs: [],
    }),
  };
  const fetchRecord = buildFetchRecord({ ...snapshot, source });
  return {
    fetchRecord,
    discovery,
    readmeRecord,
    skillMdRecord,
    resourcesRecord,
    modes: modesEstimation,
    forgeIr,
  };
}
