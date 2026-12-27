// Modified for Source Onsight. See NOTICE for upstream attribution and changes.
//! The linked graph in CSR form, its on-disk format, and O(degree) queries.

use crate::model::{EdgeHalf, FileRec, Sym};
use bytemuck::Pod;
mod adjacency;
pub use adjacency::Csr;
use std::io::{self, Read, Write};
use std::path::Path;

const MAGIC: &[u8; 8] = b"SIGRAPH3";

/// All arrays are flat and integer-only. Names are sorted, so a name id is
/// also its lexicographic rank: lookup is a binary search with no hash table,
/// and prefix search is a contiguous range.
#[derive(Default)]
pub struct Graph {
    // UTF-8 is validated once on load. Avoid validating the same symbol
    // again on every graph lookup and every keystroke of a search.
    pub str_bytes: String,
    pub(crate) search_masks: std::sync::OnceLock<Vec<u32>>,
    pub(crate) qualifier: std::sync::OnceLock<Qualifier>,
    pub str_off: Vec<u32>,
    pub files: Vec<FileRec>,
    pub syms: Vec<Sym>,
    /// name id -> symbol ids (CSR).
    pub by_name_off: Vec<u32>,
    pub by_name: Vec<u32>,
    pub(crate) base: std::sync::Arc<Csr>,
    pub(crate) overlay: Option<Box<adjacency::Overlay>>,
    pub(crate) degree_hash: std::sync::OnceLock<u64>,
    /// C++: (symbol, the scope it is in as written, a name id), of those
    /// that are in one, by symbol. (A few among millions in a C tree with
    /// a C++ file or two: kept only for those.)
    pub owner: Vec<[u32; 2]>,
    /// C++ function signatures or C record scopes (symbol, interned value).
    pub signatures: Vec<[u32; 2]>,
    /// Immutable-object callback targets. Sorted by caller, member,
    /// line and column. Other calls use the conservative member-wide set.
    pub slot_targets: Vec<[u32; 5]>,
}

/// Keep CSR edges at eight bytes. Most source columns fit in a single byte.
/// Zero represents an inferred edge without a source token. Use a sparse
/// sorted overflow table for long lines instead of truncating their columns.
#[derive(Clone, Default)]
pub(crate) struct Columns {
    short: Vec<u8>,
    long: Vec<[u32; 2]>,
}

impl Columns {
    pub fn new(n: usize) -> Self {
        Self { short: vec![0; n], long: Vec::new() }
    }

    pub fn set(&mut self, i: usize, column: u32) {
        let c = column.wrapping_add(1);
        if c >= 255 {
            self.long.push([i as u32, column]);
            self.short[i] = 255;
        } else {
            self.short[i] = c as u8;
        }
    }

    pub fn finish(&mut self) {
        self.long.sort_unstable();
    }

    pub fn get(&self, i: usize) -> u32 {
        match self.short[i] {
            255 => self.long[self.long.binary_search_by_key(&(i as u32), |v| v[0]).expect("overflow column")][1],
            c => (c as u32).wrapping_sub(1),
        }
    }

    fn valid(&self, n: usize) -> bool {
        self.short.len() == n && self.long.len() == self.short.iter().filter(|&&v| v == 255).count()
            && self.long.windows(2).all(|w| w[0][0] < w[1][0])
            && self.long.iter().all(|p| self.short.get(p[0] as usize) == Some(&255))
    }

    fn bytes(&self) -> usize {
        self.short.len() + self.long.len() * 8
    }

    pub(crate) fn save(&self, w: &mut impl Write) -> io::Result<()> {
        write_vec(w, &self.short)?;
        write_vec(w, &self.long)
    }

    pub(crate) fn read(r: &mut (impl Read + io::Seek)) -> io::Result<Self> {
        Ok(Self { short: read_vec(r)?, long: read_vec(r)? })
    }
}

