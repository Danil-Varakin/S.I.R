import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { alreadyThere, alreadyThereError, applyAll } from '../src/core/apply.ts';
import { AmbiguityError, SirError } from '../src/core/errors.ts';
import { parseSirFile } from '../src/core/sir-parser.ts';
import { changeSegments } from '../src/generate/diff.ts';
import { generatePatch } from '../src/generate/pipeline.ts';
import { adapterForFile } from '../src/lang/adapter.ts';
import { BUDGET_MS, standCase } from '../test/upstream/stand/judge.ts';

interface CorpusCase {
  id: string;
  path: string;
  dir: string;
}

function hash(source: string): string {
  return createHash('sha256').update(source).digest('hex');
}

function gitBlob(source: string): string {
  return createHash('sha1').update(`blob ${Buffer.byteLength(source)}\0`).update(source).digest('hex');
}

function failure(error: unknown) {
  return {
    name: error instanceof Error ? error.name : 'UnknownError',
    message: error instanceof Error ? error.message : String(error),
    exitCode: error instanceof SirError ? error.exitCode : undefined,
    detail: error instanceof SirError ? error.detail() : undefined,
  };
}

async function verify(c: CorpusCase, compatibilityOnly: boolean) {
  const adapter = adapterForFile(c.path);
  const read = (file: string): string =>
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(join(c.dir, file)));
  const old = read('o');
  const oldPatched = read('on');
  const current = read('b');
  const reference = compatibilityOnly ? undefined : read('t');
  const originalChanges = changeSegments(old, oldPatched);
  const facts = {
    id: c.id,
    path: c.path,
    language: adapter.name,
    inputs: {
      old: hash(old), oldPatched: hash(oldPatched), current: hash(current),
      ...(reference === undefined ? {} : { reference: hash(reference) }),
    },
    originalChanges,
    ...(reference === undefined ? { upstreamFileChanged: old !== current } : {
      expectedChanges: changeSegments(current, reference),
      referenceLeavesCurrentUnchanged: current === reference,
    }),
  };

  await adapter.init();
  const signal = AbortSignal.timeout(BUDGET_MS);
  let generated;
  try {
    generated = await generatePatch({ oldText: old, newText: oldPatched, path: c.path, baseBlob: gitBlob(old), signal });
  } catch (error) {
    return { ...facts, result: signal.aborted ? 'generation-timeout' : 'generation-failed', error: failure(error) };
  }

  const patch = parseSirFile(generated.md);
  const apply = (source: string) => {
    const result = applyAll(source, patch, adapter);
    const verdict = alreadyThere(result.copies, patch, adapter, old);
    if (verdict.kind === 'taken') {
      throw alreadyThereError(verdict.hunks, patch.hunks.length, result.edits[verdict.hunks[0]!]!.edit.start);
    }
    return result;
  };
  let ownBase;
  try {
    const result = apply(old);
    ownBase = result.source === oldPatched
      ? { result: 'exact' }
      : { result: 'different', differences: changeSegments(oldPatched, result.source) };
  } catch (error) {
    ownBase = { result: 'refused', error: failure(error) };
  }

  const generatedFacts = { ...facts, ownBase, patch: generated.md, generationWarnings: generated.warnings };
  try {
    const actual = apply(current);
    const result = reference === undefined
      ? 'applied'
      : actual.source === reference ? 'exact-reference' : 'different-from-reference';
    return {
      ...generatedFacts,
      result,
      actualHash: hash(actual.source),
      actualChanges: changeSegments(current, actual.source),
      warnings: actual.notes,
    };
  } catch (error) {
    return { ...generatedFacts, result: error instanceof AmbiguityError ? 'ambiguous' : 'application-refused', error: failure(error) };
  }
}

function manifestCases(path: string, ids: readonly string[]): CorpusCase[] {
  const manifest = resolve(path);
  const entries = readFileSync(manifest, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as CorpusCase);
  if (new Set(entries.map((c) => c.id)).size !== entries.length) throw new Error('Duplicate case ID in manifest');
  for (const id of ids) {
    if (!entries.some((c) => c.id === id)) throw new Error(`Unknown case ID: ${id}`);
  }
  return entries.filter((c) => ids.length === 0 || ids.includes(c.id)).map((c) => ({ ...c, dir: resolve(dirname(manifest), c.dir) }));
}

const [mode, input, ...ids] = process.argv.slice(2);
const compatibilityOnly = mode === '--compatibility';
if (input === undefined || (!compatibilityOnly && mode !== '--manifest' && (mode !== '--stand' || ids.length === 0))) {
  throw new Error('Usage: diploma-corpus.ts --manifest|--compatibility CASES.jsonl [ID ...] | --stand STAND_DIR SET/ID ...');
}
const cases = mode === '--stand' ? ids.map((id) => standCase(id, input)) : manifestCases(input, ids);
for (const c of cases) {
  try {
    process.stdout.write(JSON.stringify(await verify(c, compatibilityOnly)) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ id: c.id, path: c.path, result: 'verification-error', error: failure(error) }) + '\n');
    process.exitCode = 1;
  }
}
