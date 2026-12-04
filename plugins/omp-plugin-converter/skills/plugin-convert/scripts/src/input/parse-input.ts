import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { InputParseError } from "../errors.ts";
import { expandHomePath, type SourceRequest } from "../types.ts";

// Query (?…) and fragment (#…) parts of a pasted URL are ignored; Windows
// paths cannot contain "?" and are matched later by the local check.
const GITHUB_HTTPS =
  /^https?:\/\/github\.com\/(?<owner>[^/?#\s]+)\/(?<repo>[^/?#\s]+?)(?:\.git)?(?<rest>\/[^?#]*)?(?:\?[^#]*)?(?:#.*)?$/;
const OWNER_REPO = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9._-]+)$/;

/**
 * Parse a source input string into a SourceRequest.
 * Supported: GitHub URL (optionally /tree/<ref>/<subpath>), "owner/repo"
 * shorthand, and an existing local directory path. An existing local path
 * always wins over the owner/repo shorthand.
 */
export function parseSourceInput(raw: string): SourceRequest {
  const input = raw.trim();
  if (input.length === 0) throw new InputParseError("empty source input");

  const https = GITHUB_HTTPS.exec(input);
  if (https && https.groups) {
    const { owner, repo, rest } = https.groups;
    if (!owner || !repo) throw new InputParseError(`invalid GitHub URL: ${input}`);
    let ref: string | undefined;
    let subpath: string | undefined;
    if (rest && rest !== "/") {
      const restParts = rest.replace(/^\//, "").split("/");
      if (restParts[0] === "tree" && restParts.length >= 2) {
        ref = restParts[1];
        if (restParts.length > 2) subpath = restParts.slice(2).join("/");
      } else {
        throw new InputParseError(`unsupported GitHub URL path: ${input}`);
      }
    }
    return { kind: "github", raw: input, owner, repo, ref, subpath };
  }

  // `~` is not expanded by node (nor by every Windows shell): expand an
  // explicit home-relative path before the existence check.
  const localCandidate = expandHomePath(input);
  if (existsSync(localCandidate)) {
    return { kind: "local", raw: input, localPath: resolve(localCandidate) };
  }

  const shorthand = OWNER_REPO.exec(input);
  if (shorthand) {
    const owner = shorthand[1];
    const repo = shorthand[2];
    if (!owner || !repo) {
      throw new InputParseError(`invalid owner/repo: ${input}`);
    }
    return { kind: "github", raw: input, owner, repo };
  }

  throw new InputParseError(`cannot interpret source input: ${input}`);
}
