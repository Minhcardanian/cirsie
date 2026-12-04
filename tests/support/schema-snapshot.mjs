import {schemas, signatureSchema30} from '../../src/schema.js';

const layouts = {
  '2.0': {schema: schemas['2.0'], indexed: true},
  '3.0': {schema: schemas['3.0']},
  '3.0+outputs': {schema: signatureSchema30},
  '3.1': {schema: schemas['3.1']},
  '3.2': {schema: schemas['3.2']},
};

// Hand-maintained: behavior the decoder deliberately does not provide for any layout.
const intentionallyNotValidated = [
  'Impact operations in impact.inputs are decoded as operands only; transcripts are not executed.',
  'alignment contents are checked only to be an array; type strings are not checked against the Ledger type system.',
  'Constant values are checked for hex shape only, not for field range.',
  'Instruction semantics, proof cost and circuit equivalence are not evaluated.',
];

export function schemaSnapshot() {
  const out = {intentionallyNotValidated, layouts: {}};
  for (const [name, {schema, indexed}] of Object.entries(layouts)) {
    const instructions = {};
    for (const [op, [operands, definitions, metadata]] of Object.entries(schema.instructions)) {
      instructions[op] = {
        operands: operands.split(' ').filter(Boolean),
        ...(indexed ? {memorySlots: definitions} : {definitions: String(definitions).split(' ').filter(Boolean)}),
        metadata: metadata.split(' ').filter(Boolean),
      };
    }
    out.layouts[name] = {revision: schema.revision, source: schema.source,
      ...(schema.memorySource ? {memorySource: schema.memorySource} : {}), instructions};
  }
  return out;
}
