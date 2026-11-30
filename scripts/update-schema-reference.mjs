// Regenerates tests/fixtures/schema-reference.json from src/schema.js.
// Review the diff against the upstream revisions before committing: this guards against accidental drift, not upstream errors.
import {writeFile} from 'node:fs/promises';
import {schemaSnapshot} from '../tests/support/schema-snapshot.mjs';
const target = new URL('../tests/fixtures/schema-reference.json', import.meta.url);
await writeFile(target, JSON.stringify(schemaSnapshot(), null, 2) + '\n');
console.log(`Wrote ${target.pathname}`);
