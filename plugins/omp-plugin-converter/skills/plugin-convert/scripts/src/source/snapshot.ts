import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { comparePaths, type SnapshotFile } from "../types.ts";

const IGNORED_NAMES: Record<string, true> = {
  ".git": true,
  node_modules: true,
  dist: true,
  coverage: true,
  ".DS_Store": true,
};

export function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

/** The caller must pass files sorted by path. */
export function computeContentHash(files: SnapshotFile[]): string {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file.path);
    hash.update("\0");
    hash.update(file.sha256);
    hash.update("\n");
  }
  return `sha256:${hash.digest("hex")}`;
}

export async function makeTempRoot(
  prefix = "omp-plugin-converter-",
): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function cleanupRoot(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}

/**
 * Copy a local directory into a temporary root and hash every regular file.
 * Reads each file once; keeps its permission bits. Symlinks and dependency
 * directories are skipped.
 */
export async function copyTree(
  source: string,
  root: string,
): Promise<SnapshotFile[]> {
  const files: SnapshotFile[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_NAMES[entry.name] || entry.isSymbolicLink()) continue;
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;

      const relativePath = toPosix(relative(source, absolute));
      const data = await readFile(absolute);
      const info = await stat(absolute);
      const target = join(root, ...relativePath.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data, { mode: info.mode & 0o777 });
      files.push({
        path: relativePath,
        size: data.byteLength,
        sha256: sha256(data),
      });
    }
  }

  await walk(source);
  files.sort((a, b) => comparePaths(a.path, b.path));
  return files;
}