/// Names a C++ symbol with the classes it is in, not the namespaces:
/// `DBImpl::Get`, `Writer::Rep::~Rep`.
pub struct Qualifier {
    /// Names that are namespaces and no class.
    namespaces: rustc_hash::FxHashSet<u32>,
}

impl Qualifier {
    pub fn new(g: &Graph) -> Self {
        use crate::model::kind;
        let mut namespaces = rustc_hash::FxHashSet::default();
        if !g.owner.is_empty() {
            for s in g.syms.iter().filter(|s| s.kind == kind::NAMESPACE) {
                namespaces.insert(s.name);
            }
            namespaces.retain(|&n| !g.syms_named(n).iter().any(|&c| matches!(g.syms[c as usize].kind, kind::CLASS | kind::STRUCT | kind::UNION)));
        }
        Qualifier { namespaces }
    }

    /// The classes of a scope as written (`leveldb::DBImpl` → `DBImpl`).
    pub fn classes<'g>(&self, g: &'g Graph, scope: u32) -> &'g str {
        let mut s = g.name(scope);
        while let Some((first, rest)) = s.split_once("::") {
            match g.name_id(first) {
                Some(id) if self.namespaces.contains(&id) => s = rest,
                _ => break,
            }
        }
        // (A scope all namespaces: `ns::f`, no member.)
        match g.name_id(s) {
            Some(id) if self.namespaces.contains(&id) && !s.contains("::") => "",
            _ => s,
        }
    }

    pub fn name<'g>(&self, g: &'g Graph, sym: u32) -> std::borrow::Cow<'g, str> {
        let name = g.sym_name(sym);
        if g.syms[sym as usize].kind == crate::model::kind::FIELD { return name.into(); }
        match g.owner_of(sym) {
            Some(o) => match self.classes(g, o) {
                "" => name.into(),
                classes => format!("{classes}::{name}").into(),
            },
            None => name.into(),
        }
    }
}

pub(crate) fn write_vec<T: Pod, W: Write>(w: &mut W, v: &[T]) -> io::Result<()> {
    let bytes: &[u8] = bytemuck::cast_slice(v);
    w.write_all(&(bytes.len() as u64).to_le_bytes())?;
    w.write_all(bytes)
}

fn invalid() -> io::Error { io::Error::new(io::ErrorKind::InvalidData, "invalid index table") }

pub(crate) fn offsets_valid(offsets: &[u32], records: usize, length: usize) -> bool {
    offsets.len() == records + 1 && offsets.first() == Some(&0)
        && offsets.last().map(|n| *n as usize) == Some(length)
        && offsets.windows(2).all(|pair| pair[0] <= pair[1])
}

pub(crate) fn read_vec<T: Pod, R: Read + io::Seek>(r: &mut R) -> io::Result<Vec<T>> {
    let mut len = [0u8; 8];
    r.read_exact(&mut len)?;
    let bytes = u64::from_le_bytes(len);
    let stride = std::mem::size_of::<T>() as u64;
    let pos = r.stream_position()?;
    let remaining = r.seek(io::SeekFrom::End(0))?.saturating_sub(pos);
    if bytes > remaining || bytes % stride != 0 || bytes / stride > u32::MAX as u64 {
        return Err(invalid());
    }
    r.seek(io::SeekFrom::Start(pos))?;
    let n = (bytes / stride) as usize;
    let mut v = Vec::new();
    v.try_reserve_exact(n).map_err(|_|invalid())?;
    v.resize(n, T::zeroed());
    r.read_exact(bytemuck::cast_slice_mut(&mut v))?;
    Ok(v)
}

impl Graph {
    /// Namespace classification scans all symbols. Share it across queries
    /// of this graph only, so a relink starts with fresh name IDs.
    pub fn qualifier(&self) -> &Qualifier {
        self.qualifier.get_or_init(|| Qualifier::new(self))
    }

    pub fn n_names(&self) -> usize {
        self.str_off.len().saturating_sub(1)
    }

