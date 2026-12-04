---
name: plugin-convert
description: Convert an Agent Skills repository into an installable OMP plugin distribution. Use when the user wants to convert, package, update, or debug a skills repo conversion for OMP, or asks what the converter plugin does.
license: MIT
metadata:
  version: "0.1.3"
---

# plugin-convert — Agent Skills を OMP Plugin へ変換する

既存の Agent Skills リポジトリを解析し、OMP Marketplace で install・update・uninstall できる plugin 分布(marketplace repo 形)へ変換する CLI 同梱 plugin。

## 使い方

`/plugin-convert <source> [--out <dir>]` で変換 CLI を起動する(完了時に結果を通知する)。

- `<source>`: GitHub URL(`https://github.com/owner/repo`)・`owner/repo` 形式・ローカルパスのいずれか
- 出力: marketplace repo 形(`.omp-plugin/marketplace.json` + `plugins/<plugin>/`)+ `generation.json`。既定は omp の marketplace cache 配下 `<omp設定dir>/plugins/cache/marketplaces/<plugin>`(Windows は `C:\Users\<user>\.omp\plugins\cache\marketplaces\nihongo`、Linux/macOS は `~/.omp` または XDG 移行済みなら `$XDG_DATA_HOME/omp` — omp 本体と同じ規則でユーザー・OS 差異を自動解決)。`--out <dir>` で変更可。既定の出力先に git clone(git checkout)等が既にある場合は安全のため中断する
- 登録: 変換後に `omp plugin marketplace add <出力先>` まで自動実行し、`omp plugin install <plugin>@<marketplace>` で入る。自動登録を止める場合は `--no-register` を付ける。なお `omp plugin marketplace remove <plugin>` は同名の cache ディレクトリごと tree を削除する(omp の仕様)— 再変換は `/plugin-convert` 再実行
- 要件: [bun](https://bun.sh) が PATH 上に必要(CLI は TypeScript を `bun run` で実行)

CLI を直接使う場合(この plugin の実体は `skills/plugin-convert/scripts/src/cli.ts`):

```bash
bun run <plugin-dir>/skills/plugin-convert/scripts/src/cli.ts generate <source> [--out <dir>] [--no-register]
```

## 変換内容

1. 取得: GitHub zipball またはローカルパス(コード実行なし・120 秒の取得タイムアウト)
2. 解析: skills/ 直下 1 階層の SKILL.md 発見・README 解析・references/scripts/agents の分類・Lite/Full 等のモード推定(常用 skill と局所 skill の区別つき)
3. 生成: SKILL.md は原文のまま(skill dir 内のファイルは全件同梱)・package.json・marketplace catalog・モード定義・Pi Extension ランタイム(源に pi-extension/ があればそれを再利用)
4. 更新検知: 同一出力先への再実行は、源の commit と内容ハッシュが不変なら skip、変化があれば version を上げて再生成(`--owner` 指定時は源が不変でも再生成)
5. 登録: 生成後に `omp plugin marketplace add` で marketplace を登録する(`--no-register` でスキップ)。登録済みなら note を出すだけ

## 制約

- 出力は OMP 専用(Claude Code 互換は目標外)
- 源リポジトリは読み取り専用。生成物は出力先に分離される
- 同梱 CLI が依存パッケージを import する場合、源 repo の node_modules から plugin へ同梱される。GitHub 源(zipball)には node_modules が無いため warning が出る — 依存のある CLI を配布したい場合はローカル clone で bun install してからローカル源として変換する
- 大規模リポジトリは zipball 取得上限(50MB / 5000 files)を超えた場合、ローカル clone を使う
- 対話セッションへの反映は `/reload-plugins` または再起動が必要
