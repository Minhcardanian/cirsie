import test from 'node:test';
import assert from 'node:assert/strict';
import {indexCompactSource} from '../src/compact-source.js';

test('finds the parameter of the named circuit, skipping quoted and commented text', () => {
  const lines = ['witness sample(): Field;', '// export circuit measure(point: Field) {}',
    'export circuit other(point: Field): Field { return point; }', 'export circuit measure(',
    '  point: [Field, Field]', '): Field {', '  const reading = sample();',
    '  assert(true, "point, sample() and }");', '  return reading;', '}'];
  const lookup = indexCompactSource(lines.join('\r\n'), 'measure');
  for (const input of ['%point.0', '%point.1']) {
    const found = lookup([input]);
    assert.equal(found.line, 4);
    assert.equal(lines[found.line].slice(found.character, found.endCharacter), 'point');
    assert.match(found.detail, /parameter/i);
  }
  assert.equal(lookup(['%reading.3']).line, 6);
  assert.match(lookup(['%t.0'], {witness: true}).detail, /witness/i);
  assert.match(lookup(['%t.0']).detail, /declaration/i);
  assert.equal(indexCompactSource(lines.join('\n'), 'missing'), null);
});

test('ambiguous witness calls, generated temporaries and duplicate declarations keep their uncertainty', () => {
  const source = 'witness ask(): Field;\nexport circuit f(t: Field): Field {\n  ask(); ask(); return t;\n}';
  const lookup = indexCompactSource(source, 'f');
  assert.equal(lookup(['%t.0'], {witness:true}).line, 1);
  assert.match(lookup(['%t.0'], {witness:true}).detail, /declaration/i);
  assert.match(lookup(['%__compact_pattern_tmp1.1'], {witness:true}).detail, /declaration/i);
  assert.equal(indexCompactSource(source + '\n' + source, 'f'), null);
});

test('an export list identifies its own circuit and preserves Unicode parameter positions', () => {
  const source = 'circuit check(amount: Field, café: Field): Field { return amount; }\nexport { check };';
  const lookup = indexCompactSource(source, 'check');
  const range = lookup(['%café.1']);
  assert.equal(source.slice(range.character, range.endCharacter), 'café');
  assert.equal(indexCompactSource('circuit check(x: Field): Field {return x;} module M {export { check };}', 'check'), null);
});
