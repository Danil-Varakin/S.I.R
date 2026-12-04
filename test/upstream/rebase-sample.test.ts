// The Brave rebase stand (test/upstream/stand/README.md), one case for every language ×
// outcome × jump (1 major — `cases`, 6 majors — `cases150`): the outcome of each is pinned to
// `stand/baseline.jsonl`. A changed outcome is a finding: docs/06-upstream.md, then a new
// baseline. The whole stand — `npm run test:stand`.
//
// Left out: cases/947, `no-patch` by the time budget of `generate` (20 s).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { judge, readRows, STAND, standCase, type Outcome } from './stand/judge.ts';

const BASELINE = readRows(join(STAND, 'baseline.jsonl'));

const SAMPLE: [string, Outcome][] = [
  ['cases/1008', 'right'], // idl
  ['cases/1051', 'right'], // json5
  ['cases/1076', 'right'], // rust
  ['cases/1105', 'right'], // json
  ['cases/1106', 'right'], // python
  ['cases/157', 'wrong'], // cpp
  ['cases/203', 'right'], // cpp
  ['cases/237', 'wrong'], // typescript
  ['cases/258', 'right'], // css
  ['cases/267', 'right'], // typescript
  ['cases/37', 'right'], // text
  ['cases/56', 'no-patch'], // xml
  ['cases/571', 'right'], // shell
  ['cases/580', 'wrong'], // python
  ['cases/636', 'right'], // xml
  ['cases/664', 'right'], // mojom
  ['cases/680', 'right'], // proto
  ['cases/72', 'refused'], // java
  ['cases/764', 'right'], // yaml
  ['cases/783', 'right'], // html
  ['cases/80', 'wrong'], // java
  ['cases/844', 'refused'], // cpp
  ['cases/86', 'right'], // java
  ['cases/9', 'ambiguous'], // cpp
  ['cases/916', 'refused'], // objcpp
  ['cases/918', 'wrong'], // objcpp
  ['cases/929', 'right'], // objcpp
  ['cases/972', 'wrong'], // json5
  ['cases150/135', 'refused'], // typescript
  ['cases150/136', 'right'], // html
  ['cases150/140', 'refused'], // html
  ['cases150/154', 'wrong'], // typescript
  ['cases150/159', 'right'], // css
  ['cases150/165', 'right'], // typescript
  ['cases150/210', 'wrong'], // cpp
  ['cases150/23', 'right'], // text
  ['cases150/242', 'right'], // cpp
  ['cases150/304', 'refused'], // cpp
  ['cases150/350', 'right'], // shell
  ['cases150/356', 'wrong'], // python
  ['cases150/36', 'no-patch'], // xml
  ['cases150/37', 'refused'], // xml
  ['cases150/384', 'wrong'], // shell
  ['cases150/389', 'right'], // java
  ['cases150/395', 'right'], // xml
  ['cases150/396', 'wrong'], // xml
  ['cases150/414', 'right'], // mojom
  ['cases150/425', 'right'], // proto
  ['cases150/46', 'refused'], // java
  ['cases150/476', 'right'], // yaml
  ['cases150/562', 'refused'], // objcpp
  ['cases150/58', 'wrong'], // java
  ['cases150/585', 'ambiguous'], // cpp
  ['cases150/605', 'wrong'], // json5
  ['cases150/637', 'right'], // idl
  ['cases150/673', 'right'], // json5
  ['cases150/689', 'refused'], // rust
  ['cases150/697', 'right'], // rust
  ['cases150/716', 'refused'], // json
  ['cases150/727', 'right'], // json
  ['cases150/728', 'right'], // python
  ['cases150/747', 'wrong'], // css
  ['cases150/748', 'wrong'], // javascript
  ['cases150/752', 'refused'], // python
  ['cases150/77', 'right'], // objcpp
  ['cases150/97', 'wrong'], // objcpp
];

for (const [id, outcome] of SAMPLE) {
  const lang = BASELINE.get(id)?.lang ?? '?';
  test(`stand ${id} (${lang}): ${outcome}, as the baseline`, async () => {
    assert.equal(BASELINE.get(id)?.outcome, outcome, 'the sample agrees with baseline.jsonl');
    const row = await judge(standCase(id));
    assert.equal(row.outcome, outcome, `${id}: ${row.why ?? ''}`);
  });
}
