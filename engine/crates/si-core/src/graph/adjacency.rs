//! One flat immutable base with a bounded set of whole-row replacements.
//! No delta chain. An empty replacement masks a deleted row. The reverse
//! rows are patched in source order, the same order as a full transpose.
use super::{Columns, EdgeHalf, Graph};
use rustc_hash::{FxHashMap, FxHashSet};
use std::sync::{Arc, OnceLock};

#[derive(Default)]
pub struct Csr {
    pub out_off: Vec<u32>,
    pub out: Vec<EdgeHalf>,
    pub in_off: Vec<u32>,
    pub inc: Vec<EdgeHalf>,
    pub(crate) out_columns: Columns,
    pub(crate) in_columns: Columns,
}

#[derive(Default)]
pub(crate) struct Overlay {
    outgoing: Rows,
    incoming: Rows,
    count: usize,
    // Only persistence and clients explicitly requesting raw CSR need this.
    flat: OnceLock<Arc<Csr>>,
}

type Rows = FxHashMap<u32, Arc<Row>>;
type Adj<'a> = (&'a [EdgeHalf], &'a Columns, usize);

struct Row {
    edges: Vec<EdgeHalf>,
    columns: Columns,
}

impl Row {
    fn new(data: &[(EdgeHalf, u32)]) -> Arc<Self> {
        let mut columns = Columns::new(data.len());
        let edges = data.iter().enumerate().map(|(i, &(edge, c))| {
            columns.set(i, c);
            edge
        }).collect();
        Arc::new(Self { edges, columns })
    }
}

impl Csr {
    fn row(&self, sym: u32, out: bool) -> Adj<'_> {
        let (idx, edges, columns) = if out {
            (&self.out_off, &self.out, &self.out_columns)
        } else {
            (&self.in_off, &self.inc, &self.in_columns)
        };
        let start = idx[sym as usize] as usize;
        (&edges[start..idx[sym as usize + 1] as usize], columns, start)
    }

    pub(super) fn bytes(&self) -> usize {
        (self.out_off.len() + self.in_off.len()) * 4 + (self.out.len() + self.inc.len()) * 8
            + self.out_columns.bytes() + self.in_columns.bytes()
    }
}

impl std::ops::Deref for Graph {
    type Target = Csr;
    fn deref(&self) -> &Self::Target {
        match &self.overlay {
            Some(delta) => delta.flat.get_or_init(|| Arc::new(self.flatten())),
            None => &self.base,
        }
    }
}

impl Graph {
    // Once the serializer has requested a contiguous view, keep just that
    // view, without retaining the old base and the replacement rows as well.
    pub(crate) fn compact_if_flat(&mut self) {
        if let Some(flat) = self.overlay.as_ref().and_then(|d| d.flat.get()) {
            self.base = flat.clone();
            self.overlay = None;
        }
    }

    pub fn edge_count(&self) -> usize {
        self.overlay.as_ref().map_or(self.base.out.len(), |o| o.count)
    }

