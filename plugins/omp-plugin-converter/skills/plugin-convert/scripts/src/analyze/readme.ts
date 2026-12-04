import {
  cleanLabel,
  fileTokens,
  isSeparatorRow,
  splitTableRows,
} from "./tokens.ts";

/**
 * README usage analysis (TASKS 2-3).
 * Extracts usage instructions, mode-like labeled rows (files + usage
 * situations), slash commands and file references. Pure text analysis;
 * the caller decides which labels are actual modes (TASKS 2-6).
 */

export interface ReadmeModeRow {
  label: string;
  /** File/dir tokens referenced by this row (backticked or linked paths). */
  files: string[];
  /** Table attribute cells as key/value pairs (transposed tables). */
  attributes: { key: string; value: string }[];
  usage: string;
  source: "table-row" | "table-column" | "bullet";
  heading: string;
  evidence: string;
}

export interface ReadmeUsage {
  headings: string[];
  modeRows: ReadmeModeRow[];
  slashCommands: { command: string; arg: string | null }[];
  installSnippets: { heading: string; lang: string; content: string }[];
  fileRefs: string[];
}

const SLASH_COMMAND =
  /(?:^|[^A-Za-z0-9_.\-/<])\/([a-z][a-z0-9_-]+)(?:[ \t]+([a-z][a-z0-9_-]+))?(?![\w.\-/])/g;
const USAGE_KEY = /場面|用途|when|use|usage|適用|シーン/i;

