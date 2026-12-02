# VENDOR-NOTICE — third-party runtime packages used by tools/mhgu

`tools/mhgu/vendor/` holds third-party npm packages unpacked locally so the audio tools can decode Opus without a
network install. The tree is **not** tracked by git and must never be pushed (AGENTS §7b: the public repo carries our
own work only); `tools/mhgu/vendor/` is in `.gitignore` and the 101 files that were briefly tracked were removed from
the index on 2026-11-03.

| package | version | licence | upstream |
|---|---|---|---|
| `opus-decoder` | 0.7.12 | MIT | https://github.com/eshaz/wasm-audio-decoders |
| `@wasm-audio-decoders/common` | 9.0.7 | MIT | https://github.com/eshaz/wasm-audio-decoders |
| `ogg-opus-decoder`, `codec-parser`, `simple-yenc`, `@eshaz/*` (transitive) | as installed | MIT | same project / npm |

Redistribution terms: MIT, so a copy is permitted with the licence text and copyright notice retained; the packages ship
their own `LICENSE`/`package.json` in place. We keep them out of the repository anyway, because the repository is for our
own work and the packages are reproducible with `npm i opus-decoder ogg-opus-decoder`.

Reprovision (only when an audio tool reports a missing module):

```
cd tools/mhgu
npm i --no-save opus-decoder ogg-opus-decoder
```

**History note (corrected 2026-12-02).** `tools/mhgu/vendor/` is **absent from the current `HEAD` tree**
(`git ls-tree -r origin/master -- tools/mhgu/vendor` is empty; removed from the index in `cf03eeb` and listed in
`.gitignore`). However, earlier commits `f16e75f`…`cf03eeb` (containing those 101 MIT files) **were pushed to public
`origin/master` on 2026-11-04** and remain reachable in published git history (verified in
`docs/reports/repo-review-mhgu.md` F1; an older 2026-11-03 draft of this notice incorrectly stated they were unpushed).
Because all packages are MIT-licensed with their own license notices intact, this is not a license violation; if full
removal from public history is desired, back up with `git bundle` first and run
`git filter-repo --path tools/mhgu/vendor --invert-paths` followed by a force-push. Otherwise, retain this attribution
notice alongside the repo.
