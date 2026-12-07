// Instruction alignment: a port of compareInstructions in src/compare.js. Instructions match when their
// canonical JSON (keys sorted at every level) is equal.
pub const MAX_ALIGNMENT_CELLS: usize = 2_000_000;

pub struct Comparison {
    pub method: &'static str,
    pub fallback: bool,
    pub matches: Vec<(usize, usize)>,
    pub changes: Vec<(Option<usize>, Option<usize>)>,
    pub anchors: usize,
    pub exact: usize,
    pub positional: usize,
}

// Exact longest common subsequence of a[i0..i1) and b[j0..j1). Deletions win ties.
fn lcs(a: &[u32], b: &[u32], i0: usize, i1: usize, j0: usize, j1: usize, out: &mut Comparison) {
    let (rows, columns) = (i1 - i0, j1 - j0);
    let width = columns + 1;
    let mut lengths = vec![0u32; (rows + 1) * width];
    for i in (0..rows).rev() {
        for j in (0..columns).rev() {
            lengths[i * width + j] = if a[i0 + i] == b[j0 + j] {
                1 + lengths[(i + 1) * width + j + 1]
            } else {
                lengths[(i + 1) * width + j].max(lengths[i * width + j + 1])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    while i < rows || j < columns {
        if i < rows && j < columns && a[i0 + i] == b[j0 + j] {
            out.matches.push((i0 + i, j0 + j));
            i += 1;
            j += 1;
        } else if i == rows || (j < columns && lengths[i * width + j + 1] > lengths[(i + 1) * width + j]) {
            out.changes.push((None, Some(j0 + j)));
            j += 1;
        } else {
            out.changes.push((Some(i0 + i), None));
            i += 1;
        }
    }
}

fn positional(a: &[u32], b: &[u32], i0: usize, i1: usize, j0: usize, j1: usize, out: &mut Comparison) {
    for k in 0..(i1 - i0).max(j1 - j0) {
        let before = if i0 + k < i1 { Some(i0 + k) } else { None };
        let after = if j0 + k < j1 { Some(j0 + k) } else { None };
        match (before, after) {
            (Some(x), Some(y)) if a[x] == b[y] => out.matches.push((x, y)),
            _ => out.changes.push((before, after)),
        }
    }
}

// Instructions that occur exactly once on each side, reduced to the longest run whose positions increase on both.
fn unique_anchors(a: &[u32], b: &[u32], i0: usize, i1: usize, j0: usize, j1: usize) -> Vec<(usize, usize)> {
    use std::collections::HashMap;
    let positions = |values: &[u32], from: usize, to: usize| {
        let mut seen: HashMap<u32, i64> = HashMap::new();
        for index in from..to {
            let entry = seen.entry(values[index]).or_insert(index as i64);
            if *entry != index as i64 {
                *entry = -1;
            }
        }
        seen
    };
    let (before, after) = (positions(a, i0, i1), positions(b, j0, j1));
    let mut pairs: Vec<(usize, usize)> = Vec::new();
    for i in i0..i1 {
        if before.get(&a[i]) == Some(&(i as i64)) {
            if let Some(&j) = after.get(&a[i]) {
                if j >= 0 {
                    pairs.push((i, j as usize));
                }
            }
        }
    }
    let mut tails: Vec<usize> = Vec::new();
    let mut previous = vec![usize::MAX; pairs.len()];
    for k in 0..pairs.len() {
        let low = tails.partition_point(|&t| pairs[t].1 < pairs[k].1);
        previous[k] = if low > 0 { tails[low - 1] } else { usize::MAX };
        if low == tails.len() { tails.push(k) } else { tails[low] = k }
    }
    let mut anchors = Vec::new();
    let mut k = tails.last().copied().unwrap_or(usize::MAX);
    while k != usize::MAX {
        anchors.push(pairs[k]);
        k = previous[k];
    }
    anchors.reverse();
    anchors
}

/// Aligns two lists of instruction identities in order, as compareInstructions does.
pub fn compare(a: &[u32], b: &[u32], max_cells: usize) -> Comparison {
    let mut out = Comparison { method: "", fallback: false, matches: Vec::new(), changes: Vec::new(), anchors: 0, exact: 0, positional: 0 };
    let (mut start, mut end_a, mut end_b) = (0, a.len(), b.len());
    while start < end_a && start < end_b && a[start] == b[start] {
        out.matches.push((start, start));
        start += 1;
    }
    let mut suffix = Vec::new();
    while end_a > start && end_b > start && a[end_a - 1] == b[end_b - 1] {
        end_a -= 1;
        end_b -= 1;
        suffix.push((end_a, end_b));
    }
    let fits = |i0: usize, i1: usize, j0: usize, j1: usize| (i1 - i0 + 1) as u128 * (j1 - j0 + 1) as u128 <= max_cells as u128;
    let section = |out: &mut Comparison, i0: usize, i1: usize, j0: usize, j1: usize| {
        if i0 == i1 && j0 == j1 {
            return;
        }
        if fits(i0, i1, j0, j1) {
            lcs(a, b, i0, i1, j0, j1, out);
            out.exact += 1;
        } else {
            positional(a, b, i0, i1, j0, j1, out);
            out.positional += 1;
        }
    };
    if fits(start, end_a, start, end_b) {
        section(&mut out, start, end_a, start, end_b);
    } else {
        let (mut i, mut j) = (start, start);
        for (anchor_a, anchor_b) in unique_anchors(a, b, start, end_a, start, end_b) {
            section(&mut out, i, anchor_a, j, anchor_b);
            out.matches.push((anchor_a, anchor_b));
            out.anchors += 1;
            i = anchor_a + 1;
            j = anchor_b + 1;
        }
        section(&mut out, i, end_a, j, end_b);
    }
    suffix.reverse();
    out.matches.extend(suffix);
    out.fallback = out.positional > 0;
    out.method = if out.fallback && out.anchors == 0 && out.exact == 0 { "positional" } else if out.anchors > 0 { "anchored" } else { "sequence" };
    out
}
