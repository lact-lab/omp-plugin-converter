# omp-plugin-converter

既存の Agent Skills リポジトリを、OMP Marketplace からインストールできる plugin に変換します。([English](README.md))

## インストール

```bash
omp plugin marketplace add lact-lab/omp-plugin-converter
omp plugin install omp-plugin-converter@omp-plugin-converter
```

- [bun](https://bun.sh) が必要です。

## 使い方

1. OMP を起動します。
2. スキルを使ってソースリポジトリを変換し、マーケットプレイスに追加します。

   ```text
   /plugin-convert <github-url|owner/repo|local-path> [--out <dir>]
   ```

   テストとして nihongo を入れる場合は:

   ```text
   /plugin-convert https://github.com/AnIT012/nihongo
   ```

   これで変換結果がマーケットプレイスに追加されます。
3. マーケットプレイスからインストールします。

   ```text
   /marketplace install nihongo@nihongo
   ```

   これでインストールが完了します。
4. `/restart` で OMP を再起動すると、新しいプラグイン・スキルが認識されます。

## ライセンス

このプロジェクトは MIT ライセンスで提供されます。
