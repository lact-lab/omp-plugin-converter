/** omp's own directory resolution, replicated for converter.
 *
 * omp does not expose an "ask me for my dirs" API, so converter mirrors the
 * Observed rules of `@oh-my-pi/pi-utils/src/dirs.ts` (omp 19.4.3 — Knowledge:
 * Findings/omp-marketplace-spec.md, "Observed = implementation detail; omp
 * updates may change it"):
 *
 * - config dir name: `PI_CONFIG_DIR` override, `.omp` default
 * - profile root: `OMP_PROFILE` (canonical) else `PI_PROFILE` (legacy) →
 *   `<configRoot>/profiles/<name>`; empty `OMP_PROFILE` explicitly selects
 *   the default profile (bypasses PI_PROFILE); invalid values fall back to
 *   the default profile (omp's module-load resolution does the same)
 * - XDG: Linux/macOS only, only when `$XDG_DATA_HOME/omp` exists (the
 *   migration target of `omp config init-xdg`), and only when the agent dir
 *   is the default one (`PI_CODING_AGENT_DIR` override disables it, unless
 *   the env value is a profile-derived path inherited from a parent omp)
 *
 * Path shapes (all under the resolved data root = configRoot or XDG app
 * root): plugins at `<data>/plugins`, marketplace cache at
 * `<data>/plugins/cache/marketplaces`, registry at `<data>/marketplaces.json`.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface OmpDirsOptions {
  /** Base home override (tests). Production callers omit it. */
  home?: string;
  /** Platform override (tests): XDG is honored on linux/darwin only. */
  platform?: NodeJS.Platform;
}

/** omp's profile name rule (dirs.ts normalizeProfileName), safe variant:
 * an invalid value degrades to the default profile instead of throwing. */
function normalizeProfile(profile: string | undefined): string | undefined {
  const trimmed = profile?.trim();
  if (!trimmed || trimmed === "default") return undefined;
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.endsWith(".") ||
    !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(trimmed) ||
    /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

/** omp's config dir name: `PI_CONFIG_DIR` override, ".omp" default. */
function ompConfigDirName(): string {
  return process.env.PI_CONFIG_DIR || ".omp";
}

/** Active omp profile: `OMP_PROFILE` (canonical) else `PI_PROFILE`. */
function ompProfile(): string | undefined {
  return normalizeProfile(
    process.env.OMP_PROFILE !== undefined
      ? process.env.OMP_PROFILE
      : process.env.PI_PROFILE,
  );
}

/** `PI_CODING_AGENT_DIR` counts as an agent-dir override (which disables
 * omp's XDG choice) unless the value is a profile-derived agent dir
 * inherited from a parent omp process (dirs.ts resolvePreProfileAgentDir:
 * `PI_PROFILE=legacy` + explicit default `OMP_PROFILE` bypass). */
function agentDirOverrideActive(home: string): boolean {
  const env = process.env.PI_CODING_AGENT_DIR;
  if (!env) return false;
  const piProfile = normalizeProfile(process.env.PI_PROFILE);
  if (piProfile && env === join(home, ompConfigDirName(), "profiles", piProfile, "agent")) {
    return false;
  }
  return true;
}

/** Resolve omp's plugins directory (`~/.omp/plugins` and its XDG/profile
 * equivalents — the root of all omp plugin state). */
export function ompPluginsDir(options: OmpDirsOptions = {}): string {
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const configName = ompConfigDirName();
  const profile = ompProfile();
  const configRoot = profile
    ? join(home, configName, "profiles", profile)
    : join(home, configName);
  let dataRoot = configRoot;
  const xdgPlatform = platform === "linux" || platform === "darwin";
  const agentOverridden = profile ? false : agentDirOverrideActive(home);
  if (xdgPlatform && !agentOverridden) {
    const xdgData = process.env.XDG_DATA_HOME;
    if (xdgData) {
      const appRoot = join(xdgData, "omp");
      const target = profile
        ? join(appRoot, "profiles", profile)
        : appRoot;
      // omp adopts the XDG tree only once it exists on disk.
      if (existsSync(target)) dataRoot = target;
    }
  }
  return join(dataRoot, "plugins");
}

/** omp's marketplace cache (`<plugins>/cache/marketplaces`) — one directory
 * per git marketplace clone, named by catalog name. Converter's default
 * conversion output lives here too, as `<plugin>/<tree>`. */
export function ompMarketplacesCacheDir(options: OmpDirsOptions = {}): string {
  return join(ompPluginsDir(options), "cache", "marketplaces");
}

/** omp's marketplaces registry (`~/.omp/marketplaces.json` or the XDG
 * equivalent, falling back to the pre-XDG file until omp migrates it). */
export function ompMarketplacesRegistryPath(options: OmpDirsOptions = {}): string {
  const home = options.home ?? homedir();
  const configRoot = join(home, ompConfigDirName());
  const registry = join(dirname(ompPluginsDir(options)), "marketplaces.json");
  if (dirname(registry) === configRoot || existsSync(registry)) return registry;
  const legacy = join(configRoot, "marketplaces.json");
  return existsSync(legacy) ? legacy : registry;
}
