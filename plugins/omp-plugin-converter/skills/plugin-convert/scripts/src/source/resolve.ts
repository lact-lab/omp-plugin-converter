import { SourceError } from "../errors.ts";
import type { SourceRequest, SourceSnapshot } from "../types.ts";
import { resolveGitHubSnapshot } from "./github.ts";
import { resolveLocalSnapshot } from "./local.ts";

export async function resolveSource(
  request: SourceRequest,
): Promise<SourceSnapshot> {
  switch (request.kind) {
    case "local":
      return resolveLocalSnapshot(request);
    case "github":
      return resolveGitHubSnapshot(request);
    default:
      throw new SourceError(
        `unsupported transport: ${String((request as SourceRequest).kind)}`,
      );
  }
}
