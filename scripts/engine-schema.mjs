// Writes engine/src/schema.rs from src/schema.js, so the Rust engine and the JavaScript core decode with the
// same pinned tables. Usage: node scripts/engine-schema.mjs [--check]  (--check exits 1 when the file is stale)
import {readFile, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {schemas, signatureSchema30} from '../src/schema.js';

const target = fileURLToPath(new URL('../engine/src/schema.rs', import.meta.url));

export function schemaSource() {
  const lines = ['// Generated from src/schema.js by scripts/engine-schema.mjs. Do not edit: tests/engine.test.mjs checks it.',
    '// Each row is an opcode with its operand, definition and metadata field specs; 2.0 definitions are output counts.',
    'pub struct Schema {',
    '    pub output_signature: bool,',
    '    /// Fields copied into the decoder record, as JSON text, in src/schema.js order.',
    '    pub provenance: &\'static [(&\'static str, &\'static str)],',
    '    pub instructions: &\'static [(&\'static str, &\'static str, &\'static str, &\'static str)],',
    '}', ''];
  const tables = [...Object.entries(schemas).map(([id, schema]) => ['V' + id.replace('.', '_'), schema]), ['V3_0_SIGNATURE', signatureSchema30]];
  for (const [name, schema] of tables) {
    const provenance = Object.entries(schema).filter(([key]) => key !== 'instructions')
      .map(([key, value]) => `(${JSON.stringify(key)}, ${JSON.stringify(JSON.stringify(value))})`).join(', ');
    lines.push(`pub static ${name}: Schema = Schema {`, `    output_signature: ${schema.outputSignature === true},`,
      `    provenance: &[${provenance}],`, '    instructions: &[',
      ...Object.entries(schema.instructions).map(([op, fields]) => `        (${[op, ...fields].map(field => JSON.stringify(String(field))).join(', ')}),`),
      '    ],', '};', '');
  }
  return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const source = schemaSource();
  if (process.argv.includes('--check')) {
    const current = await readFile(target, 'utf8').catch(() => '');
    if (current !== source) { console.error('engine/src/schema.rs is stale. Run node scripts/engine-schema.mjs.'); process.exit(1); }
  } else await writeFile(target, source);
}
