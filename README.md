# omp-plugin-converter

Convert existing Agent Skills repositories into OMP plugins you can install from the marketplace. ([日本語](README.ja.md))

## Install

```bash
omp plugin marketplace add lact-lab/omp-plugin-converter
omp plugin install omp-plugin-converter@omp-plugin-converter
```

- Requires [bun](https://bun.sh).

## Usage

1. Start OMP.
2. Convert a source repository and register it in the marketplace. Run

   ```text
   /plugin-convert <github-url|owner/repo|local-path> [--out <dir>]
   ```

   For a test, convert nihongo:

   ```text
   /plugin-convert https://github.com/AnIT012/nihongo
   ```

   The converted plugin is registered in the marketplace automatically.
3. Install it from the marketplace:

   ```text
   /marketplace install nihongo@nihongo
   ```

   The installation is complete.
4. Restart OMP with `/restart` so it recognizes the new plugin and its skills.

## License

This project is released under the MIT License.
