# omp-plugin-forge

Convert Agent Skills repositories into installable OMP (Oh My Pi) plugins.

## Install (OMP marketplace)

```bash
omp plugin marketplace add https://github.com/lact-lab/omp-plugin-forge
omp plugin install omp-plugin-forge@omp-plugin-forge
```

- Requires [bun](https://bun.sh) on PATH — the bundled conversion CLI runs via `bun run`.
- After install, use `/forge <github-url|owner/repo|local-path> [--out <dir>]` to convert a source repository into an OMP plugin distribution (marketplace repo form). See the bundled `forge` skill for details.
- License: MIT (see `plugins/omp-plugin-forge/package.json`).

日本語: 既存の Agent Skills リポジトリを OMP の Marketplace で配布できる plugin 形式へ変換する CLI 同梱 plugin。`/forge` コマンドで変換 CLI を起動します(bun が必要)。
