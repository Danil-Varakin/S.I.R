# tree-sitter-objcpp

The Objective-C++ grammar of sir (`.mm`, `src/lang/objcpp/index.ts`). It is not on npm, so
the build is kept here, in git, and `scripts/fetch-grammars.ts` copies it into `grammars/`
like every other pinned grammar; the pin is its sha256.

| | |
|---|---|
| source | https://github.com/VladimirMakaev/tree-sitter-objcpp, commit `eeef22e` (2026-04-09), version `0.1.0` |
| license | MIT |
| what it is | `tree-sitter-cpp` 0.23.4 extended with Objective-C; ABI 15 |
| built with | `tree-sitter-cli` 0.25.10 and `emscripten` 7.0.0 from the committed `src/parser.c` (`grammar.js` is not run): `tree-sitter build --wasm` |
| file | `tree-sitter-objcpp.wasm`, 12 366 355 bytes |
| sha256 | `6d011c839f6fea47b55202bb64de3727193b23e67a8307f66325e22450c3b6dd` |

`tree-sitter-cli` 0.26 builds with wasi-sdk and does not build this grammar (no `stdlib.h`).

A new build is a new pin (VERSIONING F3): the apply goldens run through the package and
through every `sir-apply` binary, and a changed outcome makes the change breaking.
