# omp-plugin-converter

既存の Agent Skills リポジトリを、OMP Marketplace からインストールできる plugin に変換します。([English](README.md))

## インストール

```bash
omp plugin marketplace add lact-lab/omp-plugin-converter
omp plugin install omp-plugin-converter@omp-plugin-converter
```

- [bun](https://bun.sh) が PATH 上に必要です。
- インストール後、OMP で `/plugin-convert <github-url|owner/repo|local-path> [--out <dir>]` を実行すると、ソースリポジトリを OMP plugin 配布形(marketplace repo 形式)へ変換します。

## ライセンス

MIT
