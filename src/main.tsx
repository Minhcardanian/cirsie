import {useMemo, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ReactFlow, Background, Controls, type Node, type Edge} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {version} from '../package.json';
import {alignmentDescription, analysisJson, analyzeArtifact, compareArtifacts, comparisonMarkdown} from './analysis.js';
import {traceFinding} from './trace.js';
import {checkArtifactSize} from './parser.js';
import './style.css';

type Analysis = Awaited<ReturnType<typeof analyzeArtifact>>;
type Comparison = ReturnType<typeof compareArtifacts>;
const pageSize = 200;
const graphLimit = 40;

function download(filename: string, body: string, type: string) {
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(new Blob([body], {type}));
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
}

type Side = 'baseline' | 'candidate';

function Compare({baseline, candidate, result, onClose, onInspect}: {
  baseline: Analysis; candidate: Analysis; result: Comparison; onClose: () => void; onInspect: (side: Side, index: number) => void;
}) {
  const {counts, fallback, changes, histogramDelta, coverage, metadata, provenance} = result;
  const largestDelta = histogramDelta.reduce((n, d) => Math.max(n, Math.abs(d.delta)), 1);
  const changePage = 100;
  const [changeStart, setChangeStart] = useState(0);
  const {inputs, outputs, commitment, version: zkir} = metadata;
  const flag = (changed: boolean | null) => changed === null ? 'not comparable' : changed ? 'changed' : 'unchanged';
  const inputText = inputs.basis === 'count' ? `${inputs.before} → ${inputs.after} (count only)` : flag(inputs.changed) + (inputs.reordered ? ' (reordered)' : '');
  const outputText = outputs.status === 'compared' ? flag(outputs.changed)
    : `unavailable in ${outputs.unavailable}`;
  const provenanceText = provenance.state === 'identical-bytes' ? 'Byte-identical'
    : provenance.state === 'content-identical' ? 'Same content, formatting differs'
      : result.fieldsMatch ? 'Compared fields match; hashes differ' : 'Content differs';
  return <section className="comparison">
    <div className="comparetitle">
      <div><h3>Build comparison</h3><p>{baseline.artifact.name} → {candidate.artifact.name}</p></div>
      <div className="header-actions">
        <button onClick={() => download('Circuit-comparison.md', comparisonMarkdown(baseline, candidate, result), 'text/markdown')}>
          Export Markdown
        </button>
        <button onClick={onClose}>Close comparison</button>
      </div>
    </div>
    <p>Alignment: {alignmentDescription(result).replace(/\.?$/, '.')}{fallback ? ' Insertions in those sections can shift later instructions.' : ''}
      {' '}Decoder coverage {coverage.baseline} → {coverage.candidate}.</p>
    <div className="metrics">
      <div><small>INSTRUCTIONS</small><b>{baseline.summary.instructions} → {candidate.summary.instructions}</b></div>
      <div><small>ZKIR VERSION</small><b>{baseline.artifact.zkirVersion} → {candidate.artifact.zkirVersion}</b></div>
      <div><small>MATCHED</small><b>{counts.matched}</b></div>
      <div><small>ADDED / REMOVED</small><b>{counts.added} / {counts.removed}</b></div>
      {fallback && <div><small>POSITIONAL DIFFERENCES</small><b>{counts.positionalDifferences}</b></div>}
      <div><small>INPUTS</small><b>{inputText}</b></div>
      <div><small>OUTPUT TYPES</small><b>{outputText}</b></div>
      <div><small>COMMITMENT</small><b>{String(commitment.before)} → {String(commitment.after)} ({flag(commitment.changed)})</b></div>
      <div><small>PROVENANCE</small><b>{provenanceText}</b></div>
      <div><small>NEW LINT FINDINGS</small><b>{result.lint.newFindings === null ? 'not run' : result.lint.newFindings.length}</b></div>
    </div>
    {zkir.changed && <p>ZKIR version changed: {zkir.before} → {zkir.after}.</p>}
    {changes.length === 0 && <p>No instruction differences.</p>}
    <h4>Opcode count changes</h4>
    {histogramDelta.length ? <div className="opcounts">{histogramDelta.slice(0, 100).map(({opcode, before, after, delta}) =>
      <div key={opcode}><code>{opcode}</code><span>{before} → {after}</span><b>{delta > 0 ? '+' : ''}{delta}</b><meter min={0} max={largestDelta} value={Math.abs(delta)} aria-label={`${opcode} absolute count change`}/></div>
    )}</div> : <p>No opcode count changes.</p>}
    {histogramDelta.length > 100 && <p>Showing the first 100 opcode changes.</p>}
    <details>
      <summary>Inspect instruction changes ({changes.length})</summary>
      {changes.length > changePage && <nav className="pager" aria-label="Instruction change pages">
        <button disabled={changeStart === 0} onClick={() => setChangeStart(Math.max(0, changeStart - changePage))}>Previous</button>
        <span>{changeStart + 1}–{Math.min(changeStart + changePage, changes.length)} of {changes.length}</span>
        <button disabled={changeStart + changePage >= changes.length} onClick={() => setChangeStart(changeStart + changePage)}>Next</button>
      </nav>}
      {changes.slice(changeStart, changeStart + changePage).map(({beforeIndex, afterIndex}) => {
        const before = beforeIndex === null ? undefined : baseline.instructions[beforeIndex].raw;
        const after = afterIndex === null ? undefined : candidate.instructions[afterIndex].raw;
        return <div className="diff" key={`${beforeIndex}:${afterIndex}`}>
          <div className="diff-links">
            {beforeIndex !== null && <button className="linklike" onClick={() => onInspect('baseline', beforeIndex)}>Baseline #{beforeIndex}</button>}
            {afterIndex !== null && <button className="linklike" onClick={() => onInspect('candidate', afterIndex)}>Candidate #{afterIndex}</button>}
          </div>
          <pre>{before ? JSON.stringify(before, null, 2) : '—'}</pre>
          <pre>{after ? JSON.stringify(after, null, 2) : '—'}</pre>
        </div>;
      })}

    </details>
  </section>;
}

async function readFile(file: File) {
  checkArtifactSize(file.size);
  return analyzeArtifact(new Uint8Array(await file.arrayBuffer()), file.name, version);
}

async function readExample(name: string) {
  const response = await fetch(`${import.meta.env.BASE_URL}examples/${name}`);
  if (!response.ok) throw Error(`Could not load ${name}.`);
  return analyzeArtifact(new Uint8Array(await response.arrayBuffer()), name, version);
}

function App() {
  const [baseline, setBaseline] = useState<Analysis>();
  const [candidate, setCandidate] = useState<Analysis>();
  const [error, setError] = useState('');
  const [compareError, setCompareError] = useState('');
  const [selected, setSelected] = useState(0);
  const [side, setSide] = useState<Side>('baseline');
  const [explained, setExplained] = useState<number>();
  const graphHeading = useRef<HTMLHeadingElement>(null);
  const inspected = side === 'candidate' && candidate ? candidate : baseline;
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const [page, setPage] = useState(0);
  const baselineRequest = useRef(0), candidateRequest = useRef(0);

  const result = useMemo(() => baseline && candidate ? compareArtifacts(baseline, candidate) : undefined,
    [baseline, candidate]);
  const searchIndex = useMemo(() => inspected?.instructions.map(row => ({
    ...row, searchText: `${row.index} ${JSON.stringify(row.raw)}`.toLowerCase(),
  })) ?? [], [inspected]);
  const filtered = useMemo(() => {
    const query = search.toLowerCase();
    return searchIndex.filter(row => (!filter || row.opcode === filter) && row.searchText.includes(query));
  }, [searchIndex, filter, search]);

  const graph = useMemo(() => {
    const nodes: Node[] = [], edges: Edge[] = [];
    const finding = explained === undefined ? undefined : inspected?.lint.findings[explained];
    if (inspected && finding) {
      const path = traceFinding(inspected, finding);
      const readers = new Set(inspected.edges.map(e => e.source));
      const columns = new Map<number, number>();
      for (const node of path.nodes) {
        const y = columns.get(node.depth) ?? 0;
        columns.set(node.depth, y + 1);
        const ends = !readers.has(node.id);
        const label = 'input' in node ? 'Input ' + node.input : '#' + node.index + ' ' + node.opcode;
        nodes.push({id: node.id, position: {x: node.depth * 220, y: y * 75}, className: ends ? 'dead-end' : 'finding-path',
          data: {label: label + (ends ? ' · no readers' : '')}});
      }
      for (const [i, edge] of path.edges.slice(0, 120).entries()) edges.push({...edge, id: String(i)});
      const limited = path.truncated || path.beyondDepth || path.edges.length > edges.length;
      const explanation = nodes.length === 1 ? 'No instruction reads this value. The path stops here.'
        : 'No path reaches a constraint, assertion, impact or output. The last readers are marked.';
      return {nodes, edges, omitted: 0, explanation: explanation + (limited ? ' Showing up to 80 nodes and 120 connections.' : '')};
    }
    if (!inspected?.instructions[selected]) return {nodes, edges, omitted: 0};
    const id = String(selected);
    const incoming = inspected.edges.filter(edge => edge.target === id);
    const outgoing = inspected.edges.filter(edge => edge.source === id);
    const relevant = [...incoming.slice(0, graphLimit), ...outgoing.slice(0, graphLimit)];
    const producers = new Set(incoming.map(edge => edge.source));
    const ids = new Set([id, ...relevant.flatMap(edge => [edge.source, edge.target])]);
    let left = 0, right = 0;
    for (const nodeId of ids) {
      const isSelected = nodeId === id;
      const isProducer = producers.has(nodeId);
      const input = nodeId.startsWith('input:');
      nodes.push({
        id: nodeId,
        position: {x: isSelected ? 340 : isProducer ? 0 : 680, y: isSelected ? 0 : 70 * (isProducer ? left++ : right++)},
        data: {label: input ? `Input ${nodeId.slice(6)}` : `#${nodeId} ${inspected.instructions[Number(nodeId)].opcode}`},
      });
    }
    relevant.forEach((edge, index) => edges.push({...edge, id: String(index)}));
    return {nodes, edges, omitted: incoming.length + outgoing.length - edges.length};
  }, [inspected, selected, explained]);

  async function open(file?: File, examples = false) {
    if (!file && !examples) return;
    const request = ++baselineRequest.current;
    setError('');
    try {
      const [next, reference] = file ? [await readFile(file), undefined]
        : await Promise.all([readExample('baseline.zkir'), readExample('changed.zkir')]);
      if (request !== baselineRequest.current) return;
      candidateRequest.current++;
      setExplained(undefined);
      setSide('baseline');
      setBaseline(next);
      setCandidate(reference);
      setSelected(0);
      setSearch('');
      setFilter('');
      setPage(0);
      setCompareError('');
    } catch (failure) {
      if (request === baselineRequest.current) setError((failure as Error).message);
    }
  }

  async function compare(file?: File) {
    if (!file) return;
    const request = ++candidateRequest.current;
    setCompareError('');
    try {
      const next = await readFile(file);
      if (request === candidateRequest.current) { setExplained(undefined); setSide('baseline'); setCandidate(next); setSelected(0); setPage(0); }
    } catch (failure) {
      if (request === candidateRequest.current) setCompareError((failure as Error).message);
    }
  }

  function inspect(side: Side, index: number) {
    setExplained(undefined);
    setSide(side);
    setSelected(index);
    setSearch('');
    setFilter('');
    setPage(Math.floor(index / pageSize));
    requestAnimationFrame(() => graphHeading.current?.focus());
  }
  const current = inspected?.instructions[selected];
  // Strongest finding per instruction, for list markers.
  const lintRows = useMemo(() => {
    const rows = new Map<number, string>();
    for (const {instructionIndex, severity} of inspected?.lint.findings ?? []) {
      if (Number.isInteger(instructionIndex) && rows.get(instructionIndex!) !== 'warning') rows.set(instructionIndex!, severity);
    }
    return rows;
  }, [inspected]);
  return <>
    <header><div><b>Cirsie</b><small>ZKIR EXPLORER · WEB PREVIEW</small></div>
      <div className="header-actions">
        <button className="sample" onClick={() => open(undefined, true)}>Load example comparison</button>
        <label className="upload">Open baseline .zkir <input type="file" accept=".zkir,application/json"
          onChange={event => {void open(event.target.files?.[0]); event.target.value = '';}}/></label>
      </div>
    </header>
    {error && <div className="error" role="alert">{error}</div>}
    {!baseline || !inspected ? <main className="empty">
      <h1>Inspect a ZKIR circuit</h1>
      <p>Open a local ZKIR 2.0, 3.0, 3.1 or 3.2 artifact to inspect its instructions and trace dependencies.</p>
    </main> : <>
      <div className="comparebar">
        <strong>{baseline.artifact.name}</strong>
        <div className="header-actions">
          <button onClick={() => download('Cirsie-analysis.json', analysisJson(baseline, candidate, result), 'application/json')}>
            Export JSON
          </button>
          <label className="compareupload">{candidate ? 'Replace candidate' : 'Open candidate .zkir'}
            <input type="file" accept=".zkir,application/json"
              onChange={event => {void compare(event.target.files?.[0]); event.target.value = '';}}/>
          </label>
        </div>
      </div>
      {compareError && <div className="error" role="alert">{compareError}</div>}
      {candidate && result && <Compare key={`${baseline?.artifact.sha256}:${candidate.artifact.sha256}`} baseline={baseline} candidate={candidate} result={result} onInspect={inspect} onClose={() => {
        candidateRequest.current++;
        setCandidate(undefined);
        setExplained(undefined);
        setSide('baseline');
        setPage(0);
        setSelected(0);
      }}/>}
      <div className="meta">
        <span>ZKIR <b>{inspected.artifact.zkirVersion}</b></span>
        <span><b>{inspected.summary.instructions}</b> instructions</span>
        <span><b>{inspected.summary.inputs.length}</b> inputs</span>
        <span>Commitment {inspected.summary.communicationsCommitment ? 'enabled' : 'disabled'}</span>
        <span>Structural decode {inspected.decoder.status}</span>
        <span>Lint {inspected.lint.status !== 'complete' ? 'not run' : inspected.lint.findings.length
          ? `${inspected.lint.counts.warning} warnings · ${inspected.lint.counts.info} notes` : 'clear'}</span>
      </div>
      {inspected.warnings.length > 0 && <details className="warning" open>
        <summary>{inspected.warnings.length} diagnostics · partial structural decode</summary>
        <ul>{inspected.warnings.slice(0, 50).map((warning, index) => <li key={index}>{warning}</li>)}</ul>
        {inspected.warnings.length > 50 && <p>Showing the first 50 diagnostics. Export JSON for the complete list.</p>}
      </details>}
      {inspected.lint.findings.length > 0 && <details className="lintbox" open={inspected.lint.counts.warning > 0}>
        <summary>{inspected.lint.findings.length} lint findings · values that never reach a constraint, assertion, impact or output</summary>
        <p>Review each finding against the intended circuit behavior.</p>
        <ul>{inspected.lint.findings.slice(0, 100).map((finding, index) => <li key={index} data-severity={finding.severity}>
          <strong>{finding.severity === 'warning' ? 'Warning' : 'Note'}</strong>
          {Number.isInteger(finding.instructionIndex)
            ? <button className="linklike" onClick={() => inspect(side, finding.instructionIndex!)}>{finding.message}</button>
            : <span>{finding.message}</span>}
          <button className="linklike" aria-label={'Explain finding · ' + finding.message} onClick={() => {
            setExplained(index);
            if (finding.instructionIndex !== undefined) setSelected(finding.instructionIndex);
            requestAnimationFrame(() => graphHeading.current?.focus());
          }}>Explain finding</button>
        </li>)}</ul>
        {inspected.lint.findings.length > 100 && <p>Showing the first 100 findings. Export JSON for the complete list.</p>}
      </details>}
      <div className="layout">
        <aside>
          <h3>Instructions <small>{filtered.length}</small></h3>
          <input aria-label="Search instructions" placeholder="Search instructions…" value={search}
            onChange={event => {setSearch(event.target.value); setPage(0);}}/>
          <select aria-label="Filter opcode" value={filter}
            onChange={event => {setFilter(event.target.value); setPage(0);}}>
            <option value="">All opcodes</option>
            {inspected.summary.opcodes.slice(0, 500).map(({opcode}) => <option key={opcode}>{opcode}</option>)}
          </select>
          {inspected.summary.opcodes.length > 500 && <p>Showing the first 500 opcodes. Search for others by name.</p>}
          {filtered.length > pageSize && <div className="comparetitle">
            <button disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
            <span>{page * pageSize + 1}–{Math.min((page + 1) * pageSize, filtered.length)}</span>
            <button disabled={(page + 1) * pageSize >= filtered.length} onClick={() => setPage(page + 1)}>Next</button>
          </div>}
          <div className="list">{filtered.slice(page * pageSize, (page + 1) * pageSize).map(({opcode, index}) =>
            <button aria-current={selected === index ? 'true' : undefined} className={selected === index ? 'active' : ''}
              key={index} onClick={() => {setExplained(undefined); setSelected(index);}}
              aria-label={lintRows.has(index) ? `${index} ${opcode}${lintRows.get(index) === 'warning' ? '▲' : '●'}, lint ${lintRows.get(index)}` : undefined}>
              <span>{index} </span>{opcode}
              {lintRows.has(index) && <i className="lintmark" data-severity={lintRows.get(index)} aria-hidden="true">
                {lintRows.get(index) === 'warning' ? '▲' : '●'}</i>}</button>)}</div>
        </aside>
        <section className="graph">
          <div className="graphhead"><h3 ref={graphHeading} tabIndex={-1}>{candidate ? (side === 'baseline' ? 'Baseline graph' : 'Candidate graph') : 'Dependency graph'}</h3><small>
            {graph.explanation ?? (graph.omitted ? `${graph.omitted} connections omitted from this view` : 'Inputs → selected instruction → consumers')}
            {graph.explanation && <button className="linklike" onClick={() => setExplained(undefined)}>Show one hop</button>}
          </small></div>
          <ReactFlow key={`${inspected.artifact.sha256}:${selected}:${explained ?? 'hop'}`} nodes={graph.nodes} edges={graph.edges}
            fitView nodesDraggable={false} onNodeClick={(_, node) => {
              if (!node.id.startsWith('input:')) setSelected(Number(node.id));
            }}><Background/><Controls/></ReactFlow>
        </section>
        <aside className="detail">
          <h3>Instruction details</h3>
          {current ? <><b>#{selected} · {current.opcode}</b>
            {inspected.lint.findings.filter(finding => finding.instructionIndex === selected).map((finding, index) =>
              <p key={index} className="lintnote" data-severity={finding.severity}>{finding.message}</p>)}<pre>{JSON.stringify(current.raw, null, 2)}</pre></>
            : <p>No instructions in this circuit.</p>}
          <details><summary>Artifact details</summary>
            <pre>{JSON.stringify({...inspected.artifact, decoder: inspected.decoder.revision}, null, 2)}</pre>
            <p>{inspected.summary.inputs.length} inputs. {inspected.summary.outputs?.length ?? 'Unknown number of'} output types.</p>
            <pre>{JSON.stringify({inputs: inspected.summary.inputs.slice(0, 20),
              outputs: inspected.summary.outputs?.slice(0, 20) ?? null}, null, 2)}</pre>
            {(inspected.summary.inputs.length > 20 || (inspected.summary.outputs?.length ?? 0) > 20) &&
              <p>Showing up to 20 items per signature. Export JSON for the full signature.</p>}
          </details>
        </aside>
      </div>
    </>}
  </>;
}

createRoot(document.getElementById('root')!).render(<App/>);