    pub fn name(&self, id: u32) -> &str {
        let (a, b) = (self.str_off[id as usize] as usize, self.str_off[id as usize + 1] as usize);
        &self.str_bytes[a..b]
    }

    pub fn sym_name(&self, sym: u32) -> &str {
        self.name(self.syms[sym as usize].name)
    }

    /// C++: the scope `sym` is in, as written (`leveldb::DBImpl`).
    pub fn owner_of(&self, sym: u32) -> Option<u32> {
        let at = self.owner.binary_search_by_key(&sym, |o| o[0]).ok()?;
        Some(self.owner[at][1])
    }

    pub fn file_path(&self, file: u32) -> &str {
        self.name(self.files[file as usize].path)
    }

    fn discriminator(&self, sym: u32) -> Option<u32> {
        let i = self.signatures.binary_search_by_key(&sym, |s| s[0]).ok()?;
        Some(self.signatures[i][1])
    }

    /// The nominal record that directly declares a field, if named.
    pub fn field_record(&self, id: u32) -> Option<u32> {
        if self.syms[id as usize].kind != crate::model::kind::FIELD { return None; }
        self.discriminator(id)
    }

    /// The in-memory key of a C++ overload. Unlike a plain arity, this
    /// also distinguishes same-length overloads, scopes and internal linkage.
    pub(crate) fn overload_key(&self, id: u32) -> Option<[u32; 4]> {
        use crate::model::{flag, kind, NONE};
        let s = self.syms[id as usize];
        if s.kind != kind::FUNCTION { return None; }
        Some([s.name, self.owner_of(id).unwrap_or(NONE), self.discriminator(id)?,
            if s.flags & flag::STATIC != 0 { s.file } else { NONE }])
    }

    /// Identity of a declaration, independent of the graph's dense symbol and
    /// name numbers and source line. Keep the comparable parts rather than a
    /// lossy hash: an edit must never rely on a matching hash alone.
    pub fn symbol_id(&self, sym: u32) -> String {
        use crate::model::{flag, kind};
        let s = self.syms[sym as usize];
        let owner = self.owner_of(sym).map(|n| self.name(n));
        let signature = self.discriminator(sym).map(|n| self.name(n));
        let file_scoped = s.flags & flag::STATIC != 0 || !matches!(s.kind, kind::FUNCTION | kind::GLOBAL);
        let file = file_scoped.then(|| self.file_path(s.file));
        // A macro can be redefined. For anonymous records (no usable
        // qualifier), also distinguish occurrences within the same file.
        let ordinal = (s.kind == kind::MACRO || (s.kind == kind::FIELD && owner.is_none() && signature.is_none()))
            .then(|| self.syms_named(s.name).iter().take_while(|&&id| id < sym)
                .filter(|&&id| { let other = self.syms[id as usize]; other.kind == s.kind && other.file == s.file }).count());
        serde_json::to_string(&(s.kind, self.sym_name(sym), owner, signature, file, ordinal)).expect("symbol key")
    }

    /// The same semantic entity in this snapshot. Fields, macros and types
    /// stand alone; a function or global may have multiple declarations.
    pub fn same_symbol(&self, a: u32, b: u32) -> bool {
        use crate::model::{flag, kind};
        if a == b { return true; }
        let (x, y) = (self.syms[a as usize], self.syms[b as usize]);
        x.name == y.name && x.kind == y.kind && matches!(x.kind, kind::FUNCTION | kind::GLOBAL)
            && x.flags & flag::STATIC == y.flags & flag::STATIC
            && (x.flags & flag::STATIC == 0 || x.file == y.file)
            && self.owner_of(a) == self.owner_of(b)
            && self.discriminator(a) == self.discriminator(b)
    }

