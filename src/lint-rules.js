export const rules = [
  ['unused_input', 'warning', 'Unused circuit input', 'Check whether the circuit should read the named input.'],
  ['unconstrained_input', 'warning', 'Input has no path to a sink', 'Follow the consumers of the input. Check the intended constraint or remove the input.'],
  ['unconstrained_witness', 'warning', 'Witness has no path to a sink', 'Trace the private input and check where its value should be used.'],
  ['no_effect', 'note', 'Calculation has no path to a sink', 'Follow the consumers and check whether the result should reach an assertion, constraint, impact or output.'],
  ['unused_result', 'note', 'Instruction result is unused', 'Check whether another instruction should read this result.'],
].map(([id, level, title, help]) => ({id, defaultConfiguration: {level}, shortDescription: {text: title}, help: {text: help}}));