    pub(super) fn row(&self, sym: u32, out: bool) -> Adj<'_> {
        if let Some(d) = &self.overlay {
            if let Some(row) = (if out { &d.outgoing } else { &d.incoming }).get(&sym) {
                return (&row.edges, &row.columns, 0);
            }
        }
        self.base.row(sym, out)
    }

    pub(super) fn edge_bytes(&self) -> usize {
        let Some(d) = &self.overlay else { return self.base.bytes() };
        self.base.bytes() + d.flat.get().map_or(0, |g| g.bytes())
            + d.outgoing.values().chain(d.incoming.values()).map(|r| r.edges.len()*8 + r.columns.bytes() + 96).sum::<usize>()
    }

    fn flatten(&self) -> Csr {
        let collect = |out| {
            let mut offsets = Vec::with_capacity(self.syms.len()+1);
            let mut edges = Vec::with_capacity(self.edge_count());
            let mut columns = Columns::new(self.edge_count());
            for sym in 0..self.syms.len() as u32 {
                let (row, cols, index) = self.row(sym, out);
                offsets.push(edges.len() as u32);
                for i in 0..row.len() { columns.set(edges.len()+i, cols.get(index+i)); }
                edges.extend_from_slice(row);
            }
            offsets.push(edges.len() as u32);
            (offsets, edges, columns)
        };
        let (out_off, out, out_columns) = collect(true);
        let (in_off, inc, in_columns) = collect(false);
        Csr { out_off, out, out_columns, in_off, inc, in_columns }
    }

    /// The last-link stamp must be identical after saving and reloading the
    /// flat graph. Hash the effective offsets without materializing all edges.
    pub(crate) fn offsets_digest(&self) -> u64 {
        *self.degree_hash.get_or_init(|| {
            let Some(d) = &self.overlay else {
                return xxhash_rust::xxh3::xxh3_64(bytemuck::cast_slice(&self.base.out_off));
            };
            let mut off = self.base.out_off.clone();
            let mut rows: Vec<_> = d.outgoing.iter().collect();
            rows.sort_unstable_by_key(|r| *r.0);
            let mut start = 0;
            let mut shift = 0i64;
            for (&sym, row) in rows {
                let end = sym as usize + 1;
                for v in &mut off[start..end] { *v = (*v as i64 + shift) as u32; }
                start = end;
                shift += row.edges.len() as i64 - self.base.row(sym, true).0.len() as i64;
            }
            for v in &mut off[start..] { *v = (*v as i64 + shift) as u32; }
            xxhash_rust::xxh3::xxh3_64(bytemuck::cast_slice(&off))
        })
    }

    pub(crate) fn replaced_rows<'a>(&self, old: &Graph,
        edits: impl Iterator<Item = (std::ops::Range<u32>, &'a [[u32;4]])>) -> Option<(Arc<Csr>, Box<Overlay>)> {
        if self.syms.len() != old.syms.len() || old.edge_count() < 1024 { return None; }
        let budget = (old.edge_count() / 4).min(262_144);
        let mut affected = FxHashSet::default();
        let mut updates: FxHashMap<u32, Vec<(EdgeHalf, u32)>> = FxHashMap::default();
        let mut work = 0;
        for (sources, edges) in edits {
            work += sources.len() + edges.len();
            if work > budget { return None; }
            for &[from, to, meta, column] in edges {
                if !sources.contains(&from) { return None; }
                updates.entry(from).or_default().push((EdgeHalf { other: to, meta }, column));
            }
            for from in sources {
                let row = updates.entry(from).or_default();
                let same = old.refs_from(from).len() == row.len() && old.sites_from(from).zip(row.iter())
                    .all(|((e,c),(next,col))| e.other == next.other && e.meta == next.meta && c == *col);
                if same { updates.remove(&from); continue; }
                affected.extend(old.refs_from(from).iter().map(|e| e.other));
                affected.extend(row.iter().map(|(e,_)| e.other));
            }
        }
        let mut d = Overlay { count: old.edge_count(), ..Default::default() };
        let base = match &old.overlay {
            Some(prev) if prev.flat.get().is_none() => {
                d.outgoing = prev.outgoing.clone();
                d.incoming = prev.incoming.clone();
                old.base.clone()
            }
            Some(prev) => prev.flat.get().unwrap().clone(),
            None => old.base.clone(),
        };
        let mut incoming = FxHashMap::default();
        for to in affected {
            work += old.refs_to(to).len();
            if work > budget { return None; }
            let kept: Vec<_> = old.sites_to(to).filter(|(e, _)| !updates.contains_key(&e.other))
                .map(|(e,c)| (*e,c)).collect();
            incoming.insert(to, kept);
        }
        for (from, row) in updates {
            d.count = d.count - old.refs_from(from).len() + row.len();
            for (e,col) in &row {
                incoming.get_mut(&e.other).unwrap().push((EdgeHalf { other: from, meta: e.meta }, *col));
            }
            d.outgoing.insert(from, Row::new(&row));
        }
        for (to, mut row) in incoming {
            row.sort_by_key(|(e,_)| e.other);
            d.incoming.insert(to, Row::new(&row));
        }
        if d.outgoing.values().chain(d.incoming.values()).map(|r| 10 + r.edges.len()).sum::<usize>() > budget {
            return None;
        }
        Some((base, Box::new(d)))
    }
}