    /// Match an actual token, including same-line repeats and multiple
    /// declarations on one line. No name-only fallback here: callers may
    /// choose to return weaker candidates for browsing, never for edits.
    pub fn at_token(&self, file: u32, line: u32, column: u32, offset: u32, name: &str) -> Vec<u32> {
        use crate::model::{refkind, NONE};
        let Some(n) = self.name_id(name) else { return Vec::new() };
        let mut result = Vec::new();
        let range = self.file_syms(file);
        let file_sym = range.start;
        let syms = &self.syms[range.start as usize..range.end as usize];
        let end = syms.partition_point(|s| s.line <= line);
        // Try the innermost overlapping definitions, their siblings on
        // this line, and the file (top-level references).
        let mut candidates = (1..end).rev().map(|i| file_sym + i as u32)
            .skip_while(|&id| self.syms[id as usize].end_line < line)
            .take_while(|&id| self.syms[id as usize].end_line >= line)
            .chain(std::iter::once(file_sym));
        for id in &mut candidates {
            let y = self.syms[id as usize];
            if y.name == n && y.offset != NONE && offset == y.offset {
                return vec![id];
            }
            for (e, at) in self.sites_from(id) {
                if at == column && e.line() == line && !matches!(e.kind(), refkind::BIND | refkind::PCALL)
                    && self.syms[e.other as usize].name == n {
                    result.push(e.other);
                }
            }
        }
        result.sort_unstable();
        result.dedup();
        result
    }

