import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { unzipSync } from "fflate";
import { SourceError } from "../errors.ts";
import {
  comparePaths,
  type SnapshotFile,
  type SourceRequest,
  type SourceSnapshot,
} from "../types.ts";
import {
  cleanupRoot,
  computeContentHash,
  makeTempRoot,
  sha256,
} from "./snapshot.ts";

const API = "https://api.github.com";
const CODELOAD = "https://codeload.github.com";

const ARCHIVE_LIMITS = {
  maxDownload: 50 * 1024 * 1024,
  maxFiles: 5000,
  maxTotal: 100 * 1024 * 1024,
} as const;

function assertArchiveBudget(
  files: number,
  total: number,
  compressed = 0,
): void {
  if (compressed > ARCHIVE_LIMITS.maxDownload) {
    throw new SourceError(
      `GitHub archive exceeds ${ARCHIVE_LIMITS.maxDownload} bytes`,
    );
  }
  if (files > ARCHIVE_LIMITS.maxFiles) {
    throw new SourceError(`archive exceeds ${ARCHIVE_LIMITS.maxFiles} files`);
  }
  if (total > ARCHIVE_LIMITS.maxTotal) {
    throw new SourceError(`archive exceeds ${ARCHIVE_LIMITS.maxTotal} bytes`);
  }
}

const HEADERS = {
  "User-Agent": "omp-plugin-converter",
  Accept: "application/vnd.github+json",
};

/** Whole-fetch hang guard (120s covers a max-size archive on a slow link).
 * A bandwidth limit, not a deadline: a stalled connection aborts instead of
 * hanging the CLI forever. */
const FETCH_TIMEOUT_MS = 120_000;

async function fetchChecked(url: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: HEADERS,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new SourceError(
        `GitHub request timed out after ${FETCH_TIMEOUT_MS / 1000}s: ${url}`,
      );
    }
    throw error;
  }
  if (!response.ok) {
    throw new SourceError(
      `GitHub request failed (${response.status}) for ${url}`,
    );
  }
  return response;
}

/**
 * Resolve a GitHub repository to an immutable temporary snapshot.
 * The commit SHA is resolved first, then the archive is fetched at that SHA.
 * No code from the repository is executed.
 */
export async function resolveGitHubSnapshot(
  request: SourceRequest,
): Promise<SourceSnapshot> {
  const { owner, repo } = request;
  if (!owner || !repo) {
    throw new SourceError("GitHub source requires owner and repo");
  }

  const commit = await resolveCommit(owner, repo, request.ref);
  const zipUrl = `${CODELOAD}/${owner}/${repo}/zip/${commit}`;
  const zipResponse = await fetchChecked(zipUrl);
  const declaredLength = Number(
    zipResponse.headers.get("content-length") ?? "",
  );
  if (Number.isFinite(declaredLength)) {
    assertArchiveBudget(0, 0, declaredLength);
  }
  const zipBytes = new Uint8Array(await zipResponse.arrayBuffer());
  assertArchiveBudget(0, 0, zipBytes.byteLength);

  let entries: Record<string, Uint8Array>;
  let declaredFiles = 0;
  let declaredTotal = 0;
  try {
    entries = unzipSync(zipBytes, {
      filter: (file) => {
        if (file.name.endsWith("/")) return false;
        const relativePath = stripTopLevelDirectory(file.name);
        if (!relativePath) return false;
        assertSafeRelativePath(relativePath);
        declaredFiles += 1;
        declaredTotal += file.originalSize;
        assertArchiveBudget(declaredFiles, declaredTotal);
        return true;
      },
    });
  } catch (error) {
    if (error instanceof SourceError) throw error;
    throw new SourceError(
      `failed to unzip GitHub archive: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const root = await makeTempRoot();
  try {
    const files: SnapshotFile[] = [];
    let total = 0;

    for (const [entryName, data] of Object.entries(entries)) {
      if (entryName.endsWith("/")) continue;
      const relativePath = stripTopLevelDirectory(entryName);
      if (!relativePath) continue;
      assertSafeRelativePath(relativePath);

      total += data.byteLength;
      if (total > ARCHIVE_LIMITS.maxTotal) {
        assertArchiveBudget(files.length + 1, total);
      }

      const target = join(root, ...relativePath.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data);
      files.push({
        path: relativePath,
        size: data.byteLength,
        sha256: sha256(data),
      });
    }

    if (files.length === 0) {
      throw new SourceError("GitHub archive contained no files");
    }
    files.sort((a, b) => comparePaths(a.path, b.path));

    return {
      transport: "github",
      origin: `https://github.com/${owner}/${repo}`,
      ref: request.ref,
      commit,
      subpath: request.subpath,
      contentHash: computeContentHash(files),
      root,
      files,
      cleanup: () => cleanupRoot(root),
    };
  } catch (error) {
    await cleanupRoot(root);
    throw error;
  }
}

async function resolveCommit(
  owner: string,
  repo: string,
  ref: string | undefined,
): Promise<string> {
  const url = ref
    ? `${API}/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`
    : `${API}/repos/${owner}/${repo}/commits?per_page=1`;
  const response = await fetchChecked(url);
  const json = (await response.json()) as unknown;
  const candidate = Array.isArray(json) ? json[0] : json;
  const sha =
    typeof candidate === "object" &&
    candidate !== null &&
    "sha" in candidate &&
    typeof candidate.sha === "string"
      ? candidate.sha
      : undefined;

  if (!sha) {
    throw new SourceError(`cannot resolve commit for ${owner}/${repo}`);
  }
  return sha;
}

/** Zip entries are `<repo>-<sha>/<path>`; strip the archive top dir.
 * Entries with no directory are skipped (undefined). */
export function stripTopLevelDirectory(entryName: string): string | undefined {
  const normalized = entryName.replace(/\\/g, "/");
  const slash = normalized.indexOf("/");
  if (slash === -1) return undefined;
  return normalized.slice(slash + 1);
}

/** Reject absolute paths, Windows drive letters, backslashes, and any
 * empty/`.`/`..` segment (zip-slip protection). */
export function assertSafeRelativePath(path: string): void {
  if (
    path.length === 0 ||
    path.startsWith("/") ||
    /^[A-Za-z]:/.test(path) ||
    path.includes("\\")
  ) {
    throw new SourceError(`unsafe archive path: ${path}`);
  }
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new SourceError(`unsafe archive path: ${path}`);
  }
}
