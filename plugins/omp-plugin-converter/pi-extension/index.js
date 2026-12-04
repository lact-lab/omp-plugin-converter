// converter plugin entry — /plugin-convert slash command that launches the bundled CLI.
// Hand-written source extension (TASKS 6-3 / D-2): the generator byte-copies
// this file when the source repo ships a pi-extension/, and declares it via
// package.json#omp.extensions. Node builtins only — no external deps.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = dirname(here);
const cliPath = join(pluginRoot, "skills", "plugin-convert", "scripts", "src", "cli.ts");
const USAGE =
  "usage: /plugin-convert <github-url|owner/repo|local-path> [--out <dir>] (requires bun)";
// Ghost text shown after "/plugin-convert " — the <...> placeholder form matches
// omp's convention, so Enter treats it as a hint (inserts nothing), not an argument.
const ARG_HINT = "<github-url|owner/repo|local-path> [--out <dir>]";

/** Split the raw command text into argv, keeping double-quoted segments
 * (paths with spaces) whole. Throws on an unbalanced quote — a raw quote
 * passed through would end up inside a path. Exported for tests. */
export function splitCommandArgs(text) {
  const s = String(text || "");
  if ((s.match(/"/g) ?? []).length % 2 === 1) {
    throw new Error("unbalanced double quote in arguments");
  }
  return [...s.matchAll(/"([^"]*)"|(\S+)/g)]
    .map((match) => match[1] ?? match[2] ?? "")
    .filter((arg) => arg !== "");
}

export default function converterExtension(pi) {
  // One conversion at a time: two bun processes writing the same outDir can
  // tear generation.json, which the next run's update detection reads.
  let running = false;

  pi.registerCommand("plugin-convert", {
    description:
      "Convert an Agent Skills repo (GitHub URL, owner/repo, or local path) into an OMP plugin distribution. Args: <source> [--out <dir>]. Requires bun.",
    getArgumentCompletions: (prefix) => {
      // omp shows the selected item's hint as dim ghost text at the line end
      // (same mechanism as /plugin's subcommand list). Only until the user
      // starts typing the real argument, then the popup closes.
      if (String(prefix ?? "").trim().length > 0) return null;
      return [
        {
          value: "",
          label: ARG_HINT,
          hint: ARG_HINT,
          description: "Source repo to convert",
        },
      ];
    },
    handler: async (args, ctx) => {
      const text = String(args || "").trim();
      if (!text) {
        if (ctx?.ui?.notify) ctx.ui.notify(USAGE, "info");
        return;
      }
      if (running) {
        if (ctx?.ui?.notify) {
          ctx.ui.notify(
            "converter: a conversion is already running — wait for its notification.",
            "warning",
          );
        }
        return;
      }
      let cliArgs;
      try {
        cliArgs = splitCommandArgs(text);
      } catch (error) {
        if (ctx?.ui?.notify) {
          ctx.ui.notify(
            "converter: " +
              (error instanceof Error ? error.message : String(error)) +
              " — " + USAGE,
            "error",
          );
        }
        return;
      }
      running = true;
      // Fire and forget: a conversion can run for minutes, so the handler
      // must return immediately. The child process reports via notify on
      // exit; the status bar shows progress in the meantime.
      const child = spawn(
        "bun",
        ["run", cliPath, "generate", ...cliArgs],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let tail = "";
      const collect = (chunk) => {
        tail = (tail + chunk.toString()).slice(-8000);
      };
      child.stdout?.on("data", collect);
      child.stderr?.on("data", collect);
      if (ctx?.ui?.setStatus) ctx.ui.setStatus("converter", "● converter: converting");
      child.on("error", (error) => {
        running = false;
        if (ctx?.ui?.setStatus) ctx.ui.setStatus("converter", undefined);
        if (ctx?.ui?.notify) {
          ctx.ui.notify(
            "converter: failed to start bun (" +
              (error && error.message ? error.message : String(error)) +
              "). Make sure bun is installed (https://bun.sh) and on the PATH of the app that launched OMP.",
            "error",
          );
        }
      });
      child.on("close", (code) => {
        running = false;
        if (ctx?.ui?.setStatus) ctx.ui.setStatus("converter", undefined);
        if (!ctx?.ui?.notify) return;
        const lines = tail.split(/\r?\n/).filter((line) => line.trim() !== "");
        const written = lines.find((line) =>
          /^(marketplace written|up to date):/.test(line),
        );
        const tailText = lines.slice(-2).join(" — ");
        if (code === 0) {
          ctx.ui.notify(
            "converter: done" + (written ? " (" + written.trim() + ")" : ""),
            "info",
          );
        } else {
          ctx.ui.notify(
            "converter: failed (exit " + code + ")" +
              (tailText ? " — " + tailText : ""),
            "error",
          );
        }
      });
    },
  });
}