    /// First name id whose string is >= `s`.
    fn lower_bound(&self, s: &str) -> u32 {
        let (mut lo, mut hi) = (0u32, self.n_names() as u32);
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if self.name(mid) < s {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo
    }

    pub fn name_id(&self, s: &str) -> Option<u32> {
        let id = self.lower_bound(s);
        ((id as usize) < self.n_names() && self.name(id) == s).then_some(id)
    }

    /// The symbol dictionary also contains one FILE entry per source.
    /// Use it instead of scanning paths or allocating an absolute path.
    pub fn file_id(&self, path: &str) -> Option<u32> {
        self.find(path).iter().find_map(|&id| {
            let sym = self.syms[id as usize];
            (sym.kind == crate::model::kind::FILE).then_some(sym.file)
        })
    }

    /// Symbols with exactly this name. O(log names).
    pub fn find(&self, s: &str) -> &[u32] {
        match self.name_id(s) {
            Some(id) => self.syms_named(id),
            None => &[],
        }
    }

    pub fn syms_named(&self, name: u32) -> &[u32] {
        &self.by_name[self.by_name_off[name as usize] as usize..self.by_name_off[name as usize + 1] as usize]
    }

    /// Name ids starting with `prefix`, as a contiguous range.
    pub fn prefix(&self, prefix: &str) -> std::ops::Range<u32> {
        let lo = self.lower_bound(prefix);
        let mut hi = lo;
        while (hi as usize) < self.n_names() && self.name(hi).starts_with(prefix) {
            hi += 1;
        }
        lo..hi
    }

    pub fn refs_from(&self, sym: u32) -> &[EdgeHalf] {
        self.row(sym, true).0
    }

    pub fn refs_to(&self, sym: u32) -> &[EdgeHalf] {
        self.row(sym, false).0
    }

    pub(crate) fn slot_target(&self, caller: u32, slot: u32, line: u32, column: u32) -> Option<u32> {
        let key = [caller, slot, line, column];
        let at = self.slot_targets.binary_search_by(|row| row[..4].cmp(&key)).ok()?;
        Some(self.slot_targets[at][4])
    }

    pub fn sites_from(&self, sym: u32) -> impl Iterator<Item = (&EdgeHalf, u32)> {
        let (edges, cols, base) = self.row(sym, true);
        edges.iter().enumerate().map(move |(i,e)| (e, cols.get(base + i)))
    }

    pub fn site_to(&self, sym: u32, i: usize) -> (&EdgeHalf, u32) {
        let (edges, cols, base) = self.row(sym, false);
        (&edges[i], cols.get(base + i))
    }

    pub fn sites_to(&self, sym: u32) -> impl Iterator<Item = (&EdgeHalf, u32)> {
        let (edges, cols, base) = self.row(sym, false);
        edges.iter().enumerate().map(move |(i,e)| (e, cols.get(base + i)))
    }

    /// The symbols of a file, the file itself first, in line order.
    pub fn file_syms(&self, file: u32) -> std::ops::Range<u32> {
        let start = self.files[file as usize].sym_start;
        let end = self.files.get(file as usize + 1).map_or(self.syms.len() as u32, |f| f.sym_start);
        start..end
    }

    /// Innermost symbol of `file` enclosing `line`. O(log symbols-in-file).
    pub fn symbol_at(&self, file: u32, line: u32) -> Option<u32> {
        let r = self.file_syms(file);
        let syms = &self.syms[r.start as usize..r.end as usize];
        let mut i = syms.partition_point(|s| s.line <= line);
        while i > 1 {
            i -= 1;
            if syms[i].end_line >= line {
                return Some(r.start + i as u32);
            }
        }
        None
    }

    pub fn heap_bytes(&self) -> usize {
        self.str_bytes.len()
            + (self.str_off.len() + self.by_name_off.len() + self.by_name.len())
                * 4
            + self.files.len() * std::mem::size_of::<FileRec>()
            + self.syms.len() * std::mem::size_of::<Sym>()
            + self.edge_bytes()
            + (self.owner.len() + self.signatures.len()) * 8
            + self.slot_targets.len() * 20
            + self.search_masks.get().map_or(0, |v| v.len() * 4)
            + self.qualifier.get().map_or(0, |q| q.namespaces.capacity() * 4)
    }

    /// The tables shared by every graph layout: names, files, symbols, name index.
    pub(crate) fn write_tables<W: Write>(&self, w: &mut W) -> io::Result<()> {
        write_vec(w, self.str_bytes.as_bytes())?;
        write_vec(w, &self.str_off)?;
        write_vec(w, &self.files)?;
        write_vec(w, &self.syms)?;
        write_vec(w, &self.by_name_off)?;
        write_vec(w, &self.by_name)?;
        write_vec(w, &self.owner)?;
        write_vec(w, &self.signatures)?;
        write_vec(w, &self.slot_targets)
    }

    pub(crate) fn read_tables<R: Read + io::Seek>(r: &mut R) -> io::Result<Graph> {
        let g = Graph {
            str_bytes: String::from_utf8(read_vec(r)?).map_err(|_| invalid())?,
            str_off: read_vec(r)?,
            files: read_vec(r)?,
            syms: read_vec(r)?,
            by_name_off: read_vec(r)?,
            by_name: read_vec(r)?,
            owner: read_vec(r)?,
            signatures: read_vec(r)?,
            slot_targets: read_vec(r)?,
            ..Default::default()
        };
        let n = g.n_names();
        let text = &g.str_bytes;
        if !offsets_valid(&g.str_off,n,text.len()) || g.str_off.iter().any(|&i| !text.is_char_boundary(i as usize))
            || !offsets_valid(&g.by_name_off,n,g.by_name.len())
            || g.by_name.iter().any(|&id| id as usize >= g.syms.len())
            || g.files.iter().any(|f| f.path as usize >= n || f.sym_start as usize >= g.syms.len())
            || g.files.windows(2).any(|w| w[0].sym_start >= w[1].sym_start)
            || g.syms.iter().any(|s| s.name as usize >= n || s.file as usize >= g.files.len())
            || g.slot_targets.windows(2).any(|w| w[0][..4] >= w[1][..4])
            || g.slot_targets.iter().any(|o| [o[0], o[1], o[4]].iter().any(|&s| s as usize >= g.syms.len()))
            || g.signatures.windows(2).any(|w| w[0][0] >= w[1][0])
            || g.owner.iter().chain(&g.signatures).any(|o| o[0] as usize >= g.syms.len() || o[1] as usize >= n) {
            return Err(invalid());
        }
        Ok(g)
    }

    pub(crate) fn validate_edges(&self) -> io::Result<()> {
        let n = self.syms.len();
        if !offsets_valid(&self.out_off,n,self.out.len()) || !offsets_valid(&self.in_off,n,self.inc.len())
            || !self.out_columns.valid(self.out.len()) || !self.in_columns.valid(self.inc.len())
            || self.out.len() != self.inc.len()
            || self.out.iter().chain(&self.inc).any(|e| e.other as usize >= n) {
            return Err(invalid());
        }
        Ok(())
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        let mut w = io::BufWriter::with_capacity(1 << 20, std::fs::File::create(path)?);
        w.write_all(MAGIC)?;
        self.write_tables(&mut w)?;
        write_vec(&mut w, &self.out_off)?;
        write_vec(&mut w, &self.out)?;
        write_vec(&mut w, &self.in_off)?;
        write_vec(&mut w, &self.inc)?;
        self.out_columns.save(&mut w)?;
        self.in_columns.save(&mut w)?;
        w.flush()
    }

    pub fn load(path: &Path) -> io::Result<Graph> {
        let mut r = io::BufReader::with_capacity(1 << 20, std::fs::File::open(path)?);
        let mut magic = [0u8; 8];
        r.read_exact(&mut magic)?;
        if &magic != MAGIC {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "not a si graph file"));
        }
        let mut g = Graph::read_tables(&mut r)?;
        g.base = std::sync::Arc::new(Csr {
            out_off: read_vec(&mut r)?, out: read_vec(&mut r)?,
            in_off: read_vec(&mut r)?, inc: read_vec(&mut r)?,
            out_columns: Columns::read(&mut r)?, in_columns: Columns::read(&mut r)?,
        });
        g.validate_edges()?;
        Ok(g)
    }
}

