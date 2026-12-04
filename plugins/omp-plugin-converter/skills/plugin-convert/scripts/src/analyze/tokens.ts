/** Shared text token extraction for README and SKILL.md analysis. */

const FILE_TOKEN_PATTERN =
  /[A-Za-z0-9_.\-/]+\.(?:md|py|json|ya?ml|txt|sh|toml|zip)/g;
const DIR_TOKEN_PATTERN = /`([A-Za-z0-9_.\-]+\/)+`/g;

/** File-like and backticked dir-like tokens in text, normalized:
 * leading `~/` and `/` stripped, URL fragments dropped. */
export function fileTokens(text: string): string[] {
  const files = [...text.matchAll(FILE_TOKEN_PATTERN)]
    .map((match) => match[0].replace(/^(~\/)?\//, ""))
    .filter((token) => !token.startsWith("//"));
  const dirs = [...text.matchAll(DIR_TOKEN_PATTERN)].map((match) =>
    match[0].replace(/`/g, ""),
  );
  return [...files, ...dirs];
}

export function cleanLabel(cell: string): string {
  return cell
    .replace(/\*\*/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim();
}

export function splitTableRows(block: string[]): string[][] {
  return block.map((line) => {
    const cells = line.split("|").map((cell) => cell.trim());
    if (cells.length > 0 && cells[0] === "") cells.shift();
    if (cells.length > 0 && cells[cells.length - 1] === "") cells.pop();
    return cells;
  });
}

export function isSeparatorRow(cells: string[]): boolean {
  return (
    cells.length > 0 &&
    cells.every((cell) => /^:?-{2,}:?$/.test(cell) || cell === "")
  );
}
