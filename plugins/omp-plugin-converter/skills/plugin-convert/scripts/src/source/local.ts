import { stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { SourceError } from "../errors.ts";
import { toHomeRelativePath, type SourceRequest, type SourceSnapshot } from "../types.ts";
import {
  cleanupRoot,
  computeContentHash,
  copyTree,
  makeTempRoot,
} from "./snapshot.ts";

const run = promisify(execFile);

/** A local git repo carries a HEAD commit — the identity anchor for update
 * detection (TASKS 5-1). Non-git dirs return null and fall back to the
 * content hash comparison. */
async function headCommit(source: string): Promise<string | undefined> {
  const gitDir = await stat(join(source, ".git")).catch(() => undefined);
  if (!gitDir) return undefined;
  const head = await run("git", ["-C", source, "rev-parse", "HEAD"], {
    timeout: 10_000,
  }).catch(() => null);
  const sha = head?.stdout.trim();
  return sha || undefined;
}

export async function resolveLocalSnapshot(
  request: SourceRequest,
): Promise<SourceSnapshot> {
  const source = resolve(request.localPath ?? request.raw);
  const info = await stat(source).catch(() => undefined);
  if (!info || !info.isDirectory()) {
    throw new SourceError(`local source is not a directory: ${source}`);
  }

  const root = await makeTempRoot();
  try {
    const files = await copyTree(source, root);
    return {
      transport: "local",
      // Record form: `~/…` keeps committed records machine-independent;
      // reading still uses the resolved `source` above.
      origin: toHomeRelativePath(source),
      subpath: request.subpath,
      contentHash: computeContentHash(files),
      commit: await headCommit(source),
      root,
      files,
      cleanup: () => cleanupRoot(root),
    };
  } catch (error) {
    await cleanupRoot(root);
    throw error;
  }
}
