//! Read-only navigation hints. These never change graph identity, visibility,
//! the selected preprocessor configuration or rename's input.
use super::*;
use si_core::cond::{Commands, Tri};
use si_core::units::Readings;
use std::{cell::OnceCell, rc::Rc, sync::Arc};

#[derive(Default)]
pub(super) struct Contexts {
    database: Option<Arc<Commands>>,
    cache: OnceCell<Rc<Index>>,
}

impl Contexts {
    pub(super) fn new(root: &Path, options: &Value) -> Self {
        let database = options["navigationDatabase"].as_str().and_then(|p| {
            let path = Path::new(p);
            if !path.is_absolute() || path.file_name()? != "compile_commands.json" { return None; }
            let metadata = path.metadata().ok()?;
            if !metadata.is_file() || metadata.len() > 64 * 1024 * 1024 { return None; }
            let text = std::fs::read_to_string(path).ok()?;
            Some(Arc::new(Commands::for_navigation(root, &text)))
        });
        Self { database, cache: OnceCell::new() }
    }

    pub(super) fn invalidate(&mut self) { self.cache.take(); }
}

#[derive(Default)]
struct File {
    source: bool,
    listed: bool,
    unit: Option<u32>,
    path: Option<u32>,
    conditional: Option<u32>,
}

pub(super) struct Index {
    files: Vec<File>,
    commands: Arc<Commands>,
    readings: Arc<Readings>,
    configured: bool,
}

fn source(path: &str) -> bool {
    matches!(path.rsplit_once('.').map(|x| x.1),
        Some("c" | "C" | "cpp" | "cc" | "cxx" | "c++" | "ixx" | "cppm"))
}

impl Index {
    fn new(session: &Session, database: Option<&Arc<Commands>>) -> Self {
        let graph = &session.graph;
        let readings = si_core::readings_of(session.conditions());
        let commands = database.unwrap_or(&session.conditions().commands).clone();
        let mut configured = false;
        let mut files: Vec<_> = (0..graph.files.len() as u32).map(|id| {
            let path = graph.file_path(id);
            let command = commands.source_unit(path);
            let source = source(path) && command != Some(false);
            let listed = source && command.is_some();
            configured |= listed;
            File { source, listed, ..File::default() }
        }).collect();
        // The graph, the preprocessor and the set of conditionally read
        // headers have different file numberings, even after a warm start.
        for (i, (file, _)) in readings.units.iter().enumerate() {
            if let Some(id) = graph.file_id(file) { files[id as usize].unit = Some(i as u32); }
        }
        for (i, file) in readings.paths.iter().enumerate() {
            if let Some(id) = graph.file_id(file) { files[id as usize].path = Some(i as u32); }
        }
        for (i, (file, _)) in readings.files.iter().enumerate() {
            if let Some(id) = graph.file_id(file) { files[id as usize].conditional = Some(i as u32); }
        }
        Self { files, commands, readings, configured }
    }

    fn reading(&self, from: u32, header: u32, line: u32) -> Tri {
        let h = &self.files[header as usize];
        let (Some(u), Some(path)) = (self.files[from as usize].unit, h.path) else { return Tri::Unknown };
        if !self.readings.reads_surely(u, path) { return Tri::Unknown; }
        h.conditional.map_or(Tri::True, |file| self.readings.compiled(u, file, line))
    }

    /// A positive score only affects the bounded pane page, never membership.
    pub(super) fn preferred(&self, g: &Graph, target: u32, owner: u32, ambiguous: bool) -> bool {
        let to = g.syms[target as usize];
        let from = g.syms[owner as usize].file;
        let f = &self.files[from as usize];
        if !f.source || (self.configured && !f.listed) { return false; }
        // Building the caller is no evidence about the receiver of an
        // ambiguous member call in another file. Leave it on its original
        // page unless the semantic overlay confirms that exact site.
        if ambiguous && from != to.file && g.owner_of(target).is_some() { return false; }
        let header = to.flags & flag::HEADER != 0;
        let reading = self.reading(from, to.file, to.line);
        if self.configured { !header || reading != Tri::False }
        else { header && reading == Tri::True }
    }

    fn direct(&self, s: &Session, from: u32, to: u32) -> bool {
        let g = &s.graph;
        let path = g.file_path(from);
        self.files[from as usize].listed && s.facts_of(path).is_some_and(|facts| {
            self.commands.directly_includes(path, facts, g.file_path(to), |p| g.file_id(p), to)
        })
    }
}

impl Server {
    pub(super) fn compilation(&self) -> Rc<Index> {
        self.contexts.cache.get_or_init(|| Rc::new(Index::new(&self.session, self.contexts.database.as_ref()))).clone()
    }

