# Стенд ребейза Brave

Настоящие патчи Brave, перенесённые на новый Chromium. Это главная проверка sir на
обновлении upstream: что легло верно, что отказало, что легло не туда.

## Что лежит

| каталог | переход | случаев |
|---|---|---|
| `brave/cases` | 1 мажор: Chromium 155.0.8059.85 → 156.0.8078.48 (brave-core v1.97.60 → `master` `1be046a`) | 1139 |
| `brave/cases150` | 6 мажоров: Chromium 150.0.7871.186 → 156.0.8078.48 (brave-core v1.92.144 → `master` `1be046a`) | 754 |

В каждом случае `brave/<набор>/<id>/`:

| файл | что |
|---|---|
| `o` | файл Chromium старой версии |
| `on` | он же с патчем Brave — правка, которую переносят |
| `b` | файл Chromium 156 — новый upstream |
| `t` | как Brave перенёс патч сам — эталон |
| `m` | трёхстороннее слияние `git merge-file` (если есть) |
| `g` | `git apply` старого патча на `b` (если лёг) |

`manifest.json` набора — путь файла, исход эталона (`rebased`, `removed`), `git apply`,
слияние. В прогон идёт случай, где есть `o`, `on`, `b`, `t` и адаптер языка: 1549 из 1893.

`baseline.jsonl` — исход каждого случая на рабочем дереве 2026-11-13 (после плана лечений
посадки не туда): то, с чем сравнивать.

## Как гонять

В `npm test` стенд не входит: прогон — минуты.

```bash
npm run bench -- --case rebase-rv --label now --fresh
```

Исход по случаю: `right` (как у Brave), `wrong` (лёг, но не как у Brave), отказ по виду,
`nopatch` (`generate` не дал патча). Сравнить с опорным прогоном — положить его в
`rv/` и добавить `--against <метка>`:

```bash
mkdir -p test/upstream/stand/rv && cp test/upstream/stand/baseline.jsonl test/upstream/stand/rv/baseline.jsonl
```

```bash
npm run bench -- --case rebase-rv --label now --against baseline
```

Каждый смененный исход объясняется в `docs/06-upstream.md` (новая проблема или закрытие);
числа — запись в Г3 (`docs/BACKLOG.md`).

## Как собрать заново

`scripts/`: `fetch150.sh`, `fetch155.sh`, `fetch156.sh <путь>` качают файл Chromium по тегу
с зеркала GitHub; `prep.py WORK <старые patches> <старый src> <набор>` строит случаи. Нужны
клоны brave-core (`bc` — эталон, `old`, `old150`) в `WORK/brave/`. Скачивание теряет
файлы (`MISS`) — их качают ещё раз.
