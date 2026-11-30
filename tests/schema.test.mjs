import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFile} from 'node:fs/promises';
import {schemaSnapshot} from './support/schema-snapshot.mjs';

const reference = JSON.parse(await readFile(new URL('fixtures/schema-reference.json', import.meta.url), 'utf8'));

test('pinned schema tables match the checked-in reference', () => {
  assert.deepEqual(schemaSnapshot().layouts, reference.layouts,
    'schema.js drifted from tests/fixtures/schema-reference.json. If intentional, review upstream and run `node scripts/update-schema-reference.mjs`.');
});

test('reference pins each layout to an upstream revision and records its limits', () => {
  for (const [name, layout] of Object.entries(reference.layouts)) {
    assert.match(layout.revision, /^[0-9a-f]{40}$/, name);
    assert.ok(layout.source.includes(layout.revision), `${name} source URL must contain its revision`);
  }
  assert.ok(reference.intentionallyNotValidated.length >= 3);
});

test('2.0 memory arities match independent expectations', () => {
  // Independent of schema.js: the number of memory slots each legacy instruction appends.
  const expected = {assert: 0, add: 1, load_imm: 1, ec_add: 2, ec_mul: 2, div_mod_power_of_two: 2,
    persistent_hash: 2, transient_hash: 1, public_input: 1, output: 0, declare_pub_input: 0};
  for (const [op, slots] of Object.entries(expected)) {
    assert.equal(reference.layouts['2.0'].instructions[op].memorySlots, slots, op);
  }
});

test('named layouts differ exactly where upstream layouts differ', () => {
  const names = layout => Object.keys(reference.layouts[layout].instructions);
  assert.ok(names('3.0').includes('decode'));
  assert.ok(!names('3.0+outputs').includes('decode'));
  assert.ok(!names('3.1').includes('decode'));
  assert.ok(names('3.1').includes('sha512'));
  assert.deepEqual(reference.layouts['3.0+outputs'].instructions.output.operands, ['vals[]']);
  assert.deepEqual(reference.layouts['3.0'].instructions.output.operands, ['val']);
});