    // Prefer the spelled body under the caret. At a use, only promote a
    // header body on positive evidence from this compilation.
    pub(super) fn rank_bindings(&mut self, p: &Value, ids: &mut [u32]) {
        let g = self.g();
        let n = ids.iter().take_while(|&&id| g.syms[id as usize].flags & flag::DECL == 0).count();
        let ids = &mut ids[..n];
        if n < 2 || ids.iter().any(|&id| g.syms[id as usize].kind != kind::FUNCTION ||
            g.sym_name(id) != g.sym_name(ids[0])) { return; }
        let Some((file, _, _, offset, name)) = self.token(p) else { return };
        let g = self.g();
        let Some(from) = g.file_id(&file) else { return };
        if name != g.sym_name(ids[0]) || si_core::assembly::supports(&file) { return; }
        let mut exact = ids.iter().enumerate().filter(|&(_, &id)| {
            let y = g.syms[id as usize];
            y.file == from && y.offset == offset
        });
        if let Some((i, _)) = exact.next() {
            if exact.next().is_none() { ids[..=i].rotate_right(1); }
            return;
        }
        if !source(&file) { return; }
        let index = self.compilation();
        if !index.files[from as usize].source { return; }
        // One linked name can have an implementation per target. Require
        // the exact same Norn identity (incl. C++ owner and discriminator)
        // and a command for both the caller and the unique implementation.
        if ids.iter().any(|&id| g.syms[id as usize].flags & flag::HEADER == 0) {
            if n < 100 && index.files[from as usize].listed && ids.iter().all(|&id| {
                let y = g.syms[id as usize];
                index.files[y.file as usize].source && y.flags & (flag::STATIC | flag::VIRTUAL) == 0 &&
                    g.same_symbol(ids[0], id)
            }) {
                let mut compiled = ids.iter().enumerate().filter(|&(_, &id)|
                    index.files[g.syms[id as usize].file as usize].listed);
                if let Some((i, _)) = compiled.next() {
                    if compiled.next().is_none() { ids[..=i].rotate_right(1); }
                }
            }
            return;
        }
        let basename = |file| g.file_path(file).rsplit('/').next();
        let same_header = ids.iter().all(|&id| basename(g.syms[id as usize].file) == basename(g.syms[ids[0] as usize].file));
        let mut chosen = None;
        let mut direct = None;
        let mut unknown = false;
        for (i, &id) in ids.iter().enumerate() {
            let y = g.syms[id as usize];
            match index.reading(from, y.file, y.line) {
                Tri::False => continue,
                Tri::True if chosen.is_none() => chosen = Some(i),
                Tri::True => return,
                Tri::Unknown => unknown = true,
            }
            if same_header && index.direct(&self.session, from, y.file) && direct.replace(i).is_some() {
                return; // Several overloads or simultaneously visible variants.
            }
        }
        if unknown {
            if chosen.is_some() && chosen != direct { return; }
            chosen = direct;
        }
        if let Some(i) = chosen { ids[..=i].rotate_right(1); }
    }

    /// Supply probe coordinates only. Even a same-name function's use
    /// can help find the right TU when the active branch is unknown. It
    /// must never become a reference without independent identity proof.
    pub(super) fn context_sites(&mut self, p: &Value) -> Value {
        let Some(id) = self.item_symbol(&json!({"data":p["item"]})) else { return json!([]) };
        let hidden = self.hidden();
        let g = self.g();
        let root = g.syms[id as usize];
        // An explicitly queried, in-scope header may have no known reader.
        // This is precisely when a verified source anchor can help.
        if root.kind != kind::FUNCTION || root.flags & (flag::HEADER | flag::DECL) != flag::HEADER ||
            !self.session.scope().contains(g.file_path(root.file)) { return json!([]); }
        let name = g.sym_name(id).to_owned();
        let index = self.compilation();
        let mut units = HashMap::new();
        let mut remaining = 32768;
        let others = g.find(&name).iter().copied().filter(|&other| other != id &&
            g.syms[other as usize].kind == kind::FUNCTION && !hidden[g.syms[other as usize].file as usize]);
        for other in std::iter::once(id).chain(others.take(32)) {
            for i in 0..g.refs_to(other).len().min(remaining) {
                remaining -= 1;
                let (&edge, col) = g.site_to(other, i);
                let owner = g.syms[edge.other as usize];
                let file = owner.file;
                if !index.files[file as usize].source || hidden[file as usize] ||
                    owner.kind == kind::MACRO || edge.kind() != refkind::CALL || edge.line() == 0 ||
                    col == si_core::model::NONE || source_onsight::excluded(g, edge.other, p) { continue; }
                let key = (other == id, index.files[file as usize].listed,
                    index.reading(file, root.file, root.line) == Tri::True);
                let best = units.entry(file).or_insert((key, edge.line(), col));
                if key > best.0 { *best = (key, edge.line(), col); }
            }
        }
        let mut sites: Vec<_> = units.into_iter().collect();
        sites.sort_unstable_by_key(|&(file, (score, _, _))| (std::cmp::Reverse(score), file));
        sites.truncate(64);
        sites.sort_by_cached_key(|&(file, ((same, listed, reads), _, _))|
            std::cmp::Reverse((same, listed, index.direct(&self.session, file, root.file), reads)));
        Value::Array(sites.into_iter().take(24).map(|(file, ((_, listed, _), line, col))| {
            let path = self.g().file_path(file).to_owned();
            let mut site = self.exact_location(&path, line, col, &name);
            if listed { site["compileContext"] = json!("listed"); }
            site
        }).collect())
    }
}
