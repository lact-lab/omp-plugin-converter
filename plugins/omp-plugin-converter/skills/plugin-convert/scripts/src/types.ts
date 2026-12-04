export type SourceTransport = "local" | "github";

/** Canonical object guard for parsed JSON values (shared across modules). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deterministic path order (code-unit, not locale-dependent). Content
 * hashes and generation records must sort identically on every machine. */
export function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

import { homedir } from "node:os";
import { join, sep } from "node:path";

/** Serialize a local path for records: under the user home as `~/…`, else
 * the absolute path with posix separators. Keeps committed records
 * machine-independent (path audit, 2026-12-04). */
export function toHomeRelativePath(path: string): string {
  const norm = path.split(sep).join("/");
  const home = homedir().split(sep).join("/");
  if (norm === home) return "~/";
  if (norm.startsWith(home + "/")) {
    return "~/" + norm.slice(home.length + 1);
  }
  return norm;
}

/** Expand a `~/…` record path back to an absolute path; other forms
 * (URLs, absolute paths) pass through unchanged. */
export function expandHomePath(path: string): string {
  if (path === "~" || path === "~/") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export interface SourceRequest {
  kind: SourceTransport;
  /** Original input string as given by the user. */
  raw: string;
  owner?: string;
  repo?: string;
  /** Branch, tag or commit ref. Undefined = default branch. */
  ref?: string;
  /** Absolute path for local sources. */
  localPath?: string;
  /** Path inside the repository the source is scoped to. */
  subpath?: string;
}

export interface SnapshotFile {
  /** Posix path relative to the snapshot root. */
  path: string;
  size: number;
  sha256: string;
}

export interface SourceSnapshot {
  transport: SourceTransport;
  /** GitHub URL, or a local path in record form (absolute, or `~/…` when under the user home). */
  origin: string;
  ref?: string;
  /** Resolved commit SHA for GitHub sources. */
  commit?: string;
  subpath?: string;
  /** Content hash over the sorted (path, sha256) pairs. */
  contentHash: string;
  /** Temporary directory holding the extracted tree. */
  root: string;
  /** Files sorted by path. */
  files: SnapshotFile[];
  cleanup: () => Promise<void>;
}

/** Provenance record for a completed fetch (TASKS 2-1). */
export interface FetchRecord {
  source: string;
  transport: SourceTransport;
  origin: string;
  ref: string | null;
  commit: string | null;
  subpath: string | null;
  contentHash: string;
  fileCount: number;
  totalBytes: number;
  /** Placement path of the extracted tree (temporary directory). */
  snapshotRoot: string;
  fetchedAt: string;
}