export function analyzeReadme(content: string): ReadmeUsage {
  const lines = content.split(/\r?\n/);
  const headings: string[] = [];
  const modeRows: ReadmeModeRow[] = [];
  const installSnippets: ReadmeUsage["installSnippets"] = [];

  let heading = "";
  let inFence = false;
  let fenceLang = "";
  let fenceContent: string[] = [];
  let tableBuffer: string[] = [];
  let tableStartLine = 0;

  const flushTable = (): void => {
    if (tableBuffer.length === 0) return;
    const rows = splitTableRows(tableBuffer);
    if (rows.length >= 2) {
      modeRows.push(...modeRowsFromTable(rows, heading, tableStartLine));
    }
    tableBuffer = [];
  };

  const flushFence = (): void => {
    if (!inFence) return;
    const lang = fenceLang.trim();
    if (/^(bash|sh|shell|console|powershell|bat|cmd|zsh|fish)$/i.test(lang)) {
      installSnippets.push({
        heading,
        lang,
        content: fenceContent.join("\n"),
      });
    }
    inFence = false;
    fenceContent = [];
  };

  lines.forEach((line, index) => {
    const fenceMatch = /^\s*(```|~~~)\s*(.*)$/.exec(line);
    if (fenceMatch) {
      if (inFence) {
        flushFence();
      } else {
        flushTable();
        inFence = true;
        fenceLang = fenceMatch[2] ?? "";
      }
      return;
    }
    if (inFence) {
      fenceContent.push(line);
      return;
    }

    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (headingMatch) {
      flushTable();
      heading = (headingMatch[2] ?? "").trim();
      headings.push(heading);
      return;
    }

    if (/^\s*\|.*\|\s*$/.test(line)) {
      if (tableBuffer.length === 0) tableStartLine = index + 1;
      tableBuffer.push(line.trim());
      return;
    }
    flushTable();

    const bulletMatch = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bulletMatch) {
      const row = modeRowFromBullet(bulletMatch[1] ?? "", heading, index + 1);
      if (row) modeRows.push(row);
    }
  });
  flushFence();
  flushTable();

  const slashCommands = collectSlashCommands(content);
  const fileRefs = [...new Set(fileTokens(content))].sort();

  return { headings, modeRows, slashCommands, installSnippets, fileRefs };
}

function modeRowsFromTable(
  rows: string[][],
  heading: string,
  startLine: number,
): ReadmeModeRow[] {
  const [header = [], ...dataRows] = rows;
  if (isSeparatorRow(header)) return [];

  const result: ReadmeModeRow[] = [];
  const labelCells = header.slice(1);
  // Transposed tables (attributes in rows, mode labels in columns) start
  // with an empty corner cell: `| | Lite | Full |`.
  const transposed =
    (header[0] ?? "") === "" &&
    labelCells.length >= 2 &&
    dataRows.some(
      (row) =>
        row.length > 1 &&
        row.slice(1).some((cell) => fileTokens(cell).length > 0),
    );

  if (transposed) {
    for (let column = 1; column < header.length; column += 1) {
      const label = cleanLabel(header[column] ?? "");
      if (!label) continue;
      const files: string[] = [];
      const attributes: { key: string; value: string }[] = [];
      for (const row of dataRows) {
        if (isSeparatorRow(row)) continue;
        const cell = row[column] ?? "";
        files.push(...fileTokens(cell));
        if (row[0] !== undefined && cell !== "") {
          attributes.push({ key: cleanLabel(row[0]), value: cell });
        }
      }
      if (files.length === 0) continue;
      result.push({
        label,
        files: [...new Set(files)],
        attributes,
        usage:
          attributes.find((attribute) => USAGE_KEY.test(attribute.key))?.value ??
          attributes[0]?.value ??
          "",
        source: "table-column",
        heading,
        evidence: `table@line${startLine} col:${label}`,
      });
    }
    return result;
  }

  for (const row of dataRows) {
    if (isSeparatorRow(row)) continue;
    // Skip CLI usage tables (`tool sub [--flags]` in the label column).
    if (/^`[^`]*--[^`]*`$/.test(row[0] ?? "")) continue;
    const rest = row.slice(1);
    const files = fileTokens(rest.join(" "));
    if (files.length === 0) continue;
    const label = cleanLabel(row[0] ?? "");
    if (!label) continue;
    const attributes = header
      .slice(1)
      .map((key, index) => ({ key: cleanLabel(key), value: rest[index] ?? "" }))
      .filter((attribute) => attribute.value !== "");
    result.push({
      label,
      files: [...new Set(files)],
      attributes,
      usage: attributes.find((a) => USAGE_KEY.test(a.key))?.value ?? "",
      source: "table-row",
      heading,
      evidence: `table@line${startLine} row:${label}`,
    });
  }
  return result;
}

function modeRowFromBullet(
  text: string,
  heading: string,
  line: number,
): ReadmeModeRow | null {
  const files = fileTokens(text);
  if (files.length === 0) return null;
  const bold = /^\*\*(.+?)\*\*/.exec(text);
  if (!bold) return null;
  const labelRaw = bold[1] ?? "";
  const parenMatch = /（([^）]*)）|\(([^)]*)\)/.exec(labelRaw);
  const paren = parenMatch?.[1] ?? parenMatch?.[2] ?? null;
  const label = cleanLabel(
    labelRaw.replace(/（[^）]*）|\([^)]*\)/g, "").trim(),
  );
  if (!label) return null;
  const tail = text.slice((bold[0] ?? "").length).replace(/^[：:、\s]+/, "");
  const tailUsage = /^([^（(（]*)/.exec(tail)?.[1] ?? "";
  return {
    label,
    files: [...new Set(files)],
    attributes: [],
    usage: paren ?? cleanLabel(tailUsage),
    source: "bullet",
    heading,
    evidence: `bullet@line${line}`,
  };
}

function collectSlashCommands(content: string): ReadmeUsage["slashCommands"] {
  const seen = new Set<string>();
  const result: ReadmeUsage["slashCommands"] = [];
  for (const match of content.matchAll(SLASH_COMMAND)) {
    const command = match[1];
    const arg = match[2] ?? null;
    if (!command) continue;
    const key = `${command}\0${arg ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ command, arg });
  }
  return result;
}