#[cfg(test)]
mod checked_read {
    use super::*;
    #[test]
    fn cached_sites_and_identities_survive_both_directions() {
        let source = format!("void f(int x) {{}}\nvoid f(double x) {{}}\nvoid use() {{ f(1); {}f(1); f(2.0); }}\n", " ".repeat(315));
        let file = crate::extract::Extractor::new().extract("sample.cpp", source.as_bytes(), &Default::default());
        let g = crate::link::link(&[file]).0;
        let ids: Vec<_> = g.find("f").iter().map(|&i| g.symbol_id(i)).collect();
        assert_eq!(ids.len(), 2);
        assert_ne!(ids[0], ids[1]);
        let path = std::env::temp_dir().join(format!("onsight-sites-{}-{}.sig", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        g.save(&path).unwrap();
        let saved = Graph::load(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        assert_eq!(saved.find("f").iter().map(|&i| saved.symbol_id(i)).collect::<Vec<_>>(), ids);
        let caller = saved.find("use")[0];
        let expected = source.lines().nth(2).unwrap().match_indices("f(").map(|(col, _)| col as u32).collect::<Vec<_>>();
        let mut forward = saved.sites_from(caller).map(|(_, col)| col).collect::<Vec<_>>();
        forward.sort_unstable();
        assert_eq!(forward, expected);
        for (i, &id) in saved.find("f").iter().enumerate() {
            let columns = saved.sites_to(id).map(|(_, c)| c).collect::<Vec<_>>();
            assert_eq!(columns, if i == 0 { &expected[..2] } else { &expected[2..] });
        }
        let mut corrupt = Columns::new(1);
        corrupt.short[0] = 255;
        assert!(!corrupt.valid(1));
    }

    #[test]
    fn reject_truncated_oversized_and_unaligned_tables() {
        for len in [u64::MAX, 9, 5, 16] {
            let input = [len.to_le_bytes(), [0;8]].concat();
            assert!(read_vec::<u32,_>(&mut io::Cursor::new(input)).is_err());
        }
        assert!(!offsets_valid(&[0,4,1],2,1));
    }
}
