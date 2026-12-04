(function () {
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  let circuit, selected = 0;
  let searchIndex = [];
  const incoming = new Map(), outgoing = new Map();
  const visibleLimit = 40, pageSize = 200, stackedBelow = 520;
  let matches = [], page = 0, lastReported = -1, side = 'baseline', hasCandidate = false;
  let traceMode = 'hop', sliceRoot = 0;
  const sliceBudget = 200;
  let laneLimit = {in: visibleLimit, out: visibleLimit}, detailsExpanded = false;
  const number = value => value.toLocaleString('en-US');

  function label(id) {
    if (id.startsWith('input:')) return 'Circuit input ' + id.slice(6);
    return '#' + id + '  ' + circuit.instructions[Number(id)]?.raw.op;
  }

  function add(parent, tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    parent.appendChild(node);
    return node;
  }

  function select(index, focus = false) {
    const next = Math.max(0, Math.min(index, circuit.instructions.length - 1));
    if (next !== selected) { laneLimit = {in: visibleLimit, out: visibleLimit}; detailsExpanded = false; }
    selected = next;
    if (revealPage()) renderList();
    updateNotice();
    draw();
    if (focus) $('heading').focus();
  }

  function renderOperands(row) {
    const panel = $('operands');
    panel.replaceChildren();
    if (row.operands.length) {
      const table = add(panel, 'table', '', 'operand-table');
      table.tabIndex = -1;
      const headings = table.createTHead().insertRow();
      for (const label of ['Field', 'Value', 'Kind']) add(headings, 'th', label).scope = 'col';
      const body = table.createTBody();
      const operandCount = detailsExpanded ? row.operands.length : visibleLimit;
      for (const {field, element, value, kind, issue} of row.operands.slice(0, operandCount)) {
        const line = body.insertRow();
        add(line, 'td', element === undefined ? field : field + '[' + element + ']', 'operand-name');
        add(line.insertCell(), 'code', typeof value === 'string' ? value : JSON.stringify(value));
        const classification = add(line, 'td', (issue ?? kind).replaceAll('_', ' '), 'operand-kind');
        if (issue) classification.dataset.issue = 'true';
      }
      if (row.operands.length > operandCount) {
        add(panel, 'p', `Showing ${operandCount} of ${row.operands.length} operands.`, 'muted');
        const more = add(panel, 'button', `Show all ${row.operands.length} operands`, 'show-more');
        more.onclick = () => { detailsExpanded = true; draw(); $('operands').querySelector('table')?.focus(); };
      }
    } else {
      add(panel, 'p', row.decoded ? 'No decoded operands.' : 'Operands unavailable. See Raw JSON.', 'muted');
    }
    const definitions = $('definitions');
    definitions.replaceChildren();
    definitions.hidden = !row.definitions?.length;
    if (!definitions.hidden) {
      add(definitions, 'h3', 'Defines');
      const definitionCount = detailsExpanded ? row.definitions.length : visibleLimit;
      for (const value of row.definitions.slice(0, definitionCount)) add(definitions, 'code', String(value));
      if (row.definitions.length > definitionCount) {
        add(definitions, 'p', `Showing ${definitionCount} of ${row.definitions.length} definitions.`, 'muted');
        const more = add(definitions, 'button', `Show all ${row.definitions.length} definitions`, 'show-more');
        more.onclick = () => { detailsExpanded = true; draw(); };
      }
    }
  }

  function showRaw(raw) {
    $('operand-view').hidden = raw;
    $('raw-view').hidden = !raw;
    $('show-operands').setAttribute('aria-pressed', String(!raw));
    $('show-raw').setAttribute('aria-pressed', String(raw));
  }

  function draw() {
    if (lastReported !== selected) {
      lastReported = selected;
      vscode.setState({selected});
      vscode.postMessage({type: 'selected', index: selected});
    }
    const heading = $('heading'), lanes = $('lanes'), expression = $('expression');
    const row = circuit.instructions[selected], op = row?.raw;
    const total = circuit.instructions.length;
    $('counter').textContent = total ? (selected + 1) + ' / ' + total : '0 / 0';
    $('previous').disabled = selected <= 0;
    $('next').disabled = selected >= total - 1;
    $('previous-match').disabled = neighbourMatch(-1) === undefined;
    $('next-match').disabled = neighbourMatch(1) === undefined;
    $('warning').textContent = circuit.status === 'partial'
      ? `${row?.partial ? 'Selected instruction has incomplete decoding. ' : ''}Partial structural decode. ${circuit.warningCount} diagnostics in the sidebar.`
      : '';
    $('warning').hidden = !$('warning').textContent;
    const lintNote = $('lint-note');
    lintNote.replaceChildren();
    for (const finding of row?.findings ?? []) {
      const entry = add(lintNote, 'p', '', 'lint-entry');
      entry.dataset.severity = finding.severity;
      add(entry, 'strong', finding.severity === 'warning' ? 'Lint warning' : 'Lint note');
      entry.append(' ' + finding.message);
    }
    lintNote.hidden = !row?.findings?.length;
    const note = $('change-note'), counterpart = $('counterpart');
    note.hidden = !row?.change;
    counterpart.hidden = true;
    if (row?.change) {
      const other = side === 'baseline' ? 'candidate' : 'baseline';
      $('change-text').textContent = {
        added: 'Added in the candidate. No matching baseline instruction.',
        removed: 'Removed from the baseline. No matching candidate instruction.',
        changed: `Differs from the ${other} instruction at the same position.`,
      }[row.change];
      if (row.change === 'changed' && Number.isInteger(row.counterpart)) {
        counterpart.hidden = false;
        counterpart.textContent = `Open #${row.counterpart} in ${other}`;
        counterpart.onclick = () => vscode.postMessage({type: 'open', side: other, index: row.counterpart});
      }
    }
    $('raw').textContent = op ? JSON.stringify(op, null, 2) : '';
    $('copy-status').textContent = '';
    $('copy-raw').hidden = !op;
    $('trace-board').hidden = !op;
    $('inspector').hidden = !op;
    $('explanation').textContent = '';
    $('explanation').hidden = true;
    expression.hidden = true;
    expression.textContent = '';
    lanes.replaceChildren();
    repaint = () => {};
    if (!op) {
      heading.textContent = 'No instructions in this circuit';
      $('operands').replaceChildren();
      return;
    }
    heading.textContent = label(String(selected));
    if (row.decoded && op.op === 'impact') {
      $('explanation').hidden = false;
      $('explanation').textContent = 'Declares a group of public input values guarded by a condition.';
    }
    if (row.decoded && !row.partial && ['add', 'mul'].includes(op.op) &&
        [op.output, op.a, op.b].every(value => typeof value === 'string')) {
      expression.hidden = false;
      expression.textContent = `${op.output} = ${op.a} ${op.op === 'add' ? '+' : '×'} ${op.b}`;
    }
    renderOperands(row);
    for (const button of $('list').querySelectorAll('button')) {
      if (Number(button.dataset.index) === selected) {
        button.setAttribute('aria-current', 'true');
        button.scrollIntoView?.({block: 'nearest', inline: 'nearest'});
      } else button.removeAttribute('aria-current');
    }

    if (traceMode !== 'hop') {
      $('trace-board').hidden = true;
      $('to-details').hidden = true;
      renderSlice();
      return;
    }
    $('slice').hidden = true;

    const connections = [];
    function lane(title, caption, edges, side) {
      const neighbors = new Map();
      for (const edge of edges) {
        const id = side === 'in' ? edge.source : edge.target;
        if (!neighbors.has(id)) neighbors.set(id, []);
        neighbors.get(id).push(edge);
      }

      const column = add(lanes, 'div', '', 'lane');
      column.dataset.side = side;
      const heading = add(column, 'h3', title, 'lane-heading');
      add(heading, 'span', String(neighbors.size), 'lane-count');
      add(column, 'p', caption, 'lane-caption muted');
      if (!neighbors.size) add(column, 'p', side === 'in' ? 'No producers' : 'No consumers', 'muted lane-empty');
      const limit = laneLimit[side];
      let shown = 0;
      for (const [id, links] of neighbors) {
        if (shown++ === limit) break;
        const isInput = id.startsWith('input:');
        const node = add(column, isInput ? 'div' : 'button', label(id), 'node');
        if (isInput) node.dataset.kind = 'circuit-input';
        for (const edge of links.slice(0, visibleLimit)) {
          const field = edge.element === undefined ? edge.field : `${edge.field}[${edge.element}]`;
          add(node, 'small', field ? `${field} · ${edge.label}` : edge.label);
        }
        if (links.length > visibleLimit) add(node, 'small', `${links.length - visibleLimit} more operands. See Instruction details.`);
        connections.push({button: node, side});
        if (!isInput) node.onclick = () => select(Number(id), true);
      }
      if (neighbors.size > limit) {
        add(column, 'p', `Showing ${limit} of ${neighbors.size} connected instructions.`, 'muted lane-more');
        const more = add(column, 'button', `Show ${Math.min(visibleLimit, neighbors.size - limit)} more`, 'show-more');
        more.onclick = () => {
          laneLimit[side] += visibleLimit;
          draw();
          const lane = $('lanes').querySelector(`.lane[data-side="${side}"]`);
          (lane?.querySelector('.show-more') ?? lane?.querySelector('.node:last-of-type'))?.focus();
        };
      }
    }

    lane('Reads from', 'Values this instruction reads', incoming.get(String(selected)) ?? [], 'in');
    const center = add(lanes, 'div', '', 'lane center');
    add(center, 'h3', 'Selected', 'lane-heading');
    const selectedNode = add(center, 'div', label(String(selected)), 'selected');
    lane('Read by', 'Instructions that read its value', outgoing.get(String(selected)) ?? [], 'out');
    scheduleConnectors(lanes, selectedNode, connections);
  }

  let repaint = () => {};

  function scheduleConnectors(lanes, center, connections) {
    const svgNamespace = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNamespace, 'svg');
    const defs = document.createElementNS(svgNamespace, 'defs');
    const arrow = document.createElementNS(svgNamespace, 'marker');
    for (const [key, value] of Object.entries({id: 'edge-end', viewBox: '0 0 8 8', refX: '7', refY: '4',
      markerWidth: '5', markerHeight: '5', orient: 'auto'})) arrow.setAttribute(key, value);
    const tip = document.createElementNS(svgNamespace, 'path');
    tip.setAttribute('d', 'M 0 0 L 8 4 L 0 8 z');
    tip.setAttribute('class', 'edge-tip');
    arrow.appendChild(tip);
    defs.appendChild(arrow);
    svg.appendChild(defs);
    svg.setAttribute('class', 'connection-lines');
    svg.setAttribute('aria-hidden', 'true');
    lanes.prepend(svg);
    repaint = () => {
      if (!svg.isConnected) return;
      svg.replaceChildren(defs);
      // Stacked lanes read top to bottom along a rail. Curves would cross sibling cards, so none are drawn.
      const stacked = applyLayout();
      if (stacked) return;
      const box = lanes.getBoundingClientRect();
      const middle = center.getBoundingClientRect();
      const vertical = false;
      for (const {button, side} of connections) {
        const linked = button.getBoundingClientRect();
        const [from, to] = side === 'in' ? [linked, middle] : [middle, linked];
        const x1 = (vertical ? from.left + from.width / 2 : from.right) - box.left;
        const y1 = (vertical ? from.bottom : from.top + from.height / 2) - box.top;
        const x2 = (vertical ? to.left + to.width / 2 : to.left) - box.left;
        const y2 = (vertical ? to.top : to.top + to.height / 2) - box.top;
        const midX = (x1 + x2) / 2, midY = (y1 + y2) / 2;
        const control = vertical ? `${x1} ${midY} ${x2} ${midY}` : `${midX} ${y1} ${midX} ${y2}`;
        const connector = document.createElementNS(svgNamespace, 'path');
        connector.setAttribute('class', 'connection');
        connector.setAttribute('marker-end', 'url(#edge-end)');
        connector.setAttribute('d', `M ${x1} ${y1} C ${control} ${x2} ${y2}`);
        svg.appendChild(connector);
      }
    };
    window.requestAnimationFrame(repaint);
  }

  // jsdom and hidden panels report a zero width. Treat that as the wide layout.
  function applyLayout() {
    const lanes = $('lanes');
    const stacked = lanes.clientWidth > 0 && lanes.clientWidth < stackedBelow;
    lanes.classList.toggle('stacked', stacked);
    $('to-details').hidden = !(stacked && circuit?.instructions.length);
    return stacked;
  }

  window.addEventListener('resize', () => repaint());
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => repaint()).observe($('lanes'));
  $('previous').onclick = () => select(selected - 1);
  $('next').onclick = () => select(selected + 1);
  $('previous-match').onclick = () => select(neighbourMatch(-1));
  $('next-match').onclick = () => select(neighbourMatch(1));
  $('to-details').onclick = () => $('details-heading').focus();
  $('trace-mode').addEventListener('change', () => {
    traceMode = $('trace-mode').value;
    sliceRoot = selected;
    $('depth-control').hidden = traceMode === 'hop';
    draw();
  });
  $('trace-depth').addEventListener('change', () => draw());
  for (const target of ['baseline', 'candidate']) {
    $('side-' + target).onclick = () => { if (target !== side) vscode.postMessage({type: 'side', side: target}); };
  }
  $('jump-go').onclick = jump;
  $('jump').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); jump(); } });
  $('page-prev').onclick = () => turnPage(-1);
  $('page-next').onclick = () => turnPage(1);
  $('reveal').onclick = revealSelected;
  for (const id of ['search', 'opcode-filter', 'status-filter']) {
    $(id).addEventListener(id === 'search' ? 'input' : 'change', () => { page = 0; refreshList(); });
  }
  $('show-operands').onclick = () => showRaw(false);
  $('show-raw').onclick = () => showRaw(true);
  $('copy-raw').onclick = () => vscode.postMessage({type: 'copyRaw', index: selected});

  // Bounded breadth-first slice. Each node appears once, at its shortest distance, with every link
  // that reaches it from the previous level.
  function computeSlice(root, direction, depth) {
    const edgesOf = direction === 'backward' ? incoming : outgoing;
    const nodes = new Map([[String(root), {level: 0, via: []}]]);
    const omitted = new Set();
    let frontier = [String(root)];
    for (let level = 1; level <= depth && frontier.length; level++) {
      const next = [];
      for (const id of frontier) {
        for (const edge of edgesOf.get(id) ?? []) {
          const other = direction === 'backward' ? edge.source : edge.target;
          const field = edge.element === undefined ? edge.field : `${edge.field}[${edge.element}]`;
          const link = {from: id, text: field ? `${field} · ${edge.label}` : edge.label};
          const known = nodes.get(other);
          if (known) { if (known.level === level) known.via.push(link); continue; }
          if (nodes.size > sliceBudget) { omitted.add(other); continue; }
          nodes.set(other, {level, via: [link]});
          next.push(other);
        }
      }
      frontier = next;
    }
    const beyondDepth = frontier.filter(id => (edgesOf.get(id)?.length ?? 0) > 0).length;
    return {nodes, omitted: omitted.size, beyondDepth};
  }

  function renderSlice() {
    const direction = traceMode, depth = Number($('trace-depth').value);
    const root = Math.min(sliceRoot, circuit.instructions.length - 1);
    const {nodes, omitted, beyondDepth} = computeSlice(root, direction, depth);
    const slice = $('slice'), body = $('slice-body');
    slice.hidden = false;
    body.replaceChildren();
    $('slice-title').textContent = `${direction === 'backward' ? 'Backward' : 'Forward'} slice from ${label(String(root))}`;
    const count = nodes.size - 1;
    const notes = [`${count} ${count === 1 ? 'node' : 'nodes'} within depth ${depth}.`];
    if (omitted) notes.push(`At least ${omitted} more not shown: the slice is limited to ${sliceBudget} nodes.`);
    if (beyondDepth) notes.push(`${beyondDepth} ${beyondDepth === 1 ? 'node continues' : 'nodes continue'} beyond depth ${depth}.`);
    if (circuit.status === 'partial') notes.push('Partial decode: the slice can be missing dependencies.');
    $('slice-summary').textContent = notes.join(' ');
    const back = $('slice-back'), recenter = $('slice-recenter');
    back.hidden = recenter.hidden = selected === root;
    back.textContent = `Back to #${root}`;
    back.onclick = () => select(root, true);
    recenter.textContent = `Slice from #${selected}`;
    recenter.onclick = () => { sliceRoot = selected; draw(); $('slice-title').focus(); };
    const verb = direction === 'backward' ? 'feeds' : 'reads';
    for (let level = 1; level <= depth; level++) {
      const members = [...nodes].filter(([, node]) => node.level === level);
      if (!members.length) break;
      const group = add(body, 'section', '', 'slice-level');
      add(group, 'h4', `Depth ${level} · ${members.length}`);
      const list = add(group, 'ul', '', 'slice-list');
      for (const [id, node] of members) {
        const item = add(list, 'li', '');
        const isInput = id.startsWith('input:');
        const row = isInput ? undefined : circuit.instructions[Number(id)];
        const entry = add(item, isInput ? 'div' : 'button', label(id) + (row?.partial ? ' · partial decode' : ''), 'node slice-node');
        if (isInput) entry.dataset.kind = 'circuit-input';
        else {
          entry.onclick = () => select(Number(id), true);
          if (Number(id) === selected) entry.setAttribute('aria-current', 'true');
        }
        for (const link of node.via.slice(0, 5)) add(entry, 'small', `${verb} ${label(link.from)} · ${link.text}`);
        if (node.via.length > 5) add(entry, 'small', `${node.via.length - 5} more links`);
      }
    }
    if (!count) add(body, 'p', direction === 'backward' ? 'No decoded dependencies.' : 'No decoded consumers.', 'muted');
  }

  const filtersActive = () => Boolean($('search').value.trim() || $('opcode-filter').value || $('status-filter').value);

  function computeMatches() {
    const query = $('search').value.trim().toLowerCase();
    const opcode = $('opcode-filter').value, status = $('status-filter').value;
    const exact = /^#(\d+)$/.exec(query);
    matches = [];
    for (let index = 0; index < circuit.instructions.length; index++) {
      const row = circuit.instructions[index];
      if (opcode && row.raw.op !== opcode) continue;
      if (status === 'partial' && !row.partial) continue;
      if (status === 'decoded' && row.partial) continue;
      if (status === 'changed' && !row.change) continue;
      if (status === 'lint' && !row.findings) continue;
      if (exact) { if (index !== Number(exact[1])) continue; }
      else if (query && !searchIndex[index].includes(query)) continue;
      matches.push(index);
    }
  }

  const indexOfMatch = index => {
    let low = 0, high = matches.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (matches[mid] === index) return mid;
      if (matches[mid] < index) low = mid + 1; else high = mid - 1;
    }
    return -1;
  };

  // Moves to the page holding the selection. Returns true when the page changed.
  function revealPage() {
    const at = indexOfMatch(selected);
    if (at < 0) return false;
    const target = Math.floor(at / pageSize);
    if (target === page) return false;
    page = target;
    return true;
  }

  function neighbourMatch(direction) {
    if (direction < 0) {
      for (let i = matches.length - 1; i >= 0; i--) if (matches[i] < selected) return matches[i];
    } else {
      for (const index of matches) if (index > selected) return index;
    }
    return undefined;
  }

  function updateNotice() {
    const hidden = !circuit?.instructions.length || indexOfMatch(selected) >= 0;
    $('filter-notice').hidden = hidden;
    if (!hidden) $('filter-notice-text').textContent = `#${selected} is hidden by the current search or filters.`;
  }

  function turnPage(direction) {
    const pages = Math.max(1, Math.ceil(matches.length / pageSize));
    page = Math.max(0, Math.min(page + direction, pages - 1));
    renderList();
    const first = $('list').querySelector('button');
    first?.focus();
  }

  function revealSelected() {
    $('search').value = '';
    $('opcode-filter').value = '';
    $('status-filter').value = '';
    refreshList();
    $('list').querySelector('[aria-current="true"]')?.focus();
  }

  function jump() {
    const status = $('jump-status');
    const found = /^#?\s*(\d+)$/.exec($('jump').value.trim());
    const count = circuit?.instructions.length ?? 0;
    if (!count) { status.textContent = 'No instructions to go to.'; return; }
    if (!found) { status.textContent = 'Enter an instruction number, for example #224.'; return; }
    const target = Number(found[1]);
    if (target >= count) { status.textContent = `No instruction #${target}. Valid range is 0–${count - 1}.`; return; }
    status.textContent = '';
    select(target, true);
  }

  function refreshList() {
    computeMatches();
    revealPage();
    updateNotice();
    renderList();
    if (circuit.instructions.length) draw();
  }

  function renderList() {
    const list = $('list');
    list.replaceChildren();
    const total = circuit.instructions.length;
    const pages = Math.max(1, Math.ceil(matches.length / pageSize));
    page = Math.min(page, pages - 1);
    const from = page * pageSize;
    for (const index of matches.slice(from, from + pageSize)) {
      const row = circuit.instructions[index];
      const button = add(list, 'button', '', 'listitem');
      button.setAttribute('aria-label', `${label(String(index))}${row.partial ? ', partial decode' : ''}`);
      button.dataset.index = String(index);
      add(button, 'span', String(index), 'list-index');
      add(button, 'span', row.raw.op);
      if (row.partial) add(button, 'span', '!', 'list-warning').setAttribute('aria-hidden', 'true');
      if (row.findings) {
        const warning = row.findings.some(finding => finding.severity === 'warning');
        const marker = add(button, 'span', warning ? '▲' : '●', 'list-lint');
        marker.dataset.severity = warning ? 'warning' : 'info';
        marker.setAttribute('aria-hidden', 'true');
        button.setAttribute('aria-label', `${button.getAttribute('aria-label')}, ${warning ? 'lint warning' : 'lint note'}`);
      }
      if (row.change) {
        const marker = add(button, 'span', {added: '+', removed: '−', changed: '~'}[row.change], 'list-change');
        marker.dataset.change = row.change;
        marker.setAttribute('aria-hidden', 'true');
        button.setAttribute('aria-label', `${button.getAttribute('aria-label')}, ${row.change}`);
      }
      if (index === selected) button.setAttribute('aria-current', 'true');
      button.onclick = () => select(index);
    }
    $('list-count').textContent = filtersActive() ? `${number(matches.length)} / ${number(total)}` : number(total);
    if (!matches.length && total) add(list, 'p', 'No matching instructions.', 'muted');
    const pager = $('pager');
    pager.hidden = matches.length <= pageSize;
    $('page-status').textContent = matches.length
      ? `${number(from + 1)}–${number(Math.min(from + pageSize, matches.length))} of ${number(matches.length)}` : '';
    $('page-prev').disabled = page <= 0;
    $('page-next').disabled = page >= pages - 1;
  }

  // Lint summary: a header chip that opens a list of every finding, inputs included.
  function renderLint() {
    const lint = circuit.lint ?? {status: 'skipped', counts: {warning: 0, info: 0}, findings: []};
    const chip = $('lint-chip'), panel = $('lint-panel'), list = $('lint-list');
    const {warning, info} = lint.counts;
    chip.hidden = false;
    chip.dataset.state = lint.status !== 'complete' ? 'skipped' : warning ? 'warning' : info ? 'info' : 'clear';
    const labels = [warning && `${warning} lint warning${warning === 1 ? '' : 's'}`,
      info && `${info} note${info === 1 ? '' : 's'}`, lint.acceptedCount && `${lint.acceptedCount} accepted`].filter(Boolean);
    chip.textContent = lint.status !== 'complete' ? 'Lint not run' : labels.join(' · ') || 'Lint clear';
    // aria-disabled keeps the chip focusable, so keyboard and screen reader users can still read its state.
    chip.setAttribute('aria-disabled', String(!lint.findings.length));
    chip.title = lint.status !== 'complete' ? 'Lint runs only on a complete decode.'
      : lint.findings.length ? 'Show lint findings' : lint.acceptedCount ? 'Expand Lint in the Circuit Inspector to read the reasons.'
        : 'Every value reaches a constraint, assertion, impact or output.';
    $('lint-chip-detail').textContent = chip.title;
    const option = $('lint-option');
    option.hidden = option.disabled = !lint.findings.some(finding => Number.isInteger(finding.instructionIndex));
    list.replaceChildren();
    for (const [findingIndex, finding] of lint.findings.entries()) {
      const entry = add(list, 'li', '', 'lint-entry');
      entry.dataset.severity = finding.severity;
      add(entry, 'strong', finding.severity === 'warning' ? 'Warning' : 'Note');
      const actions = add(entry, 'div', '');
      add(actions, 'div', finding.message, 'finding-message');
      const source = add(actions, 'button', finding.sourceLabel || 'Show finding in ZKIR', 'lint-jump');
      source.type = 'button';
      source.setAttribute('aria-label', source.textContent + ' · ' + finding.message);
      source.onclick = () => vscode.postMessage({type: 'openFinding', side, findingIndex, revision: lint.revision});
      if (Number.isInteger(finding.instructionIndex)) {
        actions.append(' · ');
        const button = add(actions, 'button', `Show instruction #${finding.instructionIndex}`, 'lint-jump');
        button.type = 'button';
        button.onclick = () => { closeLint(); select(finding.instructionIndex, true); };
      }
    }
    if (!lint.findings.length) closeLint();
  }
  function closeLint() {
    $('lint-panel').hidden = true;
    $('lint-chip').setAttribute('aria-expanded', 'false');
  }
  $('lint-chip').onclick = () => {
    if ($('lint-chip').getAttribute('aria-disabled') === 'true') return;
    const open = $('lint-panel').hidden;
    $('lint-panel').hidden = !open;
    $('lint-chip').setAttribute('aria-expanded', String(open));
    if (open) $('lint-panel-title').focus(); else $('lint-chip').focus();
  };
  $('lint-close').onclick = () => { closeLint(); $('lint-chip').focus(); };
  $('lint-panel').addEventListener('keydown', event => {
    if (event.key === 'Escape') { closeLint(); $('lint-chip').focus(); }
  });

  window.addEventListener('message', ({data: message}) => {
    if (message.type === 'load') {
      circuit = message.circuit;
      side = message.side === 'candidate' ? 'candidate' : 'baseline';
      hasCandidate = Boolean(message.sides?.candidate);
      $('side-switch').hidden = !hasCandidate;
      for (const target of ['baseline', 'candidate']) {
        $('side-' + target).setAttribute('aria-pressed', String(target === side));
      }
      const changedOption = $('changed-option');
      changedOption.hidden = changedOption.disabled = !hasCandidate;
      renderLint();
      searchIndex = circuit.instructions.map(({raw}, index) => `${index} ${raw.op} ${JSON.stringify(raw)}`.toLowerCase());
      incoming.clear();
      outgoing.clear();
      for (const edge of circuit.edges) {
        for (const [connections, id] of [[incoming, edge.target], [outgoing, edge.source]]) {
          if (!connections.has(id)) connections.set(id, []);
          connections.get(id).push(edge);
        }
      }
      for (const id of ['search', 'jump', 'jump-go', 'opcode-filter', 'status-filter', 'trace-mode']) $(id).disabled = false;
      sliceRoot = message.selected ?? 0;
      $('search').value = '';
      $('jump').value = '';
      $('jump-status').textContent = '';
      const filter = $('opcode-filter');
      filter.replaceChildren(new Option('All opcodes', ''));
      for (const opcode of [...new Set(circuit.instructions.map(({raw}) => raw.op))].sort().slice(0, 500)) {
        filter.add(new Option(opcode, opcode));
      }
      filter.value = '';
      $('status-filter').value = '';
      page = 0; selected = 0; lastReported = -1;
      laneLimit = {in: visibleLimit, out: visibleLimit}; detailsExpanded = false;
      computeMatches();
      $('file').textContent = message.name;
      $('file').hidden = false;
      $('artifact-meta').hidden = false;
      $('version').textContent = `ZKIR ${circuit.version}`;
      const status = $('decode-status');
      status.textContent = circuit.status === 'partial' ? 'Partial decode' : 'Structural decode complete';
      status.dataset.status = circuit.status;
      renderList();
      select(message.selected ?? 0);
      renderList();
    } else if (message.type === 'select' && circuit) select(message.selected);
    else if (message.type === 'copyResult' && message.index === selected) {
      $('copy-status').textContent = message.ok ? 'Copied' : 'Could not copy. Select the JSON to copy it manually.';
    }
  });
  vscode.postMessage({type: 'ready'});
})();
