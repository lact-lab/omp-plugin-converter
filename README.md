# omp-plugin-converter

Convert existing Agent Skills repositories into OMP plugins you can install from the marketplace. ([日本語](README.ja.md))

## Install

```bash
omp plugin marketplace add lact-lab/omp-plugin-converter
omp plugin install omp-plugin-converter@omp-plugin-converter
```

- Requires [bun](https://bun.sh) on PATH.
- After install, run `/plugin-convert <github-url|owner/repo|local-path> [--out <dir>]` in OMP to convert a source repository into an OMP plugin distribution (marketplace repo form).

## License

MIT
