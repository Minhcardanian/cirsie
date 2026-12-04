(function () {
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  let circuit, selected = 0;
  let searchIndex = [];
  const incoming = new Map(), outgoing = new Map();
  const visibleLimit = 40, pageSize = 200, stackedBelow = 520;
  let matches = [], cursor = 0, lastReported = -1, side = 'baseline', hasCandidate = false;
  let renderedMatches, renderedFrom = 0, renderedTo = 0;
  let traceMode = 'hop', sliceRoot = 0, explained;
  const sliceBudget = 200;
  let laneState = {}, detailsExpanded = false;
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
    if (next !== selected) { laneState = {}; detailsExpanded = false; }
    selected = next;
    renderWindow(indexOfMatch(selected));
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
      if (explained) renderSlice();
      else $('slice').hidden = true;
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
    if (traceMode !== 'hop') {
      $('trace-board').hidden = true;
      $('to-details').hidden = true;
      renderSlice();
      return;
    }
    $('slice').hidden = true;

    const connections = [];
    function lane(title, caption, edges, side) {
      if (!laneState[side]) {
        const grouped = new Map();
        for (const edge of edges) {
          const id = side === 'in' ? edge.source : edge.target;
          if (!grouped.has(id)) grouped.set(id, []);
          grouped.get(id).push(edge);
        }
        laneState[side] = {neighbors: [...grouped], page: 0};
      }
      const state = laneState[side], {neighbors} = state;
      const from = state.page * visibleLimit, to = Math.min(from + visibleLimit, neighbors.length);

      const column = add(lanes, 'div', '', 'lane');
      column.dataset.side = side;
      const heading = add(column, 'h3', title, 'lane-heading');
      heading.tabIndex = -1;
      add(heading, 'span', String(neighbors.length), 'lane-count');
      add(column, 'p', caption, 'lane-caption muted');
      if (!neighbors.length) add(column, 'p', side === 'in' ? 'No producers' : 'No consumers', 'muted lane-empty');
      for (const [id, links] of neighbors.slice(from, to)) {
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
      if (neighbors.length > visibleLimit) {
        add(column, 'p', `Showing ${from + 1}–${to} of ${neighbors.length} neighbors.`, 'muted lane-more');
        const pager = add(column, 'div', '', 'lane-pager');
        for (const direction of [-1, 1]) {
          const text = direction < 0 ? 'Previous' : 'Next';
          const button = add(pager, 'button', text, 'show-more');
          button.setAttribute('aria-label', text + (side === 'in' ? ' producers' : ' consumers'));
          button.disabled = direction < 0 ? from === 0 : to === neighbors.length;
          button.onclick = () => {
            state.page += direction;
            draw();
            const lane = $('lanes').querySelector(`.lane[data-side="${side}"]`);
            (lane.querySelector('button.node') ?? lane.querySelector('.lane-heading')).focus();
          };
        }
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
    explained = undefined;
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
  $('list').addEventListener('scroll', () => renderWindow(), {passive: true});
  $('list').addEventListener('keydown', navigateList);
  const resizeList = () => renderWindow(cursor);
  window.addEventListener('resize', resizeList);
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(resizeList);
    observer.observe($('list'));
    observer.observe($('list-unit'));
  }
  $('reveal').onclick = revealSelected;
  for (const id of ['search', 'opcode-filter', 'status-filter']) {
    $(id).addEventListener(id === 'search' ? 'input' : 'change', refreshList);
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

  function explainFinding(finding) {
    if (!finding || circuit.lint?.status !== 'complete') return;
    const root = Number.isInteger(finding.instructionIndex) ? finding.instructionIndex
      : finding.input === undefined ? undefined : 'input:' + finding.input;
    if (root === undefined) return;
    explained = finding;
    closeLint();
    traceMode = $('trace-mode').value = 'forward';
    $('depth-control').hidden = true;
    sliceRoot = root;
    if (typeof root === 'number') select(root);
    else draw();
    $('slice-title').focus();
    vscode.postMessage({type: 'explained', root: String(root)});
  }

  function renderSlice() {
    const direction = traceMode, depth = explained ? sliceBudget : Number($('trace-depth').value);
    const root = sliceRoot;
    const {nodes, omitted, beyondDepth} = computeSlice(root, direction, depth);
    const slice = $('slice'), body = $('slice-body');
    slice.hidden = false;
    body.replaceChildren();
    $('slice-title').textContent = `${direction === 'backward' ? 'Backward' : 'Forward'} slice from ${label(String(root))}`;
    const count = nodes.size - 1;
    if (explained) $('slice-title').textContent = `Why ${label(String(root))} is flagged`;
    const notes = explained ? [count
      ? 'These readers have no decoded path to a constraint, assertion, impact or output. Follow the links to each last reader.'
      : `${label(String(root))} has no reader. The path stops here.`] : [`${count} ${count === 1 ? 'node' : 'nodes'} within depth ${depth}.`];
    if (omitted) notes.push(`At least ${omitted} more not shown: the slice is limited to ${sliceBudget} nodes.`);
    if (beyondDepth) notes.push(`${beyondDepth} ${beyondDepth === 1 ? 'node continues' : 'nodes continue'} beyond depth ${depth}.`);
    if (circuit.status === 'partial') notes.push('Partial decode: the slice can be missing dependencies.');
    $('slice-summary').textContent = notes.join(' ');
    const back = $('slice-back'), recenter = $('slice-recenter');
    back.hidden = typeof root !== 'number' || selected === root;
    recenter.hidden = Boolean(explained) || selected === root;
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
        if (explained) {
          entry.classList.add('finding-path');
          if (!outgoing.has(id)) {
            entry.classList.add('dead-end');
            add(entry, 'strong', 'Path stops here · no readers');
          }
        }
        for (const link of node.via.slice(0, 5)) add(entry, 'small', `${verb} ${label(link.from)} · ${link.text}`);
        if (node.via.length > 5) add(entry, 'small', `${node.via.length - 5} more links`);
      }
    }
    if (!count && !explained) add(body, 'p', direction === 'backward' ? 'No decoded dependencies.' : 'No decoded consumers.', 'muted');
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

  function lowerBound(index) {
    let low = 0, high = matches.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (matches[mid] < index) low = mid + 1; else high = mid;
    }
    return low;
  }
  function indexOfMatch(index) {
    const at = lowerBound(index);
    return matches[at] === index ? at : -1;
  }

  function neighbourMatch(direction) {
    return direction < 0 ? matches[lowerBound(selected) - 1] : matches[lowerBound(selected + 1)];
  }

  function updateNotice() {
    const hidden = !circuit?.instructions.length || indexOfMatch(selected) >= 0;
    $('filter-notice').hidden = hidden;
    if (!hidden) $('filter-notice-text').textContent = `#${selected} is hidden by the current search or filters.`;
  }

  function turnPage(direction) {
    renderWindow((Math.floor(cursor / pageSize) + direction) * pageSize, true);
    $('list').focus();
  }

  function revealSelected() {
    $('search').value = '';
    $('opcode-filter').value = '';
    $('status-filter').value = '';
    refreshList();
    $('list').focus();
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
    sizeList();
    renderWindow(Math.max(0, indexOfMatch(selected)));
    updateNotice();
    if (circuit.instructions.length) draw();
  }

  function sizeList() {
    const total = circuit.instructions.length;
    $('list-count').textContent = filtersActive() ? `${number(matches.length)} / ${number(total)}` : number(total);
    $('list-track').style.setProperty('--count', String(matches.length));
    $('list-track').hidden = !matches.length;
    $('list-empty').hidden = Boolean(matches.length || !total);
    $('pager').hidden = matches.length <= pageSize;
  }

  function instructionOption(position) {
    const index = matches[position], row = circuit.instructions[index];
    const button = document.createElement('button');
    button.className = 'listitem';
    button.id = 'instruction-' + index;
    button.tabIndex = -1;
    button.setAttribute('role', 'option');
    button.setAttribute('aria-posinset', String(position + 1));
    button.setAttribute('aria-setsize', String(matches.length));
    button.setAttribute('aria-selected', 'false');
    const description = [label(String(index))];
    button.dataset.index = String(index);
    add(button, 'span', String(index) + ' ', 'list-index');
    add(button, 'span', row.raw.op, 'list-op');
    if (row.partial) {
      description.push('partial decode');
      add(button, 'span', '!', 'list-warning').setAttribute('aria-hidden', 'true');
    }
    if (row.findings) {
      const warning = row.findings.some(finding => finding.severity === 'warning');
      const marker = add(button, 'span', warning ? '▲' : '●', 'list-lint');
      marker.dataset.severity = warning ? 'warning' : 'info';
      marker.setAttribute('aria-hidden', 'true');
      description.push(warning ? 'lint warning' : 'lint note');
    }
    if (row.change) {
      const marker = add(button, 'span', {added: '+', removed: '−', changed: '~'}[row.change], 'list-change');
      marker.dataset.change = row.change;
      marker.setAttribute('aria-hidden', 'true');
      description.push(row.change);
    }
    button.title = description.join(', ');
    button.setAttribute('aria-label', [button.textContent.trim(), ...description.slice(1)].join(', '));
    button.onclick = () => { select(index); $('list').focus({preventScroll: true}); };
    return button;
  }

  function listMetrics() {
    const list = $('list'), unit = $('list-unit').getBoundingClientRect();
    const horizontal = window.getComputedStyle($('list-track')).flexDirection === 'row';
    // A hidden or unlaid-out panel can keep its logical cursor until ResizeObserver reports geometry.
    const size = horizontal ? unit.width : unit.height;
    const viewport = horizontal ? list.clientWidth : list.clientHeight;
    return {horizontal, stride: size || 1, extent: viewport || size || 1,
      measured: size > 0 && viewport > 0, offset: horizontal ? 'scrollLeft' : 'scrollTop'};
  }

  function renderWindow(target = -1, alignStart = false) {
    if (!circuit) return;
    const list = $('list'), rows = $('list-window'), length = matches.length;
    const {horizontal, stride, extent, measured, offset} = listMetrics();
    list.setAttribute('aria-orientation', horizontal ? 'horizontal' : 'vertical');
    if (target >= 0 && length) {
      cursor = Math.min(target, length - 1);
      const start = cursor * stride, end = start + stride;
      if (alignStart || start < list[offset]) list[offset] = start;
      else if (end > list[offset] + extent) list[offset] = end - extent;
    }
    const scroll = Math.max(0, Math.min(measured ? list[offset] : cursor * stride, length * stride - extent));
    const firstVisible = Math.min(length, Math.floor(scroll / stride));
    const pastVisible = Math.min(length, Math.ceil((scroll + extent) / stride));
    if (cursor < firstVisible || cursor >= pastVisible) cursor = firstVisible;
    const overscan = 3;
    const start = Math.max(0, firstVisible - overscan), end = Math.min(length, pastVisible + overscan);
    if (renderedMatches !== matches || start >= renderedTo || end <= renderedFrom) {
      rows.replaceChildren();
      renderedMatches = matches;
      renderedFrom = renderedTo = start;
    }
    while (renderedFrom < start) { rows.firstElementChild.remove(); renderedFrom++; }
    while (renderedTo > end) { rows.lastElementChild.remove(); renderedTo--; }
    while (renderedFrom > start) rows.prepend(instructionOption(--renderedFrom));
    while (renderedTo < end) rows.append(instructionOption(renderedTo++));
    rows.style.setProperty('--start', String(start));
    const previous = rows.querySelector('[aria-current]'), current = $('instruction-' + selected);
    if (previous && previous !== current) {
      previous.removeAttribute('aria-current');
      previous.setAttribute('aria-selected', 'false');
    }
    if (current && current !== previous) { current.setAttribute('aria-current', 'true'); current.setAttribute('aria-selected', 'true'); }
    const priorActive = rows.querySelector('[data-active]');
    const active = $('instruction-' + matches[cursor]);
    if (priorActive !== active) {
      priorActive?.removeAttribute('data-active');
      active?.setAttribute('data-active', '');
    }
    if (active) list.setAttribute('aria-activedescendant', active.id);
    else list.removeAttribute('aria-activedescendant');
    const from = Math.floor(cursor / pageSize) * pageSize;
    const pageStatus = matches.length
      ? `${number(from + 1)}–${number(Math.min(from + pageSize, length))} of ${number(length)}` : '';
    if ($('page-status').textContent !== pageStatus) $('page-status').textContent = pageStatus;
    $('page-prev').disabled = from === 0;
    $('page-next').disabled = from + pageSize >= length;
  }

  function navigateList(event) {
    if (!matches.length || event.altKey || event.ctrlKey || event.metaKey) return;
    let position = cursor;
    switch (event.key) {
      case 'ArrowUp': case 'ArrowLeft': position--; break;
      case 'ArrowDown': case 'ArrowRight': position++; break;
      case 'Home': position = 0; break;
      case 'End': position = matches.length - 1; break;
      case 'PageUp': case 'PageDown': {
        const {extent, stride} = listMetrics();
        position += (event.key === 'PageUp' ? -1 : 1) * Math.max(1, Math.floor(extent / stride));
        break;
      }
      case 'Enter': case ' ': break;
      default: return;
    }
    event.preventDefault();
    select(matches[Math.max(0, Math.min(position, matches.length - 1))]);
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
      actions.append(' · ');
      const why = add(actions, 'button', 'Explain finding', 'lint-jump');
      why.type = 'button';
      why.setAttribute('aria-label', 'Explain finding · ' + finding.message);
      why.onclick = () => explainFinding(finding);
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
      if (explained) {
        traceMode = $('trace-mode').value = 'hop';
        $('depth-control').hidden = true;
      }
      explained = undefined;
      sliceRoot = Math.max(0, Math.min(message.selected ?? 0, circuit.instructions.length - 1));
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
      cursor = 0; selected = 0; lastReported = -1;
      laneState = {}; detailsExpanded = false;
      computeMatches();
      $('file').textContent = message.name;
      $('file').hidden = false;
      $('artifact-meta').hidden = false;
      $('version').textContent = `ZKIR ${circuit.version}`;
      const status = $('decode-status');
      status.textContent = circuit.status === 'partial' ? 'Partial decode' : 'Structural decode complete';
      status.dataset.status = circuit.status;
      sizeList();
      select(message.selected ?? 0);
      if (message.explain) explainFinding(message.explain);
    } else if (message.type === 'select' && circuit) {
      if (explained && !message.explain) {
        explained = undefined;
        traceMode = $('trace-mode').value = 'hop';
        $('depth-control').hidden = true;
      }
      sliceRoot = message.selected;
      select(message.selected);
      if (message.explain) explainFinding(message.explain);
    }
    else if (message.type === 'copyResult' && message.index === selected) {
      $('copy-status').textContent = message.ok ? 'Copied' : 'Could not copy. Select the JSON to copy it manually.';
    }
  });
  vscode.postMessage({type: 'ready'});
})();
