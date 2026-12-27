// Modified for Source Onsight. See NOTICE for upstream attribution and changes.
//! A live index: every file's facts kept in memory and brought up to date
//! file by file, the way an editor needs it.
//!
//! An edit re-extracts the file and relinks. Two things can make more than
//! that necessary, and both are handled here rather than left stale:
//!
//! * the edit changes which macros are transparent or expanding (a
//!   `#define` appeared, went, or changed character): every file that
//!   mentions such a name was extracted under the old view and is extracted
//!   again;
//! * the edit changes a macro body or an `#include`: expansions elsewhere
//!   depend on it, and the expansion cache notices by itself.

use crate::cond::{Conditions, Settings};
use crate::expand::Cache;
use crate::extract::Extractor;
use crate::graph::Graph;
use crate::link::{link_cached, LinkStats, Options};
use crate::mask::{self, Define, DefineView, MacroSets};
use crate::model::FileFacts;
use crate::scope::Scope;
use crate::store::{stamp, Stamp, Store};
use bincode::Options as _;
use rayon::prelude::*;
use rustc_hash::FxHashSet;
use std::path::{Path, PathBuf};
use std::time::Instant;
use std::sync::Arc;

pub struct Session {
    root: PathBuf,
    /// Sorted, like `scan` gives them; the other vectors run parallel.
    files: Vec<PathBuf>,
    defines: Vec<Packed>,
    facts: Vec<Arc<FileFacts>>,
    sets: MacroSets,
    cache: Cache,
    options: Options,
    /// Where facts are kept between runs, and each file's size and time
    /// when its facts were made.
    store: Option<Store>,
    stamps: Vec<Stamp>,
    /// Which part of the tree is the project (`.si/config.json`).
    scope: Scope,
    /// What the build defines, from the same file: branches it does not
    /// compile are not indexed.
    conditions: Conditions,
    /// Set when the conditions changed: every file is then read again.
    all_stale: bool,
    // Unsaved editor buffers are never written to the persistent index.
    buffers: std::collections::HashMap<PathBuf, String>,
    hot: crate::extract::HotFiles,
    /// What working the conditions out again after an edit of `#if`s takes
    /// from (`units::Tree`), as the last reading of the tree left it and
    /// kept up with the files since; none until the tree is read.
    tree: Option<crate::units::Tree>,
    pub graph: Arc<Graph>,
    pub stats: LinkStats,
    /// Files whose facts are still to be saved, after an index from
    /// nothing: saving is done a few at a time when nothing else is
    /// asked (`save_some`), the manifest last.
    unsaved: Vec<PathBuf>,
    unsaved_manifest: bool,
    /// The graph is not the one saved.
    graph_unsaved: bool,
    /// What the saved graph was made of (`state_digest`), for a session
    /// that is only that graph (`early`); else 0.
    early: u64,
}

/// A graph larger than this is saved when the index is first made and
/// when the session ends, not after every change.
const SMALL_GRAPH: usize = 256 << 20;

/// A file's `#define`s as the session keeps them: in bytes, as they are
/// saved (but with every length and line in as few bytes as it needs).
///
/// They are only ever wanted a file at a time, all of them: to see whether
/// an edit changed any, to make the macro sets again when one did, to save.
/// As they are worked with (a list for the name, one for each name the
/// body refers to) the kernel's take 1.4 GB in millions of small blocks,
/// several times what they say.
#[derive(PartialEq)]
struct Packed(Box<[u8]>);

impl Packed {
    fn of(defines: &[Define]) -> Packed {
        Packed(bincode::options().serialize(defines).unwrap_or_default().into())
    }

    fn get(&self) -> Vec<Define> {
        bincode::options().deserialize(&self.0).unwrap_or_default()
    }

    /// The same, read in place.
    fn view(&self) -> Vec<DefineView<'_>> {
        bincode::options().deserialize(&self.0).unwrap_or_default()
    }

    /// Those of every file. Packed by all threads, then moved into memory
    /// of this one's (see `crate::gather`).
    fn all(defines: Vec<Vec<Define>>) -> Vec<Packed> {
        let packed = Packed::each(&defines);
        drop(defines);
        packed
    }

    fn each(defines: &[Vec<Define>]) -> Vec<Packed> {
        let packed: Vec<Packed> = defines.par_iter().map(|d| Packed::of(d)).collect();
        packed.into_iter().map(|p| Packed(p.0.clone())).collect()
    }

    /// Those of the files `read`, into `packed`, the others' as they were.
    /// Returns whether any of those makes other macro sets than before.
    fn some(packed: &mut [Packed], defines: &[Vec<Define>], read: &[bool]) -> bool {
        let fresh: Vec<(usize, Packed, bool)> = (0..defines.len())
            .into_par_iter()
            .filter(|&i| read[i])
            .map(|i| (i, Packed::of(&defines[i]), !MacroSets::same_for_sets(&defines[i], &packed[i].get())))
            .collect();
        let mut sets = false;
        for (i, p, other) in fresh {
            packed[i] = Packed(p.0.clone());
            sets |= other;
        }
        sets
    }
}

/// A call the conditions in force leave out (see `Session::excluded_calls`):
/// the file, the function it is in (the file's path, at its top) and that
/// function's line, the lines of the calls, and those of the `#if`s that
/// switch them off.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Excluded {
    pub file: String,
    pub caller: String,
    pub caller_line: u32,
    pub lines: Vec<u32>,
    pub deciding: Vec<u32>,
}

/// What one `update` did.
#[derive(Debug, Default)]
pub struct Update {
    /// Files whose facts were read from the last run's save (at opening).
    pub loaded: usize,
    pub changed: usize,
    pub added: usize,
    pub removed: usize,
    /// Files extracted again: the changed ones, and those that mention a
    /// macro whose kind changed.
    pub extracted: usize,
    /// Macros that became or stopped being transparent or expanding.
    pub macros_reclassified: usize,
    /// What the sources settle was worked out again: from nothing
    /// (`settled`), or from where it stood, only definitions having changed
    /// (`settled_again`).
    pub settled: bool,
    pub settled_again: bool,
    /// Settled from nothing, after `#if`s around code alone changed: what
    /// the conditions come to was worked out from the compilations that
    /// read the files changed (`units::Tree::again`).
    pub settled_from_readers: bool,
    pub extract_ms: f64,
    pub link_ms: f64,
    /// At opening, with nothing of this root saved: files whose facts were
    /// taken from an inner or outer folder's index (see `store::Reuse`).
    pub reused: usize,
    /// At opening: the graph the caller holds is this session's (see
    /// `Session::open_deferred`).
    pub graph_kept: bool,
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1e3
}

fn is_source(path: &Path) -> bool {
    path.file_name().and_then(|n| n.to_str()).is_some_and(crate::is_source)
}

impl Session {
    pub fn open(root: &Path, options: Options) -> Session {
        Session::open_reusing(root, options, None)
    }

    /// The same, taking from other roots' indexes the facts of files they
    /// have read just so (an inner or outer folder opened before).
    pub fn open_reusing(root: &Path, options: Options, reuse: Option<&crate::store::Reuse>) -> Session {
        Self::build(root, options, reuse, None)
    }

    fn build(root: &Path, options: Options, reuse: Option<&crate::store::Reuse>, preview: Option<&mut dyn FnMut(Session)>) -> Session {
        let scope = Scope::load(root);
        let mut conditions = Conditions::load(root);
        let files = crate::scan_configured(root, &scope, &conditions);
        crate::configure_sources(&mut conditions, &files);
        let mut tree = None;
        let defines: Vec<Vec<Define>> = crate::settle_kept(root, &files, &mut conditions, &mut tree);
        let paths: Vec<String> = files.iter().map(|p| crate::rel_path(root, p)).collect();
        let sets = MacroSets::of_files_under(&defines, &paths, &conditions);
        drop(paths);
        let defines = Packed::all(defines);
        let facts = crate::extract_all_reusing(root, &files, &sets, reuse);
        let mut cache = Cache::default();
        cache.relinking();
        let options = Options { commands: conditions.commands.clone(), readings: crate::readings_of(&conditions), not_built: conditions.not_built().to_vec(), given: crate::given_of(&conditions), ..options };
        let stamps = files.par_iter().map(|p| stamp(p)).collect();
        cache.preview = preview.is_some();
        let (mut graph, mut stats) = link_cached(&facts, &options, &mut cache);
        cache.preview = false;
        if let Some(send) = preview.filter(|_| stats.limited_expansions != 0) {
            // Publish a read-only view. The real session alone owns the
            // store. Never relink against incomplete expansions.
            let mut first = Session::empty(root);
            first.graph = Arc::new(graph);
            first.stats = stats;
            first.files = files.clone();
            first.facts = facts.iter().cloned().map(Arc::new).collect();
            first.conditions = conditions.clone();
            send(first);
            cache = Cache::default();
            cache.relinking();
            (graph, stats) = link_cached(&facts, &options, &mut cache);
        }
        Session {
            root: root.to_path_buf(),
            files,
            defines,
            facts: facts.into_iter().map(Arc::new).collect(),
            sets,
            cache,
            options,
            store: None,
            stamps,
            scope,
            conditions,
            all_stale: false,
            buffers: Default::default(),
            hot: Default::default(),
            tree,
            graph: Arc::new(graph),
            stats,
            unsaved: Vec::new(),
            unsaved_manifest: false,
            graph_unsaved: false,
            early: 0,
        }
    }

    /// The conditions the tree's settings give now, with the names the
    /// indexed files define (as the facts have them).
    fn conditions_now(root: &Path, facts: &[Arc<FileFacts>]) -> Conditions {
        let mut conditions = Conditions::load(root);
        if conditions.assumes() {
            let names = facts.iter().flat_map(|f| f.defined_names.iter().map(|&n| f.name(n as usize).as_bytes().to_vec()));
            conditions.set_in_source(names.collect());
        }
        conditions
    }

    /// The compile conditions as written in the tree.
    pub fn condition_settings(&self) -> Settings {
        Settings::load(&self.root)
    }

    /// Project-relative forced headers, including candidates that a build can
    /// generate later and that may not be present in the published graph yet.
    pub fn forced_inputs(&self) -> impl Iterator<Item = &str> {
        self.conditions.commands.forced_inputs()
    }

    /// Replace every set of conditions the project has, and which is in
    /// force; index again if that changes anything.
    pub fn set_condition_project(&mut self, project: &crate::cond::Project) -> std::io::Result<Update> {
        project.save(&self.root)?;
        Ok(self.sync())
    }

    /// The macros whose value the sources settle, each with the number of
    /// files it is known in; empty when the settings turn that off.
    pub fn source_defines(&self) -> Vec<(String, String, usize)> {
        self.conditions.source().map(|s| s.summary()).unwrap_or_default()
    }

    /// The facts of the file indexed as `rel` (its own, before macro
    /// expansion): what is known of a file that is no part of the graph,
    /// such as its functions' parameters and local variables.
    pub fn facts_of(&self, rel: &str) -> Option<&FileFacts> {
        if let Some(f) = self.graph.file_id(rel).and_then(|id| self.facts.get(id as usize)).filter(|f| f.path == rel) {
            return Some(f);
        }
        // During a relink the sorted file list can precede the new graph.
        self.files.binary_search(&self.root.join(rel)).ok().and_then(|i| self.facts.get(i)).map(Arc::as_ref)
    }

    /// Resolve (operand, quoted) in the given translation unit. When opening a
    /// header directly, return all distinct targets chosen by its readers.
    pub fn includes_meant(&self, unit: &str, includer: &str, operands: &[(&str, bool)]) -> Vec<Vec<String>> {
        if operands.is_empty() { return Vec::new(); }
        let commands = self.conditions.commands.for_path(unit, &crate::readings_of(&self.conditions));
        let found = crate::link::Includes::new((0..self.graph.files.len() as u32).map(|f| self.graph.file_path(f)))
            .not_built(self.conditions.not_built());
        operands.iter().map(|&(operand, quoted)| {
            let mut out = Vec::new();
            found.configured(includer, operand, quoted, &commands, &mut out);
            out.into_iter().map(|id| self.graph.file_path(id).to_owned()).collect()
        }).collect()
    }

    /// The calls of `name` on lines the conditions in force switch off,
    /// which the graph, made under them, does not have: each file whose
    /// lines switched off name it is read again with no conditions, and its
    /// calls of the name on those lines taken, with the function each is in
    /// and the `#if`s that leave it out. By name alone: what such a call
    /// would reach is not worked out. `file`: only those of that file (a
    /// `static` function's). At most `most` of them.
    pub fn excluded_calls(&mut self, name: &str, file: Option<&str>, most: usize) -> Vec<Excluded> {
        let mut out: Vec<Excluded> = Vec::new();
        // (A word of the line, not part of a longer one.)
        let names = |line: &[u8]| {
            line.windows(name.len()).enumerate().any(|(i, w)| {
                let edge = |b: Option<&u8>| b.is_none_or(|b| !(b.is_ascii_alphanumeric() || *b == b'_'));
                w == name.as_bytes() && edge(i.checked_sub(1).and_then(|j| line.get(j))) && edge(line.get(i + name.len()))
            })
        };
        let conditions = self.sets.take_conditions();
        let mut ex = Extractor::new();
        for i in 0..self.files.len() {
            let rel = crate::rel_path(&self.root, &self.files[i]);
            let off = &self.facts[i].inactive;
            if off.is_empty() || file.is_some_and(|f| f != rel) || out.len() >= most {
                continue;
            }
            let src = std::fs::read(&self.files[i]).unwrap_or_default();
            let lines: Vec<&[u8]> = src.split(|&b| b == b'\n').collect();
            let switched_off = |line: u32| off.iter().any(|&(a, b)| a <= line && line <= b);
            if !off.iter().any(|&(a, b)| (a..=b).any(|l| lines.get(l as usize - 1).is_some_and(|t| names(t)))) {
                continue;
            }
            let all = ex.extract(&rel, &src, &self.sets);
            for r in all.refs.iter().filter(|r| r.kind == crate::model::refkind::CALL && switched_off(r.line) && all.name(r.name as usize) == name) {
                let (caller, caller_line) = match all.defs.get(r.scope as usize).filter(|d| d.kind != crate::model::kind::FILE) {
                    Some(d) => (all.name(d.name as usize).to_string(), d.line),
                    None => (rel.clone(), 0),
                };
                // (The innermost `#if` around it: under no conditions, one
                // not decided.)
                let deciding = all.undecided.iter().rev().find(|u| u.0 <= r.line && r.line <= u.1).map_or_else(
                    || off.iter().find(|&&(a, b)| a <= r.line && r.line <= b).map_or(0, |&(a, _)| a.saturating_sub(1)),
                    |u| u.2,
                );
                match out.iter().position(|e| e.file == rel && e.caller == caller && e.caller_line == caller_line) {
                    Some(k) => {
                        out[k].lines.push(r.line);
                        out[k].deciding.push(deciding);
                    }
                    None if out.len() < most => out.push(Excluded { file: rel.clone(), caller, caller_line, lines: vec![r.line], deciding: vec![deciding] }),
                    None => {}
                }
            }
        }
        self.sets.set_conditions(conditions);
        for e in &mut out {
            e.lines.sort_unstable();
            e.lines.dedup();
            e.deciding.sort_unstable();
            e.deciding.dedup();
        }
        out
    }

    /// What the settings and the build say is defined.
    pub fn conditions(&self) -> &Conditions {
        &self.conditions
    }

    /// How many macros the conditions settle, one way or the other.
    pub fn conditions_known(&self) -> usize {
        self.conditions.len()
    }

    /// Make these the project's compile conditions, save them in the tree,
    /// and index again under them.
    pub fn set_conditions(&mut self, settings: &Settings) -> std::io::Result<Update> {
        settings.save(&self.root)?;
        Ok(self.sync())
    }

    pub fn scope(&self) -> &Scope {
        &self.scope
    }

    /// Make `scope` the project's, save it in the tree, and bring the index
    /// in line with it.
    pub fn set_scope(&mut self, scope: Scope) -> std::io::Result<Update> {
        scope.save(&self.root)?;
        Ok(self.sync())
    }

    /// Bring the index in line with what is on disk now: the scope as
    /// saved in the tree, and every file in it that was added, removed or
    /// changed, however that happened.
    pub fn sync(&mut self) -> Update {
        let t = Instant::now();
        self.scope = Scope::load(&self.root);
        // Don't keep excluded edits alive or block the cache from being saved.
        // The editor re-sends current dirty buffers when files re-enter scope.
        let excluded: Vec<_> = self.buffers.keys()
            .filter(|p| !self.scope.contains(&crate::rel_path(&self.root, p)))
            .cloned().collect();
        for path in excluded { self.buffer(path, None); }
        // Other conditions make other facts of every file.
        // (What the sources define is settled again in `update`.)
        let mut conditions = Session::conditions_now(&self.root, &self.facts);
        conditions.set_source(self.conditions.source().cloned());
        if conditions != self.conditions {
            self.conditions = conditions;
            self.all_stale = true;
        }
        let (paths, listed) = self.out_of_date();
        // A configuration-only sync can invalidate every source while the
        // list of filesystem changes is empty. Count it after scope changes.
        if !self.all_stale { crate::progress::set_update_files(Some(paths.len())); }
        let mut up = self.update_listed(&paths, Some(&listed));
        up.extract_ms = ms(t) - up.link_ms;
        up
    }

    fn scan(&self, changed: &FxHashSet<PathBuf>) -> Vec<crate::Seen> {
        // What a file as it was when indexed includes is in its facts: it
        // is not read again to find out.
        let known = |path: &Path, at: Stamp| -> Option<crate::IncludeNames> {
            if let Some(src) = self.buffers.get(path) { return Some(crate::included(src.as_bytes())); }
            if changed.contains(path) { return None; }
            let i = self.files.binary_search_by(|f| f.as_path().cmp(path)).ok()?;
            (self.stamps[i] == at).then(|| self.facts[i].include_operands().map(|(n, q)| (n.to_owned(), q)).collect())
        };
        crate::scan_scope_with(&self.root, &self.scope, &self.conditions, &known)
    }

    /// Files that are not as the index has them: new ones, ones that are
    /// gone or out of scope, and ones whose content changed; and of them,
    /// those the walk of the tree found to be in the project.
    fn out_of_date(&mut self) -> (Vec<PathBuf>, FxHashSet<PathBuf>) {
        let this = &*self;
        let now = self.scan(&FxHashSet::default());
        // Both in order: what the walk saw of each indexed file (nothing,
        // if it is gone), and the files that are new.
        let mut seen: Vec<Option<Stamp>> = vec![None; this.files.len()];
        let mut paths = Vec::new();
        let mut j = 0;
        for (path, at) in now {
            while j < this.files.len() && this.files[j] < path {
                j += 1;
            }
            if this.files.get(j) == Some(&path) {
                seen[j] = Some(at);
            } else {
                paths.push(path);
            }
        }
        let mut listed: FxHashSet<PathBuf> = paths.iter().cloned().collect();
        let stale: Vec<Option<bool>> = (0..this.files.len())
            .into_par_iter()
            .map(|i| match seen[i] {
                None => Some(true), // gone
                Some(at) if at == this.stamps[i] => None,
                // (The walk sees a link, the index what it leads to.)
                Some(_) if stamp(&this.files[i]) == this.stamps[i] => None,
                Some(_) => {
                    // Touched: the content says whether it changed.
                    let same = std::fs::read(&this.files[i]).is_ok_and(|src| xxhash_rust::xxh3::xxh3_64(&src) == this.facts[i].hash);
                    Some(!same)
                }
            })
            .collect();
        for (i, s) in stale.into_iter().enumerate() {
            match s {
                Some(true) => {
                    if seen[i].is_some() {
                        listed.insert(self.files[i].clone());
                    }
                    paths.push(self.files[i].clone());
                }
                Some(false) => {
                    self.stamps[i] = stamp(&self.files[i]);
                    if let Some(store) = &self.store {
                        store.save(&crate::rel_path(&self.root, &self.files[i]), self.stamps[i], &self.defines[i].get(), &self.facts[i]);
                    }
                }
                None => {}
            }
        }
        (paths, listed)
    }

    /// Like `open`, keeping every file's facts in `dir` between runs: what
    /// was saved there is read back, and only the sources that changed
    /// since (or that a change of macros touches) are parsed again.
    pub fn open_cached(root: &Path, options: Options, dir: PathBuf) -> (Session, Update) {
        let (mut session, up) = Session::open_deferred(root, options, dir, None);
        while session.save_some(usize::MAX) {}
        (session, up)
    }

    /// The same, with the saving left for later (`save_some`): the index
    /// is of use before it is saved. `have` is the digest of a saved
    /// graph the caller already holds (see `early`): if it is still the
    /// graph of the tree, none is made or read here, and the update says
    /// so (`graph_kept`) for the caller to hand its own over (`adopt`).
    pub fn open_deferred(root: &Path, options: Options, dir: PathBuf, have: Option<u64>) -> (Session, Update) {
        Self::open_progressive(root, options, dir, have, false, None)
    }

    /// The client can request a throwaway graph while expensive macro
    /// variants are checked. A forced rebuild bypasses all saved facts.
    pub fn open_progressive(root: &Path, options: Options, dir: PathBuf, have: Option<u64>, force: bool, preview: Option<&mut dyn FnMut(Session)>) -> (Session, Update) {
        let t = Instant::now();
        let profile = |what: &str| {
            if std::env::var_os("SI_START_PROFILE").is_some() {
                eprintln!("start     {what}: {:.0} ms", ms(t));
            }
        };
        let store = Store::new(dir);
        if let Some(mut session) = (!force).then(|| Session::restore(root, &options, &store)).flatten() {
            let loaded = session.files.len();
            // What the tree looks like now, against what was saved.
            session.store = Some(store);
            let (paths, listed) = session.out_of_date();
            profile("tree checked");
            // Nothing changed, and the graph that was saved is the graph
            // of these very facts: linking would only make it again.
            let digest = session.state_digest();
            if paths.is_empty() {
                let mut up = Update { loaded, extract_ms: ms(t), ..Update::default() };
                // What the link that made the saved graph left, for the
                // first edit to be relinked from (checked against the graph
                // the session ends up with when it is).
                let last = session.store.as_ref().and_then(|s| s.load_last(digest)).and_then(|l| l.restored(&session.cache.made));
                if have == Some(digest) {
                    session.cache.last = last.map(Box::new);
                    up.graph_kept = true;
                    profile("graph kept");
                    return (session, up);
                }
                let saved = session.store.as_ref().and_then(|s| s.load_graph()).filter(|g| g.0 == digest);
                if let Some((_, graph, binds)) = saved {
                    session.graph = Arc::new(graph);
                    session.stats.bind_sites = binds;
                    session.cache.last = last.map(Box::new);
                    profile("graph read");
                    return (session, up);
                }
            }
            // Files changed since: if the saved graph is the graph of the
            // facts read back (not of facts saved since, under other
            // conditions), the link takes what still holds from it.
            if let Some(store) = session.store.as_ref().filter(|s| s.graph_digest() == Some(digest)) {
                if let Some(last) = store.load_last(digest).and_then(|l| l.restored(&session.cache.made)) {
                    if let Some((_, graph, binds)) = store.load_graph().filter(|g| g.0 == digest) {
                        session.graph = Arc::new(graph);
                        session.stats.bind_sites = binds;
                        session.cache.last = Some(Box::new(last));
                        profile("graph read, to relink from");
                    }
                }
            }
            let mut up = session.update_listed(&paths, Some(&listed));
            profile("linked");
            up.loaded = loaded;
            up.extract_ms = ms(t) - up.link_ms;
            return (session, up);
        }
        // Nothing usable saved: index everything (but what an inner or
        // outer folder's index has of the same files read the same way);
        // it is saved afterwards.
        let reuse = (!force).then(|| crate::store::Reuse::find(root, store.dir())).flatten();
        let mut session = Session::build(root, options, reuse.as_ref(), preview);
        store.invalidate();
        session.unsaved = session.files.clone();
        session.unsaved_manifest = true;
        session.graph_unsaved = true;
        session.store = Some(store);
        let reused = reuse.map_or(0, |r| r.hits.into_inner());
        let up = Update { extracted: session.files.len() - reused, reused, extract_ms: ms(t), ..Update::default() };
        (session, up)
    }

    /// The graph the last session saved, and nothing else: enough to
    /// answer what is where and who calls whom while the index itself is
    /// read and checked against the tree (`open_deferred`), which takes
    /// far longer in a large one. It is the graph as it was saved: files
    /// changed since are as they were. `None` if there is none saved.
    pub fn early(root: &Path, dir: PathBuf) -> Option<Session> {
        let store = Store::new(dir);
        let manifest = store.manifest()?;
        let (digest, graph, binds) = store.load_graph()?;
        let mut session = Session::empty(root);
        if graph.files.len() != manifest.files.len() ||
            manifest.files.iter().enumerate().any(|(id, rel)| {
                !session.scope.contains(rel) || graph.file_path(id as u32) != rel
            }) {
            return None;
        }
        session.files = manifest.files.iter().map(|rel| root.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR))).collect();
        session.graph = Arc::new(graph);
        session.stats.bind_sites = binds;
        session.early = digest;
        Some(session)
    }

    /// Read-only published state while a single writer builds the next index.
    /// No mutable linker, source buffers, persistence or pending saves are shared.
    pub fn snapshot(&self) -> Session {
        let mut view = Session::blank(&self.root, self.scope.clone());
        view.graph = self.graph.clone();
        view.facts = self.facts.clone();
        view.conditions = self.conditions.clone();
        view.stats = self.stats.clone();
        view.early = 0;
        view
    }

    /// A session of nothing, to stand in until there is one.
    pub fn empty(root: &Path) -> Session {
        Self::blank(root, Scope::load(root))
    }

    fn blank(root: &Path, scope: Scope) -> Session {
        Session {
            root: root.to_path_buf(),
            files: Vec::new(),
            defines: Vec::new(),
            facts: Vec::new(),
            sets: MacroSets::default(),
            cache: {
                let mut cache = Cache::default();
                cache.relinking();
                cache
            },
            options: Options::default(),
            store: None,
            stamps: Vec::new(),
            scope,
            conditions: Conditions::default(),
            all_stale: false,
            buffers: Default::default(),
            hot: Default::default(),
            tree: None,
            graph: Default::default(),
            stats: LinkStats::default(),
            unsaved: Vec::new(),
            unsaved_manifest: false,
            graph_unsaved: false,
            early: 1,
        }
    }

    /// Set for a session that is only a saved graph, or nothing at all:
    /// it answers, and is not to be changed.
    pub fn is_early(&self) -> bool {
        self.early != 0
    }

    /// The digest of the saved graph an early session holds.
    pub fn early_digest(&self) -> Option<u64> {
        (self.early > 1).then_some(self.early)
    }

    /// Take over the graph of `early`, which is this session's too
    /// (`Update::graph_kept`).
    pub fn adopt(&mut self, early: &mut Session) {
        self.graph = std::mem::take(&mut early.graph);
        self.stats.bind_sites = std::mem::take(&mut early.stats.bind_sites);
    }

    /// What the graph is made of: the sets every file was read under,
    /// and each file's path and content.
    fn state_digest(&self) -> u64 {
        use xxhash_rust::xxh3::xxh3_64_with_seed as mix;
        let mut h = self.sets.digest() ^ self.files.len() as u64;
        for (from, to) in &self.options.include_aliases {
            h = mix(to.as_bytes(), mix(from.as_bytes(), h));
        }
        for (path, facts) in self.files.iter().zip(&self.facts) {
            h = mix(facts.path.as_bytes(), h ^ facts.hash);
            debug_assert!(path.ends_with(std::path::Path::new(&facts.path.replace('/', std::path::MAIN_SEPARATOR_STR))));
        }
        // (0 and 1 say other things in `early`.)
        h.max(2)
    }

    /// Whether anything is still to be saved.
    pub fn unsaved(&self) -> bool {
        self.buffers.is_empty() && self.store.is_some() && (!self.unsaved.is_empty() || self.unsaved_manifest || self.graph_unsaved && self.graph_due())
    }

    fn graph_due(&self) -> bool {
        // A large graph is not written again after every change.
        self.graph.heap_bytes() <= SMALL_GRAPH || self.store.as_ref().is_some_and(|s| s.graph_digest().is_none())
    }

    /// Save some of what is not saved yet: the facts of `at_most` files,
    /// or, those done, what vouches for them, or the graph. Returns
    /// whether more is left.
    pub fn save_some(&mut self, at_most: usize) -> bool {
        if self.store.is_none() || !self.buffers.is_empty() {
            return false;
        }
        if !self.unsaved.is_empty() {
            let batch = self.unsaved.split_off(self.unsaved.len().saturating_sub(at_most));
            let (s, store) = (&*self, self.store.as_ref().unwrap());
            batch.par_iter().for_each(|path| {
                if let Ok(i) = s.files.binary_search(path) {
                    store.save(&crate::rel_path(&s.root, path), s.stamps[i], &s.defines[i].get(), &s.facts[i]);
                }
            });
        } else if self.unsaved_manifest {
            self.unsaved_manifest = false;
            self.save_manifest();
            self.save_expansions();
        } else if self.graph_unsaved && self.graph_due() {
            self.save_graph();
        }
        self.unsaved()
    }

    /// Save the graph, if it is not the one saved and everything it is
    /// the graph of is: at the end of a session, whatever its size.
    pub fn save_graph(&mut self) {
        if !self.buffers.is_empty() { return; }
        if self.stats.limited_expansions > 0 {
            self.graph_unsaved = false;
            return;
        }
        if self.graph_unsaved && self.unsaved.is_empty() && !self.unsaved_manifest {
            if let Some(store) = &self.store {
                let digest = self.state_digest();
                store.save_graph(digest, &self.graph, &self.stats.bind_sites);
                if let Some(graph) = Arc::get_mut(&mut self.graph) {
                    graph.compact_if_flat();
                }
                if let Some(last) = self.cache.last.as_deref().filter(|l| l.of(&self.graph)) {
                    store.save_last(digest, last);
                }
                self.graph_unsaved = false;
            }
        }
    }

    /// The session as it was last saved, not yet linked; `None` if the save
    /// is missing, from another version, incomplete or inconsistent.
    fn restore(root: &Path, options: &Options, store: &Store) -> Option<Session> {
        let t = Instant::now();
        let mark = |what: &str| {
            if std::env::var_os("SI_START_PROFILE").is_some() {
                eprintln!("start     {what}: {:.0} ms", ms(t));
            }
        };
        let manifest = store.manifest()?;
        mark("manifest");
        let saved: Vec<Option<crate::store::Saved>> = manifest.files.par_iter().map(|rel| store.load(rel)).collect();
        mark("facts read");
        let mut files = Vec::with_capacity(saved.len());
        let (mut defines, mut facts, mut stamps) = (Vec::new(), Vec::new(), Vec::new());
        for (rel, s) in manifest.files.iter().zip(saved) {
            let s = s?;
            if s.facts.path != *rel { return None; }
            files.push(root.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR)));
            defines.push(s.defines);
            facts.push(s.facts);
            stamps.push(s.stamp);
        }
        if !files.windows(2).all(|w| w[0] < w[1]) {
            return None;
        }
        // Read by all threads, each between the files' bytes it has let go.
        crate::gather(&mut facts);
        let facts: Vec<_> = facts.into_iter().map(Arc::new).collect();
        mark("gathered");
        // The facts were all extracted under these sets, or the save was
        // interrupted and cannot be trusted.
        // (The conditions are part of the sets: a save made under other
        // conditions does not match and is rebuilt.)
        let mut conditions = Session::conditions_now(root, &facts);
        mark("conditions");
        if conditions.uses_source() {
            let paths: Vec<String> = files.iter().map(|p| crate::rel_path(root, p)).collect();
            let mut source = mask::source_of(&defines, &paths);
            source.set_verdicts(std::sync::Arc::new(manifest.verdicts.clone()));
            source.set_readings(std::sync::Arc::new(manifest.readings.clone()));
            if !source.is_empty() {
                conditions.set_source(Some(std::sync::Arc::new(source)));
            }
            mark("source");
        }
        // Saved with the manifest; made again if not (a save from before
        // they were).
        let sets = store.load_sets(manifest.sets, &conditions).unwrap_or_else(|| {
            let sets = MacroSets::of_files_under(&defines, &manifest.files, &conditions);
            if sets.digest() == manifest.sets {
                store.save_sets(&sets);
            }
            sets
        });
        mark("sets");
        if sets.digest() != manifest.sets {
            return None;
        }
        // The macro expansions of the last link, where they were saved for
        // these very files: the link then only expands what changed.
        let mut cache = match store.expansions().filter(|x| x.hashes.len() == files.len()) {
            Some(index) => {
                let expanded = manifest
                    .files
                    .par_iter()
                    .zip(&index.has)
                    .map(|(rel, &has)| if has { store.load_expansion(rel).map(Some).ok_or(()) } else { Ok(None) })
                    .collect();
                Cache::restored(index, expanded)
            }
            None => Cache::default(),
        };
        cache.relinking();
        mark("expansions read");
        Some(Session {
            root: root.to_path_buf(),
            files,
            defines: Packed::all(defines),
            facts,
            sets,
            cache,
            options: Options { commands: conditions.commands.clone(), readings: crate::readings_of(&conditions), not_built: conditions.not_built().to_vec(), given: crate::given_of(&conditions), ..options.clone() },
            store: None,
            stamps,
            scope: Scope::load(root),
            conditions,
            all_stale: false,
            buffers: Default::default(),
            hot: Default::default(),
            tree: None,
            graph: Default::default(),
            stats: LinkStats::default(),
            unsaved: Vec::new(),
            unsaved_manifest: false,
            graph_unsaved: false,
            early: 0,
        })
    }

    /// Keep the expansions the last link made anew.
    fn save_expansions(&mut self) {
        if !self.buffers.is_empty() { return; }
        let Some(store) = &self.store else { return };
        if self.stats.limited_expansions > 0 {
            store.invalidate_expansions();
            return;
        }
        let changed = self.cache.take_changed();
        if changed.is_empty() {
            return;
        }
        store.invalidate_expansions();
        let (root, files, cache) = (&self.root, &self.files, &self.cache);
        changed.par_iter().for_each(|&i| {
            if let Some(path) = files.get(i) {
                store.save_expansion(&crate::rel_path(root, path), cache.expansion(i));
            }
        });
        store.save_expansions(&cache.index());
    }

    fn save_manifest(&self) {
        if let Some(store) = &self.store {
            let files = self.files.iter().map(|p| crate::rel_path(&self.root, p)).collect();
            let verdicts = self.conditions.source().map(|s| s.verdicts().as_ref().clone()).unwrap_or_default();
            store.save_sets(&self.sets);
            let keys = self.facts.iter().map(|f| f.lex_key).collect();
            store.save_manifest(self.sets.digest(), files, verdicts, crate::readings_of(&self.conditions).as_ref().clone(), keys);
        }
    }

    /// Where facts are kept between runs, if they are.
    pub fn cache_dir(&self) -> Option<&Path> {
        self.store.as_ref().map(|s| s.dir())
    }

    /// Basenames of literal include operands that the source extension
    /// filter misses, including files a generator has yet to create.
    pub fn generated_names(&self) -> std::collections::BTreeSet<&str> {
        self.facts.iter().flat_map(|f| f.include_operands())
            .filter(|(name, _)| !name.is_empty() && !crate::is_source(name))
            .filter_map(|(name, _)| name.rsplit(['/', '\\']).next()).collect()
    }

    pub fn files(&self) -> usize {
        self.files.len()
    }

    /// The folders that hold indexed headers, as absolute paths: where an
    /// `#include` can find something, for whoever has no build to ask.
    pub fn header_dirs(&self) -> Vec<PathBuf> {
        let mut dirs: Vec<PathBuf> = Vec::new();
        for file in self.files.iter().filter(|f| f.extension().is_some_and(|x| x == "h")) {
            if let Some(dir) = file.parent().filter(|d| dirs.last().map(PathBuf::as_path) != Some(*d)) {
                dirs.push(dir.to_path_buf());
            }
        }
        dirs.sort();
        dirs.dedup();
        dirs
    }

    /// Bring the index up to date with what is on disk at `paths` (absolute,
    /// or relative to the root): files edited, created or deleted.
    /// Move what the sources say of the file `rel` to where its directives
    /// are now (`Source::moved`).
    fn moved(&mut self, rel: &str, old: &mask::Skeleton, new: &mask::Skeleton) {
        // (Changed where it stands: the macro sets' copy and the options'
        // readings let go of it first, not to copy it all.)
        drop(self.sets.take_conditions());
        self.options.readings = Default::default();
        if let Some(source) = self.conditions.source_mut() {
            source.moved(rel, old, new);
        }
        self.sets.set_conditions(self.conditions.clone());
        self.options.readings = crate::readings_of(&self.conditions);
    }

    /// Supply a buffer before calling update, or remove it on save/discard.
    pub fn buffer(&mut self, path: PathBuf, text: Option<String>) -> bool {
        if let Some(text) = text {
            self.buffers.insert(path, text);
            return true;
        }
        if self.buffers.remove(&path).is_none() { return false; }
        if self.buffers.is_empty() {
            // Only now may pending facts and expansions be persisted.
            if let Some(store) = &self.store {
                store.invalidate();
                self.unsaved_manifest = true;
                self.graph_unsaved = true;
                self.unsaved.sort_unstable();
                self.unsaved.dedup();
            }
        }
        true
    }

    fn source(&self, path: &Path) -> Vec<u8> {
        self.buffers.get(path).map(|s| s.as_bytes().to_vec()).unwrap_or_else(|| std::fs::read(path).unwrap_or_default())
    }

    pub fn update(&mut self, paths: &[PathBuf]) -> Update {
        // Creation/deletion can change the winning -include path without any
        // change to the compilation database. Ordinary edits keep the command.
        if self.forced_inputs().next().is_some() && paths.iter().any(|p| {
            let path = if p.is_absolute() { p.clone() } else { self.root.join(p) };
            self.conditions.commands.forced_changed(&crate::rel_path(&self.root, &path), &path)
        }) {
            return self.sync();
        }
        self.update_listed(paths, None)
    }

    fn insert_file(&mut self, i: usize, path: &Path, src: &[u8]) {
        let defines = mask::defines_of(src, &self.conditions, Some(&crate::rel_path(&self.root, path)));
        self.files.insert(i, path.to_owned());
        self.defines.insert(i, Packed::of(&defines));
        self.facts.insert(i, Arc::new(FileFacts::new(String::new())));
        self.stamps.insert(i, (0, 0));
    }

    fn remove_file(&mut self, i: usize) {
        if let Some(store) = self.store.as_ref().filter(|_| self.buffers.is_empty()) {
            store.remove(&crate::rel_path(&self.root, &self.files[i]));
        }
        self.files.remove(i);
        self.defines.remove(i);
        self.facts.remove(i);
        self.stamps.remove(i);
    }

    /// The same, a walk of the tree having found which of `paths` are in
    /// the project (`listed`): a file of another kind comes and goes with
    /// the sources that include it.
    /// For `SI_SETTLE_CHECK`: the first few of the files `which`, by path.
    fn named(&self, which: &[usize]) -> String {
        if which.is_empty() {
            return String::new();
        }
        format!(" ({})", which.iter().take(3).map(|&i| crate::rel_path(&self.root, &self.files[i])).collect::<Vec<_>>().join(", "))
    }

    fn update_listed(&mut self, paths: &[PathBuf], listed: Option<&FxHashSet<PathBuf>>) -> Update {
        let mut up = Update::default();
        let t = Instant::now();
        let mark = |what: &str| {
            if std::env::var_os("SI_UPDATE_PROFILE").is_some() {
                eprintln!("update    {what}: {:.0} ms", ms(t));
            }
        };
        let mut touched: FxHashSet<PathBuf> = FxHashSet::default();
        // Most edits leave every `#define` as it was, and the macro sets with them.
        let mut defines_changed = false;
        // And most of those leave all the macro sets read of them as it was
        // (a value changed, say): the sets stand.
        let mut sets_changed = false;
        // What the sources settle of a file's `#if`s, and of how each
        // compilation reads it, holds of its directives as they were: an
        // edited file whose directives changed is settled again, with every
        // other. One whose directives only moved (lines put in or taken out
        // above them) has what is said of it moved with them.
        let mut told_changed = false;
        // Files came or went: every condition is worked out again.
        let mut whole = false;
        let mut check_inputs = false;
        // The macros whose definitions an edit changed, in files whose
        // `#if`s and `#include`s it left as they were: unless an `#if`
        // tests one of them, only what the sources settle of macros is
        // worked out again, from where it stood (`crate::settle_again`).
        let mut edited: FxHashSet<Vec<u8>> = FxHashSet::default();
        // The directives of the files changed, to keep `tree` up with them.
        let mut scripts: Vec<(usize, mask::Script)> = Vec::new();
        let mut names_changed = false;
        for p in paths {
            let path = if p.is_absolute() { p.clone() } else { self.root.join(p) };
            if !path.starts_with(&self.root) || path.components().any(|c| c == std::path::Component::ParentDir) {
                continue;
            }
            // (A file of another kind is in the index when a source includes it.)
            let in_list = listed.map(|l| l.contains(&path));
            if in_list.is_none() && !is_source(&path) && self.files.binary_search(&path).is_err() {
                // A previously missing generated header can have appeared.
                check_inputs |= path.is_file();
                continue;
            }
            if !touched.insert(path.clone()) {
                continue;
            }
            // A file out of the project's scope is as good as not there.
            // An oversized save must remove the previous facts. Shrinking
            // the file back under the limit is an ordinary addition.
            let size = self.buffers.get(&path).map(|s| s.len() as u64).unwrap_or_else(|| stamp(&path).0);
            let within = self.scope.contains(&crate::rel_path(&self.root, &path)) && crate::allowed_size(&path, size, false);
            let there = within && in_list != Some(false) && path.is_file();
            match (self.files.binary_search(&path), there) {
                (Ok(i), true) => {
                    let src = self.source(&path);
                    // Said to have changed and the same as indexed: touched
                    // only (Windows tells of a file read as one changed, when
                    // the time it was last read is updated).
                    if xxhash_rust::xxh3::xxh3_64(&src) == self.facts[i].hash && !self.facts[i].path.is_empty() {
                        touched.remove(&path);
                        if std::mem::replace(&mut self.stamps[i], stamp(&path)) != self.stamps[i] && self.store.is_some() {
                            self.unsaved.push(path);
                        }
                        continue;
                    }
                    let rel = crate::rel_path(&self.root, &path);
                    let script = mask::script(&src);
                    if listed.is_none() && !check_inputs {
                        let old = self.facts[i].include_operands().filter(|(name, _)| !crate::is_source(name));
                        let new = script.ops.iter().filter_map(|op| {
                            let mask::Op::Include { name, quoted } = op else { return None };
                            let name = std::str::from_utf8(name).ok()?;
                            (!name.is_empty() && !crate::is_source(name)).then_some((name, *quoted))
                        });
                        check_inputs = old.ne(new);
                    }
                    let skeleton = script.skeleton();
                    scripts.push((i, script));
                    let old = &self.facts[i].skeleton;
                    if self.conditions.assumes() && !names_changed {
                        names_changed = !self.facts[i].same_defined_names(&src);
                    }
                    let shaped = self.conditions.uses_source() && !self.facts[i].path.is_empty() && old.branches == skeleton.branches;
                    // Only moved: what the sources say of it moves with its
                    // directives, first, its definitions being read with it.
                    if shaped && (old.ats != skeleton.ats || old.lines != skeleton.lines || old.include_lines != skeleton.include_lines) {
                        let old = old.clone();
                        self.moved(&rel, &old, &skeleton);
                    }
                    // As `settle` has them: of this file, by its path.
                    let defines = mask::defines_of(&src, &self.conditions, Some(&rel));
                    let was = self.defines[i].get();
                    // The same but for where: an include's line, and the
                    // #if it is in (by where that starts) as the how-manyth.
                    let unlined = |d: &[Define]| {
                        let mut starts = Vec::new();
                        let mut group = |start: u64| starts.iter().position(|&s| s == start).unwrap_or_else(|| (starts.push(start), starts.len() - 1).1) as u64 + 1;
                        d.iter().map(|d| Define { line: 0, branch: if d.branch == 0 { 0 } else { group(d.branch >> 16) << 16 | d.branch & 0xffff }, ..d.clone() }).collect::<Vec<_>>()
                    };
                    let (now, then) = (unlined(&defines), unlined(&was));
                    if now != then {
                        defines_changed = true;
                        sets_changed |= !MacroSets::same_for_sets(&defines, &was);
                        let names = |d: &[Define]| d.iter().filter(|d| !d.include && !d.test).map(|d| d.name.clone()).collect::<FxHashSet<_>>();
                        let (a, b) = (names(&now), names(&then));
                        edited.extend(a.symmetric_difference(&b).cloned());
                        // (A name defined in both, one way or the other.)
                        edited.extend(a.intersection(&b).filter(|n| now.iter().filter(|d| &d.name == *n).ne(then.iter().filter(|d| &d.name == *n))).cloned());
                    }
                    told_changed |= self.conditions.uses_source() && !shaped;
                    self.defines[i] = Packed::of(&defines);
                    up.changed += 1;
                }
                (Ok(i), false) => {
                    check_inputs |= self.facts[i].include_operands().any(|(name, _)| !crate::is_source(name))
                        || self.conditions.commands.get(&self.facts[i].path).is_some_and(|c| !c.forced().is_empty());
                    self.remove_file(i);
                    touched.remove(&path);
                    defines_changed = true;
                    sets_changed = true;
                    whole = true;
                    up.removed += 1;
                }
                (Err(i), true) => {
                    let src = self.source(&path);
                    if listed.is_none() {
                        check_inputs |= crate::included(&src).iter().any(|(name, _)| !crate::is_source(name))
                            || self.conditions.commands.get(&crate::rel_path(&self.root, &path)).is_some_and(|c| !c.forced().is_empty());
                    }
                    self.insert_file(i, &path, &src);
                    defines_changed = true;
                    sets_changed = true;
                    whole = true;
                    up.added += 1;
                }
                (Err(_), false) => {
                    touched.remove(&path);
                }
            }
        }

        // New or removed non-source operands can change the set of inputs.
        // Resolve their transitive closure before settling conditions and
        // linking, so a single update publishes a consistent file set.
        if listed.is_none() && check_inputs {
            let inputs: FxHashSet<_> = self.scan(&touched).into_iter()
                .filter_map(|(p, _)| (!is_source(&p)).then_some(p)).collect();
            for i in (0..self.files.len()).rev() {
                if !is_source(&self.files[i]) && !inputs.contains(&self.files[i]) {
                    touched.remove(&self.files[i]);
                    self.remove_file(i);
                    up.removed += 1;
                }
            }
            for path in inputs {
                if let Err(i) = self.files.binary_search(&path) {
                    self.insert_file(i, &path, &self.source(&path));
                    touched.insert(path);
                    up.added += 1;
                }
            }
            if up.added + up.removed != 0 {
                whole = true;
                defines_changed = true;
                sets_changed = true;
            }
        }
        mark(&format!("files read (definitions changed {defines_changed}, directives changed {told_changed}, files came or went {whole})"));
        // Every file said to have changed reads as it was indexed (saved
        // unchanged, or only touched), and the graph is of these files:
        // the index stands as it is. (A session read back from a save
        // has no graph until this links one.)
        let linked = !self.graph.files.is_empty() && self.graph.files.len() == self.files.len();
        if touched.is_empty() && !whole && !self.all_stale && linked {
            up.extract_ms = ms(t);
            return up;
        }
        // New conditions: which `#define`s count has to be seen again, and
        // every file read under them.
        // With assumeUndefined, a name defined anywhere (even in another
        // branch) is no longer assumed absent. Recompute the union only if
        // membership or a file's set of definitions may have changed.
        if self.conditions.assumes() && (whole || names_changed) {
            let mut names = FxHashSet::default();
            for (path, f) in self.files.iter().zip(&self.facts) {
                if touched.contains(path) || f.path.is_empty() {
                    names.extend(mask::defined_names(&self.source(path)).into_iter().map(<[u8]>::to_vec));
                } else {
                    names.extend(f.defined_names.iter().map(|&n| f.name(n as usize).as_bytes().to_vec()));
                }
            }
            self.all_stale |= self.conditions.refresh_in_source(names);
        }
        let all_stale = std::mem::take(&mut self.all_stale);
        if all_stale && listed.is_some() {
            crate::progress::set_update_files(Some(self.files.len() + up.removed));
        }
        let uses_source = self.conditions.uses_source();
        // Every file's definitions, when they are wanted: to settle again
        // from them, and for the macro sets.
        let mut per_file: Option<Vec<Vec<Define>>> = None;
        // Only definitions changed, of names no `#if` tests, even through
        // the value of one it does.
        let again = uses_source && !all_stale && !whole && !told_changed && defines_changed && {
            // (Read in place: only names are wanted, of millions of definitions.)
            let all: Vec<Vec<DefineView>> = self.defines.par_iter().map(Packed::view).collect();
            let tested: FxHashSet<&[u8]> = all.iter().flatten().filter(|d| d.test).map(|d| d.name).collect();
            let users = crate::users_of(&all);
            let mut seen: FxHashSet<&[u8]> = edited.iter().map(|n| &n[..]).collect();
            let mut work: Vec<&[u8]> = seen.iter().copied().collect();
            let mut tests = false;
            while let Some(n) = work.pop() {
                tests |= tested.contains(n);
                for &user in users.get(n).into_iter().flatten() {
                    if seen.insert(user) {
                        work.push(user);
                    }
                }
            }
            !tests
        };
        let settling = all_stale || !again && (defines_changed || told_changed) && uses_source;
        // What the sources settle about macros may have changed with the
        // definitions (an edit to a configuration header reaches every
        // file that includes it): the files told something else now are
        // read again.
        let mut retold: FxHashSet<PathBuf> = FxHashSet::default();
        if settling || again {
            let before = self.conditions.source().cloned();
            let check = std::env::var_os("SI_SETTLE_CHECK").is_some();
            if again {
                // (Where the sources settled nothing, nothing is settled again.)
                if before.is_some() || check {
                    let mut all: Vec<Vec<Define>> = self.defines.par_iter().map(Packed::get).collect();
                    let read = crate::settle_again_in(&self.root, &self.files, &mut self.conditions, &mut all, &self.buffers);
                    sets_changed |= Packed::some(&mut self.defines, &all, &read);
                    if check {
                        let mut whole = self.conditions.clone();
                        let mut from_nothing = Vec::new();
                        crate::settle_into(&self.root, &self.files, &mut whole, &mut from_nothing, None, &mut None, &self.buffers);
                        let differ: Vec<usize> = (0..self.files.len()).filter(|&i| from_nothing[i] != all[i]).collect();
                        eprintln!("settle    again: {} files' definitions differ from settling from nothing{}; conditions the same: {}", differ.len(), self.named(&differ), whole == self.conditions);
                    }
                    per_file = Some(all);
                }
            } else if !all_stale && !whole {
                // The files that changed have changed `#if`s or `#include`s,
                // or `#define`s an `#if` may test: what each compilation's
                // conditions come to is worked out again, and the files
                // told otherwise now read again.
                let mut all: Vec<Vec<Define>> = self.defines.par_iter().map(Packed::get).collect();
                let changed: Vec<bool> = self.files.iter().map(|p| touched.contains(p)).collect();
                let read;
                (read, up.settled_from_readers) = crate::settle_into(&self.root, &self.files, &mut self.conditions, &mut all,
                    Some(&changed), &mut self.tree, &self.buffers);
                scripts.clear();
                sets_changed |= Packed::some(&mut self.defines, &all, &read);
                if std::env::var_os("SI_SETTLE_CHECK").is_some() {
                    let mut whole = self.conditions.clone();
                    let mut from_nothing = Vec::new();
                    crate::settle_into(&self.root, &self.files, &mut whole, &mut from_nothing, None, &mut None, &self.buffers);
                    let differ: Vec<usize> = (0..self.files.len()).filter(|&i| from_nothing[i] != all[i]).collect();
                    eprintln!("settle    changed: {} of {} files read again, {} files' definitions differ from settling from nothing{}; conditions the same: {}", read.iter().filter(|r| **r).count(), self.files.len(), differ.len(), self.named(&differ), whole == self.conditions);
                }
                per_file = Some(all);
            } else {
                per_file = None;
                let mut all = Vec::new();
                crate::settle_into(&self.root, &self.files, &mut self.conditions, &mut all,
                    None, &mut self.tree, &self.buffers);
                self.defines = Packed::all(all);
                sets_changed = true;
                scripts.clear();
            }
            defines_changed = true;
            (up.settled, up.settled_again) = (!again, again);
            let now = self.conditions.source();
            if before.as_ref() != now {
                let digest = |s: Option<&std::sync::Arc<crate::cond::Source>>, rel: &str| s.map_or(0, |s| s.file_digest(rel));
                let root = &self.root;
                retold = self
                    .files
                    .par_iter()
                    .filter(|p| {
                        let rel = crate::rel_path(root, p);
                        digest(before.as_ref(), &rel) != digest(now, &rel)
                    })
                    .cloned()
                    .collect();
            }
        }
        // Where nothing was worked out anew, what is kept for the next time
        // moves with the directives, or holds no longer.
        if let Some(tree) = self.tree.as_mut().filter(|_| !scripts.is_empty()) {
            let paths: Vec<String> = self.files.iter().map(|p| crate::rel_path(&self.root, p)).collect();
            if !scripts.iter().all(|(i, script)| tree.refresh(*i, script, &paths, &self.conditions)) {
                self.tree = None;
            }
        }
        mark("settled");
        // Did any macro change character? Then whoever mentions it is stale.
        let mut reclassified = FxHashSet::default();
        if defines_changed && sets_changed {
            let per_file: Vec<Vec<Define>> = per_file.take().unwrap_or_else(|| self.defines.par_iter().map(Packed::get).collect());
            let paths: Vec<String> = self.files.iter().map(|p| crate::rel_path(&self.root, p)).collect();
            let sets = MacroSets::of_files_under(&per_file, &paths, &self.conditions);
            reclassified = self.sets.reclassified(&sets);
            self.sets = sets;
        } else if defines_changed {
            self.sets.set_conditions(self.conditions.clone());
            if std::env::var_os("SI_SETTLE_CHECK").is_some() {
                let per_file: Vec<Vec<Define>> = per_file.take().unwrap_or_else(|| self.defines.par_iter().map(Packed::get).collect());
                let paths: Vec<String> = self.files.iter().map(|p| crate::rel_path(&self.root, p)).collect();
                let sets = MacroSets::of_files_under(&per_file, &paths, &self.conditions);
                eprintln!("settle    macro sets kept: {} macros otherwise made anew, digest the same: {}", self.sets.reclassified(&sets).len(), sets.digest() == self.sets.digest());
            }
        }
        up.macros_reclassified = reclassified.len();
        mark("macro sets");
        let stale: Vec<usize> = (0..self.files.len())
            .into_par_iter()
            .filter(|&i| {
                let f = &self.facts[i];
                all_stale
                    || touched.contains(&self.files[i])
                    || retold.contains(&self.files[i])
                    || !reclassified.is_empty() && (0..f.n_names()).any(|n| reclassified.contains(f.name(n).as_bytes()))
            })
            .collect();
        let (root, files, sets) = (&self.root, &self.files, &self.sets);
        crate::progress::parsing(stale.len());
        let hot = stale.len() == 1 && !all_stale && !whole && !told_changed && !defines_changed
            && retold.is_empty() && !self.facts[stale[0]].path.is_empty();
        let fresh: Vec<FileFacts> = if hot {
            let i = stale[0];
            let src = self.source(&files[i]);
            let mut facts = self.hot.extract(&src, sets, &self.facts[i]);
            facts.skeleton = mask::script(&src).skeleton();
            crate::progress::tick();
            vec![facts]
        } else {
            self.hot = Default::default();
            stale.par_iter().map_init(Extractor::new, |ex, &i| {
                if let Some(src) = self.buffers.get(&files[i]) {
                    let mut facts = ex.extract(&crate::rel_path(root, &files[i]), src.as_bytes(), sets);
                    facts.skeleton = mask::script(src.as_bytes()).skeleton();
                    crate::progress::tick();
                    facts
                } else {
                    crate::extract_file(ex, root, &files[i], sets)
                }
            }).collect()
        };
        up.extracted = fresh.len();
        mark("extracted");
        for (&i, mut f) in stale.iter().zip(fresh) {
            // Read again, perhaps under other conditions with the very
            // same text: what the link kept of the file no longer holds.
            self.cache.forget(i, &self.facts[i]);
            crate::gather([&mut f]);
            self.facts[i] = Arc::new(f);
            self.stamps[i] = stamp(&self.files[i]);
        }
        // Keep the save in step. Until the manifest is rewritten it does
        // not vouch for anything, so an interruption costs a full index
        // and never a wrong one.
        if !self.buffers.is_empty() && self.store.is_some() {
            self.unsaved.extend(stale.iter().map(|&i| self.files[i].clone()));
        } else if let Some(store) = self.store.as_ref().filter(|_| !stale.is_empty() || up.removed > 0) {
            store.invalidate();
            let s = &*self;
            stale.par_iter().for_each(|&i| {
                store.save(&crate::rel_path(&s.root, &s.files[i]), s.stamps[i], &s.defines[i].get(), &s.facts[i]);
            });
            // (While the first save of everything is still on its way,
            // the manifest waits for it.)
            if self.unsaved.is_empty() && !self.unsaved_manifest {
                self.save_manifest();
            }
        }
        up.extract_ms = ms(t);
        mark("saved");

        let t = Instant::now();
        self.cache.keep(std::mem::take(&mut self.graph));
        self.options.readings = crate::readings_of(&self.conditions);
        self.options.not_built = self.conditions.not_built().to_vec();
        self.options.commands = self.conditions.commands.clone();
        self.options.given = crate::given_of(&self.conditions);
        let facts: Vec<_> = self.facts.iter().map(Arc::as_ref).collect();
        let (graph, stats) = crate::link::link_refs(&facts, &self.options, &mut self.cache);
        self.graph = Arc::new(graph);
        self.stats = stats;
        up.link_ms = ms(t);
        self.graph_unsaved = true;
        if !self.unsaved_manifest {
            self.save_expansions();
        }
        up
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::kind;

    struct Dir(PathBuf);

    impl Dir {
        fn new(name: &str) -> Dir {
            let dir = std::env::temp_dir().join(format!("si-session-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Dir(dir)
        }

        fn write(&self, name: &str, text: &str) -> PathBuf {
            let path = self.0.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
            PathBuf::from(name)
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn functions(s: &Session, name: &str) -> usize {
        s.graph.find(name).iter().filter(|&&x| s.graph.syms[x as usize].kind == kind::FUNCTION).count()
    }

    /// Everything the graph says, as lines: each symbol where it is, each
    /// reference from one to another.
    fn shape(s: &Session) -> Vec<String> {
        let g = &s.graph;
        let mut v = Vec::new();
        for i in 0..g.syms.len() as u32 {
            let y = &g.syms[i as usize];
            v.push(format!("{} {} {} {} {}", g.sym_name(i), g.file_path(y.file), y.line, y.kind, y.flags));
            for e in g.refs_from(i) {
                v.push(format!("{} -> {} {} {}", g.sym_name(i), g.sym_name(e.other), e.line(), e.kind()));
            }
        }
        v.sort();
        v
    }

    /// Opened as the editor opens a folder: with its own cache, saved.
    fn opened(root: &Path) -> (Session, Update) {
        let (mut s, up) = Session::open_deferred(root, Options::default(), Store::default_dir(root), None);
        while s.save_some(usize::MAX) {}
        (s, up)
    }

    #[test]
    fn delta_rows_match_full_rebuilds_on_both_sides_and_after_reopening() {
        let d = Dir::new("delta");
        let text = |file: usize, body: &str| {
            let mut s = format!("int a{file}(void) {{ return 1; }}\nint b{file}(void) {{ return 2; }}\n");
            for n in 0..60 {
                s += &format!("int site{file}_{n}(void) {{return a{file}() + b{file}();}}\n");
            }
            s + &format!("int edited{file}(void) {{ return {body}; }}\n")
        };
        for i in 0..32 { d.write(&format!("f{i}.c"), &text(i, &format!("a{i}()"))); }
        let (mut session, _) = opened(&d.0);
        let base = session.graph.clone();
        let compare = |actual: &Graph, full: &Graph| {
            assert_eq!(actual.edge_count(), full.edge_count());
            assert_eq!(actual.offsets_digest(), full.offsets_digest());
            for i in 0..full.syms.len() as u32 {
                let edge = |(e,c): (&crate::model::EdgeHalf, u32)| (e.other, e.meta, c);
                assert!(actual.sites_from(i).map(edge).eq(full.sites_from(i).map(edge)), "out {i}");
                assert!(actual.sites_to(i).map(edge).eq(full.sites_to(i).map(edge)), "in {i}");
            }
        };
        let long = format!("{}a0() + b0() + b0()", " ".repeat(300));
        for (i, body) in [(0, long.as_str()), (2, "0"), (0, "b0()"), (2, "a2() + a2()")] {
            let p = d.write(&format!("f{i}.c"), &text(i, body));
            session.update(&[p]);
            assert!(session.graph.overlay.is_some());
            assert!(Arc::ptr_eq(&session.graph.base, &base.base));
            compare(&session.graph, &Session::open(&d.0, Options::default()).graph);
        }
        while session.save_some(64) {}
        assert!(session.graph.overlay.is_none());
        let (reopened, up) = opened(&d.0);
        assert_eq!(up.extracted, 0);
        compare(&reopened.graph, &session.graph);
        let p = d.write("f0.c", "int gone(void) { return 0; }\n");
        session.update(&[p]);
        assert!(session.graph.overlay.is_none());
        compare(&session.graph, &Session::open(&d.0, Options::default()).graph);
    }

    #[test]
    fn unsaved_directives_and_headers_use_one_generation() {
        let d = Dir::new("buffer-header");
        let header = d.write("config.h", "#define FEATURE 0\n");
        d.write("main.c", "#include \"config.h\"\n#if FEATURE\nint yes(void){}\n#else\nint no(void){}\n#endif\n");
        let mut s = Session::open(&d.0, Options::default());
        assert_eq!(functions(&s, "no"), 1);
        for (buffer, name, missing) in [(Some("#define FEATURE 1\n".into()), "yes", "no"), (None, "no", "yes")] {
            s.buffer(d.0.join(&header), buffer);
            s.update(std::slice::from_ref(&header));
            assert_eq!((functions(&s,name), functions(&s,missing)), (1,0));
        }
    }

    #[test]
    fn forced_inputs_follow_generation_priority_deletion_and_reopening() {
        for name in ["generated.h", "generated.def"] {
            let d = Dir::new(name);
            d.write("compile_commands.json", &serde_json::json!([
                {"file":"a.c","arguments":["gcc","-Idev","-include",name,"a.c"]}
            ]).to_string());
            d.write("a.c", "#if BOARD\nint yes(void) {}\n#else\nint no(void) {}\n#endif\n");
            let dev = format!("dev/{name}");
            let check = |s: &Session, state| {
                assert_eq!((functions(s,"yes"), functions(s,"no")), state, "{name}");
                assert_eq!(shape(s), shape(&Session::open(&d.0, Options::default())));
            };
            let (mut s, _) = opened(&d.0);
            assert!(s.forced_inputs().any(|p| p == name));
            assert!(s.forced_inputs().any(|p| p == dev));
            check(&s, (1,1));
            s.update(&[d.write(&dev, "#define BOARD 1\n")]);
            check(&s, (1,0));
            s.update(&[d.write(name, "#define BOARD 0\n")]);
            check(&s, (0,1));
            while s.save_some(64) {}
            let (mut s, _) = opened(&d.0);
            check(&s, (0,1));
            std::fs::remove_file(d.0.join(name)).unwrap();
            s.update(&[d.0.join(name)]);
            check(&s, (1,0));
            std::fs::remove_file(d.0.join(&dev)).unwrap();
            s.update(&[dev.into()]);
            check(&s, (1,1));
        }
    }

    #[test]
    fn include_groups_keep_their_order_and_native_case_rules() {
        let d = Dir::new("include-groups");
        let args = ["gcc", "-idirafter", "after", "-isystem", "sys", "-Iinc", "-iquote", "q",
            "-include", "flags.def", "a.c"];
        let args: Vec<_> = args.iter().enumerate().map(|(i, arg)| {
            if cfg!(windows) && matches!(i, 2 | 4 | 5 | 7 | 9) { arg.to_ascii_uppercase() } else { arg.to_string() }
        }).collect();
        d.write("compile_commands.json", &serde_json::json!([{"file":"a.c","arguments":args}]).to_string());
        d.write("a.c", "#include \"shared.h\"\n#if SELECTED && QUOTED && ANGLED\nint ok(void) {}\n#else\nint bad(void) {}\n#endif\n");
        d.write("shared.h", "#include \"quoted.h\"\n#include <angled.h>\n");
        for dir in ["after","sys","inc","q"] {
            d.write(&format!("{dir}/flags.def"), &format!("#define SELECTED {}\n", (dir == "q") as u8));
            d.write(&format!("{dir}/quoted.h"), &format!("#define QUOTED {}\n", (dir == "q") as u8));
            d.write(&format!("{dir}/angled.h"), &format!("#define ANGLED {}\n", (dir == "inc") as u8));
            if dir == "after" || dir == "sys" { d.write(&format!("{dir}/system.h"), "int system_fn();\n"); }
        }
        d.write("after/last.h", "int last(void);\n");
        let s = Session::open(&d.0, Options::default());
        assert_eq!((functions(&s,"ok"), functions(&s,"bad")), (1,0));
        assert!(s.facts_of("q/flags.def").is_some());
        let got = s.includes_meant("shared.h", "shared.h", &[
            ("quoted.h", true), ("angled.h", false), ("system.h", false), ("last.h", false), ("ANGLED.H", false)
        ]);
        assert_eq!(got[0], ["q/quoted.h"]);
        assert_eq!(got[1], ["inc/angled.h"]);
        assert_eq!(got[2], ["sys/system.h"]);
        assert_eq!(got[3], ["after/last.h"]);
        if cfg!(windows) { assert_eq!(got[4], ["inc/angled.h"]); } else { assert!(got[4].is_empty()); }
    }

    #[test]
    fn new_includes_admit_generated_files_in_the_same_update_and_remove_unused_ones() {
        let d = Dir::new("generated-inputs");
        let old = "int a() { return 0; }\n";
        let new = "#include \"defs.def\"\nint a() { return user_added(); }\n";
        let file = d.write("a.cpp", old);
        d.write("defs.def", "#include \"deps.data\"\nstatic int user_added() { return helper(); }\n");
        d.write("deps.data", "static int helper() { return 1; }\n");
        let verify = |s: &Session, active: bool| {
            assert_eq!(s.files(), if active { 3 } else { 1 });
            assert_eq!(functions(s,"user_added"), active as usize);
            assert_eq!(functions(s,"helper"), active as usize);
            if active {
                let targets = crate::definition_at(&s.graph, "a.cpp", 2, "user_added");
                assert_eq!(targets.len(), 1);
                assert_eq!(s.graph.file_path(s.graph.syms[targets[0] as usize].file), "defs.def");
            }
        };
        let (mut s, _) = opened(&d.0);
        verify(&s, false);
        s.buffer(d.0.join(&file), Some(new.into()));
        assert_eq!(s.update(std::slice::from_ref(&file)).added, 2);
        verify(&s, true);
        s.sync();
        verify(&s, true);
        s.buffer(d.0.join(&file), None);
        assert_eq!(s.update(std::slice::from_ref(&file)).removed, 2);
        verify(&s, false);
        assert_eq!(s.update(&[d.write("a.cpp", new)]).added, 2);
        verify(&s, true);
        while s.save_some(64) {}
        let (mut s, up) = opened(&d.0);
        assert_eq!(up.extracted, 0);
        verify(&s, true);
        assert_eq!(s.update(&[d.write("a.cpp", old)]).removed, 2);
        verify(&s, false);
        assert_eq!(shape(&s), shape(&Session::open(&d.0, Options::default())));
    }

    #[test]
    fn forced_headers_and_their_generated_inputs_follow_commands_across_edits_and_reopen() {
        let d = Dir::new("forced-def");
        d.write("compile_commands.json", &serde_json::json!([
            {"file":"a.c", "arguments":["gcc","-Idev","-include","config.def","a.c"]},
            {"file":"b.c", "arguments":["cl","/Isim","/FIconfig.def","b.c"]}
        ]).to_string());
        for (dir, unit, board) in [("dev","a",0), ("sim","b",1)] {
            d.write(&format!("{dir}/config.def"), "#include <board.data>\n");
            d.write(&format!("{dir}/board.data"), &format!("#define BOARD {board}\n"));
            d.write(&format!("{unit}.c"), &format!("#if BOARD\nint {unit}_on(void){{}}\n#else\nint {unit}_off(void){{}}\n#endif\n"));
        }
        d.write("other/config.def", "#define BOARD 9\n");
        let check = |s: &Session, state| {
            assert_eq!((functions(s,"a_on"), functions(s,"a_off"), functions(s,"b_on"), functions(s,"b_off")), state);
            assert!(s.facts_of("other/config.def").is_none());
        };
        let (mut s, _) = opened(&d.0);
        check(&s, (0,1,1,0));
        let (s2, up) = opened(&d.0);
        assert_eq!(up.extracted, 0);
        check(&s2, (0,1,1,0));
        s.update(&[d.write("dev/board.data", "#define BOARD 1\n")]);
        check(&s, (1,0,1,0));
        s.update(&[d.write("sim/config.def", "#define BOARD 0\n")]);
        check(&s, (1,0,0,1));
        while s.save_some(64) {}
        let (mut s, _) = opened(&d.0);
        check(&s, (1,0,0,1));
        // A new higher-priority header wins even if the command never changed.
        d.write("config.def", "#define BOARD 0\n");
        s.sync();
        check(&s, (0,1,0,1));
        let (s, _) = opened(&d.0);
        check(&s, (0,1,0,1));
    }

    #[test]
    fn configured_include_resolution_distinguishes_quotes_and_shared_readers() {
        let d = Dir::new("configured-includes");
        d.write("compile_commands.json", &serde_json::json!([
            {"file":"a.c","arguments":["gcc","-Idev","-Isim","a.c"]},
            {"file":"b.c","arguments":["gcc","-Isim","-Idev","b.c"]}
        ]).to_string());
        d.write("a.c", "#include \"shared.h\"\n");
        d.write("b.c", "#include \"shared.h\"\n");
        d.write("shared.h", "#include <board.h>\n#include \"board.h\"\n");
        for f in ["dev/board.h", "sim/board.h", "board.h"] {
            d.write(f, "int fn(void);\n");
        }
        let check = |s: &Session| {
            let ops = [("board.h", false), ("board.h", true)];
            for (unit, dir) in [("a.c","dev"),("b.c","sim")] {
                for path in [unit, "shared.h"] {
                    let targets = s.includes_meant(unit, path, &ops);
                    assert_eq!(targets[0], [format!("{dir}/board.h")]);
                    assert_eq!(targets[1], ["board.h"]);
                }
            }
            let targets = s.includes_meant("shared.h", "shared.h", &ops);
            assert_eq!(targets[0], ["dev/board.h", "sim/board.h"]);
            assert_eq!(targets[1], ["board.h"]);
        };
        let (s, _) = opened(&d.0);
        check(&s);
        check(&s.snapshot());
        let (s, up) = opened(&d.0);
        assert_eq!(up.extracted, 0);
        check(&s);
    }

    #[test]
    fn per_unit_build_commands_reach_headers_and_invalidate_the_cache() {
        let d = Dir::new("commands");
        let db = |a: u8| {
            d.write("compile_commands.json", &serde_json::json!([
                {"directory": d.0.join("build"), "file":"../a.c",
                 "arguments":["gcc","-DBOARD=9","-U", "BOARD",format!("-DBOARD={a}"),"-include","../pre.h","-I../dev","-isystem","../sim","../a.c"]},
                {"directory":d.0,"file":"b.c","command":"gcc -DBOARD=1 -I sim -Idev -c b.c"}
            ]).to_string());
        };
        db(0);
        d.write("pre.h", "#define PRE 1\n");
        d.write("shared.h", "#include <board.h>\n");
        d.write("dev/board.h", "#if BOARD == 0 && PRE\n#define GOOD 1\n#else\n#define GOOD 0\n#endif\n");
        d.write("sim/board.h", "#define GOOD 7\n");
        d.write("a.c", "#include <shared.h>\n#if GOOD == 1 && !BOARD\nint ok_a(void) {}\n#else\nint other_a(void) {}\n#endif\n");
        d.write("b.c", "#include <shared.h>\n#if BOARD && GOOD == 7\nint ok_b(void) {}\n#else\nint other_b(void) {}\n#endif\n");
        let (mut s, _) = opened(&d.0);
        let frozen = s.snapshot();
        assert_eq!((functions(&s,"ok_a"), functions(&s,"other_a"), functions(&s,"ok_b"), functions(&s,"other_b")), (1,0,1,0));
        db(1);
        s.sync();
        assert_eq!((functions(&s,"ok_a"), functions(&s,"other_a"), functions(&s,"ok_b"), functions(&s,"other_b")), (0,1,1,0));
        assert_eq!(functions(&frozen, "ok_a"), 1);
        assert_eq!(shape(&s), shape(&Session::open(&d.0, Options::default())));
        db(0);
        let (restored, _) = opened(&d.0);
        assert_eq!(shape(&frozen), shape(&restored));
    }

    #[test]
    fn an_outer_folder_takes_the_facts_an_inner_folder_s_index_has_of_the_same_reading() {
        let d = Dir::new("reuse-inner");
        d.write("sub/a.h", "#define TWICE(x) ((x) * 2)
int helper (int);
");
        d.write("sub/a.c", "#include \"a.h\"
int helper (int v) { return TWICE (v); }
int run (void) { return helper (1); }
");
        d.write("top.c", "int top (void) { return 0; }
");
        opened(&d.0.join("sub"));
        let (outer, up) = opened(&d.0);
        assert_eq!((up.reused, up.extracted), (2, 1));
        // What was taken is what reading the files anew makes.
        assert_eq!(shape(&outer), shape(&Session::open(&d.0, Options::default())));
        // And the other way round: an inner folder takes from the outer's.
        std::fs::remove_dir_all(d.0.join("sub").join(".source-onsight")).unwrap();
        let (inner, up) = opened(&d.0.join("sub"));
        assert_eq!((up.reused, up.extracted), (2, 0));
        assert_eq!(shape(&inner), shape(&Session::open(&d.0.join("sub"), Options::default())));
    }

    /// On a whole tree: `NORN_REUSE_TREE` (a copy: indexes are written
    /// into it) and `NORN_REUSE_INNER` (a folder in it). What the outer
    /// index takes from the inner's, and the inner from the outer's, is
    /// what reading the tree anew makes.
    #[test]
    #[ignore]
    fn on_a_tree_an_index_taken_from_another_folder_s_is_the_index_made_anew() {
        let (Some(tree), Some(inner)) = (std::env::var_os("NORN_REUSE_TREE"), std::env::var_os("NORN_REUSE_INNER")) else { return };
        let tree = PathBuf::from(tree);
        let inner = tree.join(inner);
        let clear = |d: &Path| {
            let _ = std::fs::remove_dir_all(d.join(".source-onsight").join("cache"));
        };
        for (first, second) in [(&inner, &tree), (&tree, &inner)] {
            clear(&tree);
            clear(&inner);
            let t = Instant::now();
            opened(first);
            let first_ms = ms(t);
            let t = Instant::now();
            let (s, up) = opened(second);
            let second_ms = ms(t);
            let t = Instant::now();
            let fresh = Session::open(second, Options::default());
            let fresh_ms = ms(t);
            eprintln!("{} then {}: {} files, {} taken, {} read; {first_ms:.0} ms, then {second_ms:.0} ms (anew: {fresh_ms:.0} ms)",
                      first.display(), second.display(), s.files.len(), up.reused, up.extracted);
            assert!(up.reused > 0);
            assert_eq!(shape(&s), shape(&fresh), "{} then {}", first.display(), second.display());
        }
    }

    #[test]
    fn a_file_the_outer_folder_reads_otherwise_is_read_anew() {
        let d = Dir::new("reuse-other");
        // Inside `sub`, FAST is not known; with the whole tree, it is 1.
        d.write("config.h", "#define FAST 1
");
        d.write("sub/b.c", "#include \"../config.h\"
#if FAST
int fast (void) { return 1; }
#else
int slow (void) { return 0; }
#endif
");
        d.write("sub/c.c", "int plain (void) { return 2; }
");
        let (inner, _) = opened(&d.0.join("sub"));
        assert_eq!(functions(&inner, "slow"), 1);
        let (outer, up) = opened(&d.0);
        assert_eq!(up.reused, 1, "only c.c reads the same");
        assert_eq!((functions(&outer, "fast"), functions(&outer, "slow")), (1, 0));
        assert_eq!(shape(&outer), shape(&Session::open(&d.0, Options::default())));
    }

    /// The graph as it is laid out: what a link made anew and a link that
    /// took from the one before must agree on to the byte.
    fn layout(g: &Graph) -> Vec<Vec<u8>> {
        use bytemuck::cast_slice;
        vec![
            g.str_bytes.as_bytes().to_vec(),
            cast_slice(&g.str_off).to_vec(),
            cast_slice(&g.syms).to_vec(),
            cast_slice(&g.by_name_off).to_vec(),
            cast_slice(&g.by_name).to_vec(),
            cast_slice(&g.owner).to_vec(),
            cast_slice(&g.signatures).to_vec(),
            cast_slice(&g.slot_targets).to_vec(),
            cast_slice(&(0..g.out.len()).map(|i| g.out_columns.get(i)).collect::<Vec<_>>()).to_vec(),
            cast_slice(&(0..g.inc.len()).map(|i| g.in_columns.get(i)).collect::<Vec<_>>()).to_vec(),
            cast_slice(&g.out_off).to_vec(),
            cast_slice(&g.out).to_vec(),
            cast_slice(&g.in_off).to_vec(),
            cast_slice(&g.inc).to_vec(),
        ]
    }

    #[test]
    fn assumed_absence_tracks_added_and_removed_definitions_across_files() {
        let d = Dir::new("assumptions");
        d.write(".source-onsight/config.json", r#"{"assumeUndefined":["FEATURE_"],"sourceDefines":false}"#);
        d.write("a.c", "#ifdef FEATURE_A\nint enabled;\n#endif\n");
        d.write("b.c", "");
        let mut s = Session::open(&d.0, Options::default());
        assert!(s.graph.find("enabled").is_empty());
        for (file, text, enabled) in [
            ("b.c", "#define FEATURE_A 1\n", true),
            ("extra.h", "#define FEATURE_A 0\n", true),
            ("b.c", "", true),
            ("extra.h", "", false),
            ("extra.h", "#ifndef FEATURE_A\n#define FEATURE_A\n#endif\n", true),
            ("extra.h", "#ifndef FEATURE_B\n#define FEATURE_B\n#endif\n", false),
        ] {
            s.update(&[d.write(file, text)]);
            assert_eq!(!s.graph.find("enabled").is_empty(), enabled, "{file} {text}");
            assert_eq!(layout(&s.graph), layout(&Session::open(&d.0, Options::default()).graph));
        }
        let path = d.0.join("b.c");
        s.buffer(path.clone(), Some("#define FEATURE_A 1\n".to_string()));
        s.update(std::slice::from_ref(&path));
        assert!(!s.graph.find("enabled").is_empty());
        s.buffer(path.clone(), None);
        s.update(&[path]);
        assert!(s.graph.find("enabled").is_empty());
    }

    #[test]
    fn mixed_edits_match_a_new_session_after_every_generation() {
        let d = Dir::new("mixed-edits");
        d.write("config.h", "#define MODE 0\n");
        d.write("api.cpp", "int pick(int a){return 1;}\nint pick(double a){return 2;}\n");
        d.write("cb.c", "int first(void){return 1;} int second(void){return 2;}\n");
        let unit = |value: &str| format!("#include \"config.h\"\n#if MODE\nint on(){{return pick(1);}}\n#else\nint off(){{return pick(1.0);}}\n#endif\nint use(){{return pick({value})+pick(1);}}\n");
        d.write("user.cpp", &unit("1"));
        let mut s = Session::open(&d.0, Options::default());
        let mut seed = 19u32;
        for step in 0..32 {
            // Deterministic interleaving of body, header, interface, file
            // membership, and binding changes, including restored old text.
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let path = match (seed >> 16) % 6 {
                0 => d.write("user.cpp", &unit(if seed & 1 == 0 { "1.0" } else { "42" })),
                1 => d.write("config.h", &format!("#define MODE {}\n", seed & 1)),
                2 => d.write("api.cpp", &format!("int pick(int a){{return {step};}}\nint pick(float a){{return 2;}}\n")),
                3 => {
                    let target = if seed & 1 == 0 { "first" } else { "second" };
                    d.write("table.c", &format!("struct ops {{ int (*run)(void); }};\nstatic const struct ops t = {{.run={target}}};\nint invoke(void){{return t.run();}}\n"))
                }
                _ if d.0.join("extra.cpp").is_file() => {
                    std::fs::remove_file(d.0.join("extra.cpp")).unwrap();
                    PathBuf::from("extra.cpp")
                }
                _ => d.write("extra.cpp", "int pick(double a){return pick(2);}\n"),
            };
            let reader = s.snapshot();
            let old = layout(&reader.graph);
            s.update(&[path]);
            assert_eq!(layout(&reader.graph), old, "snapshot changed at step {step}");
            let fresh = Session::open(&d.0, Options::default());
            for (i, (actual, expected)) in layout(&s.graph).iter().zip(layout(&fresh.graph)).enumerate() {
                assert_eq!(*actual, expected, "table {i}, step {step}");
            }
        }
    }

    #[test]
    fn cpp_body_reuses_unchanged_edges_but_overload_changes_rebind_users() {
        let d = Dir::new("cpp-relink");
        d.write("api.cpp", "void pick(int) {}\nvoid pick(double) {}\n");
        d.write("user.cpp", "void run() { pick(1); }\n");
        d.write("other.cpp", "void other() {}\n");
        let mut s = Session::open(&d.0, Options::default());
        for (text, resolved) in [
            ("void pick(int) { pick(2.0); }\nvoid pick(double) {}\n", 1),
            ("void pick(double) {}\nvoid pick(int) { pick(2.0); }\n", 3),
            ("void pick(double) {}\nvoid pick(int) { pick(4); }\n", 1),
            ("void pick(double) {}\nvoid pick(int, int) {}\n", 3),
            ("void pick(double) {}\ntemplate<class T> void pick(T x) {}\n", 3),
            ("void pick(double) {}\ntemplate<class T> void pick(T x) { pick(1.0); }\n", 3),
        ] {
            s.update(&[d.write("api.cpp", text)]);
            assert_eq!(s.stats.resolved_files, resolved, "{text}");
            let fresh = Session::open(&d.0, Options::default());
            assert_eq!(layout(&s.graph), layout(&fresh.graph), "{text}");
            assert_eq!(s.graph.signatures, fresh.graph.signatures);
        }
    }

    #[test]
    fn a_relink_resolves_again_only_what_an_edit_can_change_and_makes_the_same_graph() {
        let d = Dir::new("relink");
        d.write("a.h", "struct ops { int (*go) (void); };\n#ifdef FAST\nint fast (void);\n#endif\nint slow (void);\nint helper (int (*f) (void));\n");
        d.write("a.c", "#include \"a.h\"\nint slow (void) { return 1; }\nint helper (int (*f) (void)) {\n  return f ();\n}\n");
        d.write("b.c", "#include \"a.h\"\nstatic int cb (void) { return 3; }\nstatic struct ops o = { .go = slow };\nint main (void) {\n  helper (cb);\n  return slow ();\n}\n");
        d.write("c.c", "int alone (void) { return 2; }\n");
        let mut s = Session::open(&d.0, Options::default());
        let n = s.files.len() as u64;
        let mut edit = |name: &str, text: &str, resolved: u64, what: &str| {
            let path = d.write(name, text);
            s.update(&[path]);
            assert_eq!(s.stats.resolved_files, resolved, "{what}: files resolved again");
            assert!(layout(&s.graph) == layout(&Session::open(&d.0, Options::default()).graph), "{what}: the graph differs from one made anew");
        };
        // Its lines move, and the line `helper` calls its parameter on, at
        // which `cb` handed to it is called: the files that name `helper`
        // as well (b.c, which hands it, and a.h).
        edit("a.c", "#include \"a.h\"\n\n\nint slow (void) { return 1; }\nint helper (int (*f) (void)) {\n  return f ();\n}\n", 3, "lines put in");
        edit("c.c", "int alone (void) { return slow (); }\n", 1, "a call added");
        edit("c.c", "int alone (void) {\n  int never_seen_before = 2;\n  return never_seen_before;\n}\n", 1, "a name no file had");
        edit("b.c", "#include \"a.h\"\nstatic int cb (void) { return 3; }\nstatic struct ops o = { .go = cb };\nint main (void) {\n  return slow ();\n}\n", 1, "a call and a bind changed");
        // A function put in: its own file, and who names it.
        edit("c.c", "int alone (void) { return 2; }\nint another (void) { return alone (); }\n", 1, "a function added");
        // Put in before the functions others call: theirs are numbered
        // anew, and calls to them from files not read again follow. (And
        // `helper` calls its parameter a line further down: a.h, which
        // names it, is resolved again too.)
        let a_c = "int first (void) { return 0; }\nint slow (void) { return 1; }\nint helper (int (*f) (void)) {\n  return f ();\n}\n";
        edit("a.c", &format!("#include \"a.h\"\n{a_c}"), 2, "a function put in first");
        // Renamed: who named it as it was (a.h, b.c) or is now.
        edit("a.c", &format!("#include \"a.h\"\n{}", a_c.replace("int slow", "int slower")), 3, "a function renamed");
        edit("c.c", "int counter;\nint alone (void) { return 2; }\nint another (void) { return alone (); }\n", 1, "a variable put in");
        edit("c.c", "int counter;\nint alone (void) { return 2; }\n", 1, "a function taken out");
        // Under another #if group: as a function changed, its own file and
        // who names it (no other file names `alone`; a.h and b.c name `slow`,
        // a.c defining `slower` now).
        edit("c.c", "int counter;\n#ifdef FAST\nint alone (void) { return 2; }\n#endif\n", 1, "a function put under #ifdef");
        edit("c.c", "int counter;\n#ifdef FAST\nint alone (void) { return 2; }\n#endif\n#if 0\n#endif\n", 1, "an #if around nothing");
        edit("a.h", "struct ops { int (*go) (void); };\n#ifdef FAST\nint fast (void);\nint slow (void);\n#endif\nint helper (int (*f) (void));\n", 2, "a declaration put under #ifdef");
        edit("a.h", "struct ops { int (*go) (void); int (*stop) (void); };\n#ifdef FAST\nint fast (void);\nint slow (void);\n#endif\nint helper (int (*f) (void));\n", n, "a member added");
        // Saved as it was: nothing to link.
        let up = s.update(&[PathBuf::from("c.c")]);
        assert_eq!((up.changed, up.link_ms), (0, 0.0));
    }

    #[test]
    fn a_session_read_back_relinks_from_the_saved_graph() {
        let d = Dir::new("relink-saved");
        d.write("a.h", "int slow (void);\nint helper (int (*f) (void));\n");
        d.write("a.c", "#include \"a.h\"\nint slow (void) { return 1; }\nint helper (int (*f) (void)) {\n  return f ();\n}\n");
        d.write("b.c", "#include \"a.h\"\nstatic int cb (void) { return 3; }\nint main (void) {\n  helper (cb);\n  return slow ();\n}\n");
        d.write("c.c", "int alone (void) { return 2; }\n");
        let fresh = |d: &Dir| layout(&Session::open(&d.0, Options::default()).graph);
        drop(opened(&d.0));
        // Read back, its first edit is resolved alone.
        let (mut s, up) = opened(&d.0);
        assert_eq!(up.extracted, 0);
        let c = d.write("c.c", "int alone (void) { return slow (); }\n");
        s.update(&[c]);
        assert_eq!(s.stats.resolved_files, 1, "the first edit after a start");
        assert!(layout(&s.graph) == fresh(&d), "the graph differs from one made anew");
        while s.save_some(usize::MAX) {}
        drop(s);
        // Edited while no session had it open: the start relinks from the
        // saved graph.
        d.write("c.c", "int alone (void) { return 4; }\n");
        let (s, up) = opened(&d.0);
        assert_eq!((up.extracted, s.stats.resolved_files), (1, 1), "a file edited before a start");
        assert!(layout(&s.graph) == fresh(&d), "the graph differs from one made anew");
    }

    #[test]
    fn an_edited_macro_body_changes_the_names_made_from_it_elsewhere() {
        let d = Dir::new("body");
        d.write("a.h", "#define NAME(x) x##_v1\n");
        d.write("b.c", "#include \"a.h\"\nint NAME (run) (void) { return 0; }\n");
        let mut s = Session::open(&d.0, Options::default());
        assert_eq!((functions(&s, "run_v1"), functions(&s, "run_v2")), (1, 0));
        let a = d.write("a.h", "#define NAME(x) x##_v2\n");
        let up = s.update(&[a]);
        assert_eq!((up.changed, up.extracted), (1, 1), "only a.h is read again; b.c is re-expanded");
        assert_eq!((functions(&s, "run_v1"), functions(&s, "run_v2")), (0, 1));
    }

    #[test]
    fn a_macro_that_changes_character_has_its_users_extracted_again() {
        let d = Dir::new("kind");
        d.write("a.h", "#define TAG(x) x\n");
        d.write("b.c", "#include \"a.h\"\nint TAG (run) (void) { return 0; }\nint other (void) { return 1; }\n");
        d.write("c.c", "int unrelated (void) { return 2; }\n");
        let mut s = Session::open(&d.0, Options::default());
        assert_eq!(functions(&s, "run_x"), 0);
        // TAG now pastes: it has to be expanded where it is used.
        let a = d.write("a.h", "#define TAG(x) x##_x\n");
        let up = s.update(&[a]);
        assert!(up.macros_reclassified >= 1);
        assert_eq!(up.extracted, 2, "a.h and b.c, not c.c");
        assert_eq!((functions(&s, "run_x"), functions(&s, "other"), functions(&s, "unrelated")), (1, 1, 1));
    }

    #[test]
    fn a_saved_index_is_read_back_and_only_changes_are_parsed() {
        let d = Dir::new("saved");
        let cache = d.0.join(".cache");
        d.write("a.h", "#define TAG(x) x\n");
        d.write("b.c", "#include \"a.h\"\nint TAG (run) (void) { return other (); }\nint other (void) { return 1; }\n");
        d.write("c.c", "int unrelated (void) { return 2; }\n");
        let open = |d: &Dir| Session::open_cached(&d.0, Options::default(), cache.clone());

        let (s, up) = open(&d);
        assert_eq!((up.loaded, up.extracted), (0, 3), "nothing saved yet");
        let edges = s.graph.out.len();
        drop(s);

        let (s, up) = open(&d);
        assert_eq!((up.loaded, up.extracted), (3, 0), "all read back");
        assert_eq!((s.graph.out.len(), functions(&s, "other"), functions(&s, "unrelated")), (edges, 1, 1));
        drop(s);

        // An edit while nothing was running.
        d.write("c.c", "int unrelated (void) { return 3; }\nint added (void) { return unrelated (); }\n");
        let (s, up) = open(&d);
        assert_eq!((up.loaded, up.changed, up.extracted), (3, 1, 1));
        assert_eq!(functions(&s, "added"), 1);
        drop(s);

        // A macro changed character while nothing was running: its users
        // are parsed again though their text is the same.
        d.write("a.h", "#define TAG(x) x##_x\n");
        let (s, up) = open(&d);
        assert_eq!((up.loaded, up.extracted), (3, 2), "a.h and b.c, not c.c");
        assert_eq!((functions(&s, "run_x"), functions(&s, "added")), (1, 1));
        drop(s);

        // A file deleted, another created.
        std::fs::remove_file(d.0.join("c.c")).unwrap();
        d.write("e.c", "int fresh (void) { return 0; }\n");
        let (s, up) = open(&d);
        assert_eq!((up.loaded, up.removed, up.added, s.files()), (3, 1, 1, 3));
        assert_eq!((functions(&s, "fresh"), functions(&s, "unrelated")), (1, 0));
        drop(s);
        let (s, up) = open(&d);
        assert_eq!((up.loaded, up.extracted, functions(&s, "fresh")), (3, 0, 1));
    }

    #[test]
    fn a_loop_macro_does_not_lose_the_functions_after_it() {
        let d = Dir::new("loops");
        d.write(
            "loops.h",
            "#define for_each_bit(b, n) for ((b) = 0; (b) < (n); (b)++)\n#define for_each_cpu(c) for_each_bit(c, 64)\n#define skip_spaces(p) while (*(p) == ' ') ++(p)\n",
        );
        d.write(
            "a.c",
            "#include \"loops.h\"\nint g (int x) { return x; }\nint f (void)\n{\n\tint i, sum = 0;\n\tfor_each_cpu(i)\n\t\tsum += g (i);\n\treturn sum;\n}\nint h (char *p) { skip_spaces(p); return g (1); }\nint k (void) { return h (0); }\n",
        );
        let s = Session::open(&d.0, Options::default());
        assert_eq!((functions(&s, "f"), functions(&s, "h"), functions(&s, "k")), (1, 1, 1));
        let g = &s.graph;
        let gid = (0..g.syms.len() as u32).find(|&x| g.sym_name(x) == "g" && g.syms[x as usize].kind == kind::FUNCTION).unwrap();
        let mut callers: Vec<&str> = crate::callers_through_macros(g, gid).iter().map(|c| g.sym_name(c.caller)).collect();
        callers.sort_unstable();
        assert_eq!(callers, ["f", "h"]);
    }

    #[test]
    fn a_body_after_a_macro_with_no_type_before_it_is_the_function_it_makes() {
        let d = Dir::new("syscall");
        d.write(
            "sys.h",
            "#define SYSCALL_DEFINE1(name, t, a) \\\n\tstatic long __do_sys_##name(t a); \\\n\tlong __x64_sys_##name(t a) { return __do_sys_##name(a); } \\\n\tstatic long __do_sys_##name(t a)\n",
        );
        d.write("open.c", "#include \"sys.h\"\nstatic int helper (int a) { return a; }\n/* opens */\nSYSCALL_DEFINE1(open, int, flags)\n{\n\treturn helper (flags);\n}\n");
        let s = Session::open(&d.0, Options::default());
        let g = &s.graph;
        let calls = |from: &str| -> Vec<&str> {
            let f = (0..g.syms.len() as u32).find(|&x| g.sym_name(x) == from && g.syms[x as usize].flags & crate::model::flag::DECL == 0).unwrap();
            crate::callees_through_slots(g, f).iter().map(|c| g.sym_name(c.caller)).collect()
        };
        assert_eq!((calls("__x64_sys_open"), calls("__do_sys_open")), (vec!["__do_sys_open"], vec!["helper"]));
    }

    #[test]
    fn a_macro_is_only_seen_where_its_definition_can_be_read() {
        let d = Dir::new("scoped");
        for dir in ["include/linux", "tools/include/linux", "tools/prog", "drivers", "arch/parisc"] {
            std::fs::create_dir_all(d.0.join(dir)).unwrap();
        }
        d.write("include/linux/spinlock.h", "static inline void unlock (int *l, unsigned long f)\n{\n\thelper (f);\n}\n");
        d.write("drivers/a.c", "#include <linux/spinlock.h>\nvoid helper (unsigned long f) { }\nvoid user (int *l) { unlock (l, 0); }\n");
        // Another program's macro of the name, and a file's own.
        d.write("tools/include/linux/spinlock.h", "#define unlock(x, f) (void)f, pthread_mutex_unlock(x)\n");
        d.write("tools/prog/t.c", "#include <linux/spinlock.h>\nvoid t (int *m) { unlock (m, 0); }\n");
        d.write("arch/parisc/fw.c", "# define unlock(a, b)\nvoid fw (void) { unlock (0, 0); }\n");
        let s = Session::open(&d.0, Options::default());
        assert_eq!(functions(&s, "unlock"), 1, "the function in include/ is not taken for either macro");
        let g = &s.graph;
        let unlock = (0..g.syms.len() as u32).find(|&x| g.sym_name(x) == "unlock" && g.syms[x as usize].kind == kind::FUNCTION).unwrap();
        let callers: Vec<&str> = crate::callers_through_macros(g, unlock).iter().map(|c| g.sym_name(c.caller)).collect();
        assert_eq!(callers, ["user"]);
    }

    #[test]
    fn a_file_said_to_change_that_did_not_is_not_parsed_again() {
        let d = Dir::new("touched");
        let a = d.write("a.c", "int a (void) { return 0; }\n");
        let mut s = Session::open(&d.0, Options::default());
        // What Windows reports of a file that was only read.
        let up = s.update(std::slice::from_ref(&a));
        assert_eq!((up.changed, up.extracted), (0, 0));
        d.write("a.c", "int a (void) { return 1; }\nint b (void) { return a (); }\n");
        let up = s.update(&[a]);
        assert_eq!((up.changed, up.extracted, functions(&s, "b")), (1, 1, 1));
    }

    #[test]
    fn a_file_included_by_name_is_found_again_without_reading_the_sources() {
        let d = Dir::new("included");
        let cache = d.0.join(".cache");
        d.write("t.c", "#include \"rows.def\"\nint t (void) { return 0; }\n");
        d.write("rows.def", "int row (void) { return 1; }\n");
        d.write("other.def", "int not_included (void) { return 1; }\n");
        let open = |d: &Dir| Session::open_cached(&d.0, Options::default(), cache.clone());
        let (s, _) = open(&d);
        assert_eq!((s.files(), functions(&s, "row"), functions(&s, "not_included")), (2, 1, 0));
        drop(s);
        // As it was: the includes come from what was saved.
        let (s, up) = open(&d);
        assert_eq!((up.loaded, up.extracted, s.files(), functions(&s, "row")), (2, 0, 2, 1));
        drop(s);
        // The source changed while nothing ran: read, and it includes another.
        d.write("t.c", "#include \"other.def\"\nint t (void) { return 2; }\n");
        let (s, up) = open(&d);
        assert_eq!((up.removed, up.added, up.changed), (1, 1, 1), "rows.def, other.def, t.c");
        assert_eq!((s.files(), functions(&s, "row"), functions(&s, "not_included")), (2, 0, 1));
    }

    #[test]
    fn the_scope_kept_in_the_tree_says_what_is_indexed() {
        let d = Dir::new("scope");
        std::fs::create_dir_all(d.0.join("lib")).unwrap();
        std::fs::create_dir_all(d.0.join("tests")).unwrap();
        d.write("lib/a.c", "int a (void) { return 0; }\n");
        d.write("tests/t.c", "int t (void) { return a (); }\n");
        d.write("main.c", "int main (void) { return a (); }\n");
        let cache = d.0.join("cache-outside-scan");
        let open = |d: &Dir| Session::open_cached(&d.0, Options::default(), cache.clone()).0;

        let mut s = open(&d);
        assert_eq!((s.files(), functions(&s, "t")), (3, 1));
        // Leave the tests out; the setting goes into the tree.
        let up = s.set_scope(Scope { include: vec![], exclude: vec!["tests".into()] }).unwrap();
        assert_eq!((up.removed, s.files(), functions(&s, "t"), functions(&s, "a")), (1, 2, 0, 1));
        assert!(Scope::config_path(&d.0).is_file());
        drop(s);

        // The next start finds the setting by itself.
        let mut s = open(&d);
        assert_eq!((s.files(), functions(&s, "t"), s.scope().exclude.len()), (2, 0, 1));
        // Only `lib`: a file outside it is out even when told it changed.
        s.set_scope(Scope { include: vec!["lib".into()], exclude: vec![] }).unwrap();
        assert_eq!((s.files(), functions(&s, "main")), (1, 0));
        assert_eq!(s.update(&[PathBuf::from("main.c")]).added, 0);
        // Back to everything; and a sync picks up what changed meanwhile.
        s.set_scope(Scope::default()).unwrap();
        assert_eq!(s.files(), 3);
        d.write("lib/b.c", "int b (void) { return 1; }\n");
        std::fs::remove_file(d.0.join("main.c")).unwrap();
        let up = s.sync();
        assert_eq!((up.added, up.removed, functions(&s, "b"), functions(&s, "main")), (1, 1, 1, 0));
    }

    #[test]
    fn on_a_definition_s_own_name_that_definition_is_meant() {
        let d = Dir::new("own-name");
        d.write("s1.c", "void target (void);\nstatic void helper (void) { target (); }\nvoid s1_entry (void) { helper (); }\n");
        d.write("s2.c", "void leaf (void);\nstatic void helper (void) { leaf (); }\nvoid s2_entry (void) { helper (); }\n");
        let s = Session::open(&d.0, Options::default());
        let g = &s.graph;
        let files = |found: Vec<u32>| found.iter().map(|&x| g.file_path(g.syms[x as usize].file).to_string()).collect::<Vec<_>>();
        // Each file's own `static` function, not the other's.
        assert_eq!(files(crate::definition_at(g, "s1.c", 2, "helper")), ["s1.c"]);
        assert_eq!(files(crate::definition_at(g, "s2.c", 2, "helper")), ["s2.c"]);
        // A call: what it was resolved to.
        assert_eq!(files(crate::definition_at(g, "s2.c", 3, "helper")), ["s2.c"]);
    }

    #[test]
    fn the_calls_the_conditions_switch_off_are_found_by_reading_again_without_them() {
        let d = Dir::new("excluded");
        d.write("a.c", "int g_flag;\nstatic void leaf (void) { g_flag = 1; }\nvoid mid (void) { leaf (); }\n#ifdef FEATURE_X\nvoid only_x (void) { mid (); }\n#endif\nvoid top (void) {\n    mid ();\n#if 0\n    leaf ();\n#endif\n}\n");
        d.write("b.c", "void mid (void);\nvoid top (void);\nvoid other (void) { top (); mid (); }\n#ifdef FEATURE_X\nvoid also (void) { mid (); }\n#endif\n");
        let mut s = Session::open(&d.0, Options::default());
        // Nothing configured: FEATURE_X is not decided, nothing is switched off.
        assert_eq!(functions(&s, "only_x"), 1);
        assert!(s.excluded_calls("mid", None, 100).is_empty());
        // What the settings do not define is not defined: those branches are
        // not indexed, and found again for asking.
        s.set_conditions(&Settings { assume_undefined: vec!["*".into()], ..Settings::default() }).unwrap();
        assert_eq!((functions(&s, "only_x"), functions(&s, "also")), (0, 0));
        let off = |file: &str, caller: &str| Excluded { file: file.into(), caller: caller.into(), caller_line: 5, lines: vec![5], deciding: vec![4] };
        assert_eq!(s.excluded_calls("mid", None, 100), [off("a.c", "only_x"), off("b.c", "also")]);
        assert_eq!(s.excluded_calls("mid", Some("b.c"), 100), [off("b.c", "also")]);
        assert_eq!(s.excluded_calls("mid", None, 1).len(), 1);
        // (`#if 0` is switched off whatever is configured.)
        assert!(s.excluded_calls("leaf", Some("a.c"), 100).is_empty());
        // The conditions are as they were.
        assert!(s.sets.conditions() == s.conditions());
        assert_eq!(functions(&s, "only_x"), 0);
    }

    #[test]
    fn compile_conditions_decide_which_branches_are_indexed() {
        let d = Dir::new("conditions");
        d.write("a.c", "#ifdef CONFIG_NET\nint net_init (void) { return helper (); }\n#else\nint net_stub (void) { return 0; }\n#endif\nint helper (void) { return 1; }\n");
        d.write("dot-config", "CONFIG_NET=y\n# CONFIG_USB is not set\n");
        let cache = d.0.join("cache-outside-scan");
        let open = |d: &Dir| Session::open_cached(&d.0, Options::default(), cache.clone());

        // Nothing configured: both branches, as before.
        let (mut s, _) = open(&d);
        assert_eq!((functions(&s, "net_init"), functions(&s, "net_stub")), (1, 1));
        // Each only as sure as the directive that opens it.
        let facts = s.facts_of("a.c").unwrap();
        let undecided: Vec<(u32, u32, u32)> = facts.undecided.iter().map(|u| (u.0, u.1, u.2)).collect();
        assert_eq!((undecided, facts.inactive.clone()), (vec![(2, 2, 1), (4, 4, 3)], vec![]));
        // Configured from a file: only the branch that is compiled.
        let settings = Settings { condition_files: vec!["dot-config".into()], ..Settings::default() };
        let up = s.set_conditions(&settings).unwrap();
        assert_eq!((up.extracted, s.conditions_known()), (1, 3));
        assert_eq!((functions(&s, "net_init"), functions(&s, "net_stub"), functions(&s, "helper")), (1, 0, 1));
        // The lines switched off are known, to find nothing from them.
        assert_eq!(s.facts_of("a.c").map(|f| (f.inactive.clone(), f.undecided.clone())), Some((vec![(4, 4)], vec![])));
        // The scope, written to the same file, leaves the conditions alone.
        s.set_scope(Scope::default()).unwrap();
        assert_eq!(s.condition_settings(), settings);
        drop(s);

        // The next start is under the same conditions, from the save.
        let (mut s, up) = open(&d);
        assert_eq!((up.loaded, up.extracted, functions(&s, "net_stub")), (1, 0, 0));
        // Turned the other way by hand in the settings.
        let mut other = settings.clone();
        other.undefines.push("CONFIG_NET".into());
        s.set_conditions(&other).unwrap();
        assert_eq!((functions(&s, "net_init"), functions(&s, "net_stub")), (0, 1));
        assert_eq!(s.facts_of("a.c").map(|f| f.inactive.clone()), Some(vec![(2, 2)]));
        drop(s);
        // Conditions changed while nothing was running: the save is rebuilt.
        Settings::default().save(&d.0).unwrap();
        let (s, up) = open(&d);
        assert_eq!((up.loaded, functions(&s, "net_init"), functions(&s, "net_stub")), (0, 1, 1));
    }

    #[test]
    fn what_a_file_defines_before_a_header_overrules_the_settings_in_that_compilation() {
        // The build says CONFIG_FOO is off and DEBUGX is on; `override.c`
        // turns the one on and the other off before it includes the header,
        // so the compiler reads it the other way there.
        let d = Dir::new("override-settings");
        d.write("cfg.h", "#ifdef CONFIG_FOO\n#define M1(x) foo_on(x)\n#else\n#define M1(x) foo_off(x)\n#endif\n#ifdef DEBUGX\n#define DBG(x) dbg_on(x)\n#else\n#define DBG(x) dbg_off(x)\n#endif\n#ifdef FORCED\n#define FRC(x) forced_on(x)\n#else\n#define FRC(x) forced_off(x)\n#endif\n");
        d.write("impls.c", "void foo_on (int x) {}\nvoid foo_off (int x) {}\nvoid dbg_on (int x) {}\nvoid dbg_off (int x) {}\nvoid forced_on (int x) {}\nvoid forced_off (int x) {}\n");
        d.write("main.c", "#include \"cfg.h\"\nint plain (void) { M1 (1); DBG (1); FRC (1); return 0; }\n");
        d.write("override.c", "#define CONFIG_FOO 1\n#undef DEBUGX\n#undef FORCED\n#include \"cfg.h\"\nint overridden (void) { M1 (1); DBG (1); FRC (1); return 0; }\n");
        d.write("dot-config", "# CONFIG_FOO is not set\nDEBUGX=1\n");
        let (mut s, _) = Session::open_cached(&d.0, Options::default(), d.0.join("cache-outside-scan"));
        // (What the settings themselves define is theirs to say, over the
        // sources: `FORCED` stays on in `override.c`.)
        let mut settings = Settings { condition_files: vec!["dot-config".into()], ..Settings::default() };
        settings.defines.insert("FORCED".into(), "1".into());
        s.set_conditions(&settings).unwrap();
        let g = &s.graph;
        // Who reaches each, and for sure.
        let reached = |name: &str| -> Vec<(String, bool)> {
            let f = g.find(name).iter().copied().find(|&x| g.syms[x as usize].kind == kind::FUNCTION).unwrap();
            let mut callers: Vec<(String, bool)> = crate::callers_through_macros(g, f).iter().filter(|c| g.syms[c.caller as usize].kind == kind::FUNCTION).map(|c| (g.sym_name(c.caller).to_string(), !c.ambiguous)).collect();
            callers.sort();
            callers
        };
        let sure = |who: &str| vec![(who.to_string(), true)];
        assert_eq!(reached("foo_on"), sure("overridden"));
        assert_eq!(reached("foo_off"), sure("plain"));
        assert_eq!(reached("dbg_on"), sure("plain"));
        assert_eq!(reached("dbg_off"), sure("overridden"));
        assert_eq!((reached("forced_on").len(), reached("forced_off")), (2, vec![]));
    }

    #[test]
    fn a_macro_only_the_settings_define_is_expanded_where_it_is_used() {
        // `-D`s with a name or a call for a value, which no file defines (or
        // only as a default the build's value switches off): the compiler
        // has them from its command line.
        let d = Dir::new("settings-macros");
        d.write("h.h", "void my_open (int x);\nvoid my_open64 (int x);\n#ifndef BACKEND\n#define BACKEND default_be\n#endif\n#define CALL(x) BACKEND (x)\n");
        d.write("impls.c", "void custom_be (int x) {}\nvoid default_be (int x) {}\nvoid run_impl (int x) {}\nvoid my_open64 (int x) {}\nvoid log_impl (const char *s) {}\n");
        d.write("main.c", "#include \"h.h\"\nint direct (void) { BACKEND (1); return 0; }\nint nested (void) { CALL (2); return 0; }\nint pasted (void) { WRAP (run, 3); return 0; }\nint quoted (void) { LOGV (hello); return 0; }\nint renamed (void) { my_open (4); return 0; }\n");
        d.write("build-defines.txt", "#define BACKEND custom_be\n#define WRAP(f, x) f##_impl (x)\n");
        let (mut s, _) = Session::open_cached(&d.0, Options::default(), d.0.join("cache-outside-scan"));
        let mut settings = Settings { condition_files: vec!["build-defines.txt".into()], ..Settings::default() };
        settings.defines.insert("LOGV(x)".into(), "log_impl (#x)".into());
        settings.defines.insert("my_open".into(), "my_open64".into());
        s.set_conditions(&settings).unwrap();
        let callees = |s: &Session, caller: &str| -> Vec<(String, bool)> {
            let g = &s.graph;
            let mut out: Vec<(String, bool)> = g.find(caller).iter().flat_map(|&f| g.refs_from(f)).filter(|e| e.kind() == crate::model::refkind::CALL && g.syms[e.other as usize].kind == kind::FUNCTION).map(|e| (g.sym_name(e.other).to_string(), !e.ambiguous())).collect();
            out.sort();
            out.dedup();
            out
        };
        let sure = |name: &str| vec![(name.to_string(), true)];
        assert_eq!(callees(&s, "direct"), sure("custom_be"));
        assert_eq!(callees(&s, "nested"), sure("custom_be"));
        assert_eq!(callees(&s, "pasted"), sure("run_impl"));
        assert_eq!(callees(&s, "quoted"), sure("log_impl"));
        // (A use of the name is the macro: not the function of that name.)
        assert_eq!(callees(&s, "renamed"), sure("my_open64"));
        // Without them, as before: the default (under an `#ifndef` nothing
        // settles now, so one reading), and no expansion of the rest.
        s.set_conditions(&Settings::default()).unwrap();
        let maybe = |name: &str| vec![(name.to_string(), false)];
        assert_eq!((callees(&s, "direct"), callees(&s, "pasted"), callees(&s, "renamed")), (maybe("default_be"), vec![], sure("my_open")));
    }

    #[test]
    fn a_condition_on_a_macro_whose_value_names_a_switch_a_source_changes_is_read_per_compilation() {
        // `#if DBGV`, `DBGV` standing for `DEBUGX`, which the build turns on
        // and `override.c` off before it includes the header.
        let d = Dir::new("override-through-a-value");
        d.write("config.h", "#define DBGV DEBUGX\n");
        d.write("h.h", "#include \"config.h\"\n#if DBGV\n#define D(x) dbg_on(x)\n#else\n#define D(x) dbg_off(x)\n#endif\n");
        d.write("impls.c", "void dbg_on (int x) {}\nvoid dbg_off (int x) {}\n");
        d.write("main.c", "#include \"h.h\"\nint plain (void) { D (1); return 0; }\n");
        d.write("override.c", "#undef DEBUGX\n#include \"h.h\"\nint overridden (void) { D (1); return 0; }\n");
        d.write("dot-config", "DEBUGX=1\n");
        let (mut s, _) = Session::open_cached(&d.0, Options::default(), d.0.join("cache-outside-scan"));
        s.set_conditions(&Settings { condition_files: vec!["dot-config".into()], ..Settings::default() }).unwrap();
        let g = &s.graph;
        let reached = |name: &str| -> Vec<(String, bool)> {
            let f = g.find(name).iter().copied().find(|&x| g.syms[x as usize].kind == kind::FUNCTION).unwrap();
            let mut callers: Vec<(String, bool)> = crate::callers_through_macros(g, f).iter().filter(|c| g.syms[c.caller as usize].kind == kind::FUNCTION).map(|c| (g.sym_name(c.caller).to_string(), !c.ambiguous)).collect();
            callers.sort();
            callers
        };
        assert_eq!((reached("dbg_on"), reached("dbg_off")), (vec![("plain".to_string(), true)], vec![("overridden".to_string(), true)]));
    }

    #[test]
    fn a_file_read_again_after_a_start_from_the_save_is_read_under_the_set_in_force() {
        let d = Dir::new("second-set");
        let set = |name: &str, value: u32| {
            format!(
                "<configuration name=\"{name}\"><folderInfo><toolChain id=\"com.arm.toolchain.ac5.exe.{name}\" name=\"ARM Compiler 5\" superClass=\"com.arm.toolchain.ac5.exe\"><tool name=\"ARM C Compiler 5\"><option valueType=\"definedSymbols\"><listOptionValue value=\"WITH_LOG={value}\"/></option></tool></toolChain></folderInfo></configuration>"
            )
        };
        d.write(".cproject", &format!("<cproject>{}{}</cproject>", set("Debug", 1), set("Release", 0)));
        d.write("src/a.c", "#if (!WITH_LOG)\nvoid quiet(void) {}\n#endif\nvoid run(void) {}\n");
        let cache = d.0.join("cache-outside-scan");
        let open = |d: &Dir| Session::open_cached(&d.0, Options::default(), cache.clone());
        let inactive = |s: &Session| s.facts_of("src/a.c").map(|f| f.inactive.clone());

        // The first set found is in force; the second is chosen.
        let (mut s, _) = open(&d);
        assert_eq!(inactive(&s), Some(vec![(2, 2)]));
        let mut project = crate::cond::Project::load(&d.0);
        project.active = Some("Release".into());
        s.set_condition_project(&project).unwrap();
        assert_eq!(inactive(&s), Some(vec![]));
        while s.save_some(usize::MAX) {}
        drop(s);

        // Edited while nothing ran: read again under the second set.
        std::thread::sleep(std::time::Duration::from_millis(20));
        d.write("src/a.c", "#if (WITH_LOG)\nvoid log_line(void) {}\n#endif\n");
        let (mut s, up) = open(&d);
        assert_eq!((up.loaded, up.extracted), (1, 1));
        assert_eq!(inactive(&s), Some(vec![(2, 2)]));
        // And so after an edit while it runs.
        d.write("src/a.c", "#if (WITH_LOG)\nvoid log_line(void) {}\n#endif\nvoid run(void) {}\n");
        s.update(&[PathBuf::from("src/a.c")]);
        assert_eq!(inactive(&s), Some(vec![(2, 2)]));
    }

    #[test]
    fn an_edit_that_only_moves_directives_is_indexed_as_from_nothing() {
        let d = Dir::new("moved");
        d.write("config.h", "#ifndef CONFIG_H\n#define CONFIG_H\n#define USE_NET 1\n#define USE_USB 0\n#endif\n");
        d.write("net.h", "#if USE_NET\nint net_init (void);\n#endif\n");
        let text = |above: &str, between: &str| {
            format!("{above}#include \"config.h\"\n#include \"net.h\"\n#if USE_NET\nint net_up (void) {{ return net_init (); }}\n#else\nint net_down (void) {{ return 0; }}\n#endif\n{between}#if USE_USB\nint usb_init (void) {{ return 1; }}\n#endif\nint run (void) {{ return net_up (); }}\n")
        };
        d.write("a.c", &text("", ""));
        d.write("b.c", "#define USE_NET 0\n#include \"net.h\"\nint quiet (void) { return 0; }\n");
        let cache = d.0.join("cache-outside-scan");
        let (mut s, _) = Session::open_cached(&d.0, Options::default(), cache.clone());
        let same = |s: &Session| {
            let fresh = Session::open(&d.0, Options::default());
            assert_eq!(shape(s), shape(&fresh));
            assert_eq!(s.conditions(), fresh.conditions());
            for f in ["a.c", "b.c", "net.h"] {
                let of = |s: &Session| s.facts_of(f).map(|x| (x.inactive.clone(), x.undecided.iter().map(|u| (u.0, u.1, u.2)).collect::<Vec<_>>()));
                assert_eq!(of(s), of(&fresh), "{f}");
            }
        };
        same(&s);
        // (The sources decide the #ifs of a.c: what is said of them moves.)
        assert!(s.conditions().source().is_some_and(|x| x.decided() >= 2));
        // Lines put in above the includes, and between the #ifs.
        d.write("a.c", &text("/* one */\n/* two */\n\n", "int more (void) { return 2; }\n\n"));
        let up = s.update(&[d.0.join("a.c")]);
        assert_eq!(up.extracted, 1);
        same(&s);
        // And taken out again, from the save.
        while s.save_some(usize::MAX) {}
        drop(s);
        d.write("a.c", &text("", "\n"));
        let (s, up) = Session::open_cached(&d.0, Options::default(), cache);
        assert_eq!((up.loaded, up.extracted), (4, 1));
        same(&s);
    }

    #[test]
    fn a_definition_no_if_tests_is_settled_from_where_it_stood() {
        let d = Dir::new("defined");
        d.write("config.h", "#ifndef CONFIG_H\n#define CONFIG_H\n#define USE_NET 1\n#define USE_USB 0\n#endif\n");
        d.write("net.h", "#if USE_NET\n#define NET_SEND(x) net_send (x)\nint net_send (int);\n#endif\n");
        let a = |more: &str| format!("#include \"config.h\"\n#include \"net.h\"\n{more}#if USE_NET\nint net_up (void) {{ return NET_SEND (1); }}\n#endif\n#if USE_USB\nint usb_init (void) {{ return 1; }}\n#endif\n");
        d.write("a.c", &a(""));
        d.write("b.c", "#include \"net.h\"\nint quiet (void) { return 0; }\n");
        let (mut s, _) = Session::open_cached(&d.0, Options::default(), d.0.join("cache-outside-scan"));
        let same = |s: &Session| {
            let fresh = Session::open(&d.0, Options::default());
            assert_eq!(shape(s), shape(&fresh));
            assert_eq!(s.conditions(), fresh.conditions());
            assert!(s.defines.iter().map(Packed::get).eq(fresh.defines.iter().map(Packed::get)), "definitions differ");
            assert_eq!(s.sets.digest(), fresh.sets.digest());
            assert!(s.sets.reclassified(&fresh.sets).is_empty());
        };
        same(&s);
        // A macro of a.c's own, which no #if tests: from where it stood.
        d.write("a.c", &a("#define TIMES(x) ((x) * 2)\nint twice (void) { return TIMES (net_up ()); }\n"));
        let up = s.update(&[d.0.join("a.c")]);
        assert_eq!((up.settled, up.settled_again), (false, true));
        same(&s);
        // One in a header that the value of a tested name refers to: from nothing.
        d.write("config.h", "#ifndef CONFIG_H\n#define CONFIG_H\n#define NET_ON 0\n#define USE_NET NET_ON\n#define USE_USB 0\n#endif\n");
        let up = s.update(&[d.0.join("config.h")]);
        assert!(up.settled && !up.settled_again);
        same(&s);
        assert_eq!(functions(&s, "net_up"), 0);
        // Its value changed: tested through USE_NET, from nothing again.
        d.write("config.h", "#ifndef CONFIG_H\n#define CONFIG_H\n#define NET_ON 1\n#define USE_NET NET_ON\n#define USE_USB 0\n#endif\n");
        let up = s.update(&[d.0.join("config.h")]);
        assert!(up.settled && !up.settled_again);
        same(&s);
        assert_eq!(functions(&s, "net_up"), 1);
        // An #if put in: worked out again, only a.c read again.
        d.write("a.c", &a("#ifdef USE_USB\nint usb_probe (void) { return 3; }\n#endif\n"));
        let up = s.update(&[d.0.join("a.c")]);
        assert!(up.settled && !up.settled_again);
        same(&s);
        assert_eq!(functions(&s, "usb_probe"), 1);
        // And a macro that only stands for its value changed in it: the macro sets stand.
        d.write("config.h", "#ifndef CONFIG_H\n#define CONFIG_H\n#define NET_ON 1\n#define USE_NET NET_ON\n#define USE_USB 0\n#define LIMIT 4\n#endif\n");
        s.update(&[d.0.join("config.h")]);
        same(&s);
        d.write("config.h", "#ifndef CONFIG_H\n#define CONFIG_H\n#define NET_ON 1\n#define USE_NET NET_ON\n#define USE_USB 0\n#define LIMIT 5\n#endif\n");
        let up = s.update(&[d.0.join("config.h")]);
        assert_eq!(up.macros_reclassified, 0);
        same(&s);
    }

    #[test]
    fn a_header_its_readers_decide_otherwise_now_is_read_again() {
        let d = Dir::new("decided");
        d.write("config.h", "#define MODE 1\n");
        d.write("feat.h", "#if MODE\n#define FEAT_CALL(x) feat (x)\n#else\n#define FEAT_CALL(x) 0\n#endif\nint feat (int);\n");
        d.write("a.c", "#include \"config.h\"\n#include \"feat.h\"\nint go (void) { return FEAT_CALL (1); }\n");
        let mut s = Session::open(&d.0, Options::default());
        let same = |s: &Session| {
            let fresh = Session::open(&d.0, Options::default());
            assert_eq!(shape(s), shape(&fresh));
            assert_eq!(s.conditions(), fresh.conditions());
            assert!(s.defines.iter().map(Packed::get).eq(fresh.defines.iter().map(Packed::get)), "definitions differ");
            assert_eq!(s.sets.digest(), fresh.sets.digest());
        };
        same(&s);
        // (What feat.h defines is what its #if comes to.)
        let feat = |s: &Session| s.defines[s.files.iter().position(|p| p.ends_with("feat.h")).unwrap()].get();
        let mut seen = vec![feat(&s)];
        // The value an #if of feat.h tests, and then the #ifs around it.
        for text in ["#define MODE 0\n", "#ifndef CONFIG_H\n#define CONFIG_H\n#define MODE 1\n#endif\n", "#if 1\n#define MODE 0\n#endif\n"] {
            d.write("config.h", text);
            let up = s.update(&[d.0.join("config.h")]);
            assert!(up.settled && !up.settled_again);
            same(&s);
            seen.push(feat(&s));
        }
        assert!(seen[0] != seen[1] && seen[1] != seen[2] && seen[0] == seen[2] && seen[1] == seen[3]);
    }

    #[test]
    fn a_header_a_source_decides_otherwise_now_is_read_again() {
        let d = Dir::new("decided-by-source");
        d.write("feat.h", "#if MODE\n#define FEAT_CALL(x) feat (x)\n#else\n#define FEAT_CALL(x) 0\n#endif\nint feat (int);\n");
        let a = |more: &str, first: bool| {
            let (define, include) = ("#define MODE 1\n", "#include \"feat.h\"\n");
            let (x, y) = if first { (define, include) } else { (include, define) };
            // (Left open at the end, MODE is no name the sources know.)
            format!("{more}{x}{y}int go (void) {{ return FEAT_CALL (1); }}\n#undef MODE\n")
        };
        d.write("a.c", &a("", true));
        for i in 0..6 {
            d.write(&format!("z{i}.c"), &format!("int z{i} (void) {{ return {i}; }}\n"));
        }
        let mut s = Session::open(&d.0, Options::default());
        let same = |s: &Session| {
            let fresh = Session::open(&d.0, Options::default());
            assert_eq!(shape(s), shape(&fresh));
            assert_eq!(s.conditions(), fresh.conditions());
            assert!(s.defines.iter().map(Packed::get).eq(fresh.defines.iter().map(Packed::get)), "definitions differ");
            assert_eq!(s.sets.digest(), fresh.sets.digest());
        };
        same(&s);
        let feat = |s: &Session| s.defines[s.files.iter().position(|p| p.ends_with("feat.h")).unwrap()].get();
        let mut seen = vec![feat(&s)];
        // MODE defined after feat.h is read, then before again: an #if
        // more each time, so that the #ifs are worked out again.
        for (more, first) in [("#if 1\n#endif\n", false), ("#if 1\n#endif\n#if 1\n#endif\n", true)] {
            d.write("a.c", &a(more, first));
            let up = s.update(&[d.0.join("a.c")]);
            assert!(up.settled && !up.settled_again);
            same(&s);
            seen.push(feat(&s));
        }
        assert!(seen[0] != seen[1] && seen[0] == seen[2]);
    }

    #[test]
    fn ifs_around_code_are_worked_out_from_the_compilations_that_read_them() {
        let d = Dir::new("ifs-around-code");
        d.write("config.h", "#ifndef CONFIG_H\n#define CONFIG_H\n#define MODE 1\n#endif\n");
        d.write("feat.h", "#ifndef FEAT_H\n#define FEAT_H\n#if MODE\n#define FEAT_CALL(x) feat (x)\n#else\n#define FEAT_CALL(x) 0\n#endif\nint feat (int);\nint shown (void);\n#endif\n");
        let a = |above: &str, body: &str| format!("{above}#include \"config.h\"\n#include \"feat.h\"\n{body}int go (void) {{ return FEAT_CALL (1); }}\n");
        d.write("a.c", &a("", ""));
        d.write("b.c", "#include \"config.h\"\n#include \"feat.h\"\nint other (void) { return shown (); }\n");
        for i in 0..4 {
            d.write(&format!("z{i}.c"), &format!("int z{i} (void) {{ return {i}; }}\n"));
        }
        let mut s = Session::open(&d.0, Options::default());
        let same = |s: &Session, what: &str| {
            let fresh = Session::open(&d.0, Options::default());
            assert_eq!(shape(s), shape(&fresh), "{what}");
            assert_eq!(s.conditions(), fresh.conditions(), "{what}");
            assert!(s.defines.iter().map(Packed::get).eq(fresh.defines.iter().map(Packed::get)), "{what}: definitions differ");
            assert_eq!(s.sets.digest(), fresh.sets.digest(), "{what}");
        };
        let edit = |s: &mut Session, name: &str, text: &str, quick: bool, what: &str| {
            let up = s.update(&[d.write(name, text)]);
            assert!(up.settled, "{what}: settled");
            assert_eq!(up.settled_from_readers, quick, "{what}: from the compilations that read it");
            same(s, what);
        };
        same(&s, "opened");
        edit(&mut s, "a.c", &a("", "#ifdef MODE\nint on (void) { return 1; }\n#else\nint off (void) { return 0; }\n#endif\n"), true, "a function put under #ifdef");
        edit(&mut s, "a.c", &a("", "#ifdef MODE\nint on (void) { return 1; }\n#endif\n#if 0\nint never;\n#endif\n"), true, "an #if put in, one taken out");
        edit(&mut s, "feat.h", "#ifndef FEAT_H\n#define FEAT_H\n#if MODE\n#define FEAT_CALL(x) feat (x)\n#else\n#define FEAT_CALL(x) 0\n#endif\nint feat (int);\n#if MODE > 0\nint shown (void);\n#endif\n#endif\n", true, "a header's declaration put under #if");
        // Lines put in above the directives, nothing worked out anew: what
        // is kept moves with them.
        let up = s.update(&[d.write("a.c", &a("/* one */\n/* two */\n", "#ifdef MODE\nint on (void) { return 1; }\n#endif\n#if 0\nint never;\n#endif\n"))]);
        assert!(!up.settled);
        same(&s, "lines put in");
        edit(&mut s, "a.c", &a("/* one */\n/* two */\n", "#ifndef MODE\nint on (void) { return 1; }\n#endif\n"), true, "after lines put in");
        // A definition put under an #if: from every compilation, and then
        // from the readers again.
        edit(&mut s, "config.h", "#ifndef CONFIG_H\n#define CONFIG_H\n#ifndef NO_MODE\n#define MODE 1\n#endif\n#endif\n", false, "a definition put under #ifndef");
        edit(&mut s, "a.c", &a("", "#ifdef MODE\nint on (void) { return 1; }\n#endif\n"), true, "an #if, after that");
    }

    #[test]
    fn definitions_read_in_place_are_those_packed() {
        let d = |name: &str, i: u8| Define {
            name: name.as_bytes().to_vec(),
            function_like: i.is_multiple_of(2),
            deps: (i != 1).then(|| vec![b"a".to_vec(), b"bb".to_vec()]),
            hides: i == 1,
            refs: vec![b"r".to_vec(); i as usize],
            value: (i == 1).then(|| b"1 + X".to_vec()),
            certain: i == 0,
            fallback: i == 1,
            guard: i == 2,
            undef: i == 1,
            include: i == 2,
            test: i == 0,
            line: 300 + i as u32,
            local: i == 1,
            system: i == 2,
            head: b"for".to_vec(),
            branch: 5 << 16 | i as u64,
            unused: 3 << i,
            pasted: 1 << (40 + i),
            forwards: vec![(i, b"M".to_vec(), 2); i as usize + 1],
        };
        let list = vec![d("X", 0), d("YY", 1), d("inc.h", 2), d("Z", 3)];
        let packed = Packed::of(&list);
        let views = packed.view();
        let back: Vec<Define> = views
            .iter()
            .map(|v| Define {
                name: v.name.to_vec(),
                function_like: v.function_like,
                deps: v.deps.as_ref().map(|d| d.iter().map(|x| x.to_vec()).collect()),
                hides: v.hides,
                refs: v.refs.iter().map(|x| x.to_vec()).collect(),
                value: v.value.map(<[u8]>::to_vec),
                certain: v.certain,
                fallback: v.fallback,
                guard: v.guard,
                undef: v.undef,
                include: v.include,
                test: v.test,
                line: v.line,
                local: v.local,
                system: v.system,
                head: v.head.to_vec(),
                branch: v.branch,
                unused: v.unused,
                pasted: v.pasted,
                forwards: v.forwards.iter().map(|&(a, m, b)| (a, m.to_vec(), b)).collect(),
            })
            .collect();
        assert!(back == list);
    }

    #[test]
    fn a_changed_macro_is_expanded_again_where_it_was_asked_for() {
        let d = Dir::new("asked");
        let h1 = |body: &str, more: &str| format!("#define CAT(a, b) a ## b\n#define MAKE(n) int CAT (make_, n) (void) {{ return BODY; }}\n#define BODY {body}\n{more}");
        d.write("h1.h", &h1("0", ""));
        d.write("h2.h", "#define PLAIN(n) int n (void) { return 2; }\n");
        d.write("a.c", "#include \"h1.h\"\nint helper (void);\nMAKE (one)\n");
        d.write("b.c", "#include \"h2.h\"\nPLAIN (other)\n");
        d.write("c.c", "#include \"h1.h\"\nMAKE (two)\n");
        let mut s = Session::open(&d.0, Options::default());
        let same = |s: &Session| assert_eq!(shape(s), shape(&Session::open(&d.0, Options::default())));
        let again = |s: &mut Session| -> Vec<String> {
            let mut v: Vec<String> = s.cache.take_changed().into_iter().map(|i| crate::rel_path(&d.0, &s.files[i])).collect();
            v.sort();
            v
        };
        assert_eq!((functions(&s, "make_one"), functions(&s, "make_two"), functions(&s, "other")), (1, 1, 1));
        again(&mut s);
        // A body the expansions of a.c and c.c read changed: they are
        // expanded again, b.c is not.
        d.write("h1.h", &h1("helper ()", ""));
        s.update(&[d.0.join("h1.h")]);
        assert_eq!(again(&mut s), ["a.c", "c.c", "h1.h"]);
        same(&s);
        // A macro of the name c.c's expansion makes of pieces: c.c, not
        // b.c. (a.c may be: a file read again is expanded again.)
        let redone = |v: Vec<String>| v.contains(&"c.c".to_string()) && !v.contains(&"b.c".to_string());
        d.write("h1.h", &h1("helper ()", "#define make_two make_three\n"));
        s.update(&[d.0.join("h1.h")]);
        assert!(redone(again(&mut s)));
        same(&s);
        assert_eq!((functions(&s, "make_two"), functions(&s, "make_three")), (0, 1));
        // And gone again.
        d.write("h1.h", &h1("helper ()", ""));
        s.update(&[d.0.join("h1.h")]);
        assert!(redone(again(&mut s)));
        same(&s);
        assert_eq!(functions(&s, "make_two"), 1);
    }

    #[test]
    fn a_member_a_macro_calls_on_an_object_is_of_the_object_s_class() {
        let d = Dir::new("receivers");
        d.write("mock.h", "template <class M> class StrictMock : public M {};\n#define MOCK(n) void n (int); void gmock_##n (int a) { n (a); }\nnamespace app {\nstruct Mock { MOCK(X) };\nstruct Other { void gmock_X (int); };\n}\n");
        d.write("fixture.h", "#include \"mock.h\"\nnamespace app {\nclass Fixture { protected: StrictMock<Mock> handler; Mock plain; };\n}\n");
        d.write("t.cpp", "#include \"fixture.h\"\n#define TEST_F(F, N) class F##_##N##_Test : public F { void TestBody (); }; void F##_##N##_Test::TestBody ()\n#define CALL_IMPL(o, c) ((o).gmock_##c)\n#define EXPECT(o, c) CALL_IMPL (o, c)\n#define CHECK(x) do { app::Mock h; h.gmock_X (x); } while (0)\nnamespace app {\ntypedef Fixture Alias;\nTEST_F(Alias, A) { EXPECT (handler, X (1)); }\nTEST_F(Fixture, B) { EXPECT (plain, X (2)); }\nvoid check () { CHECK (3); }\n}\n");
        let s = Session::open(&d.0, Options::default());
        let g = &s.graph;
        // (caller, callee, certain) of every call of `gmock_X`.
        let q = crate::graph::Qualifier::new(g);
        let mut calls: Vec<(String, String, bool)> = (0..g.syms.len() as u32)
            .flat_map(|c| g.refs_from(c).iter().map(move |e| (c, *e)))
            .filter(|(_, e)| g.sym_name(e.other) == "gmock_X")
            .map(|(c, e)| (q.name(g, c).into_owned(), q.name(g, e.other).into_owned(), !e.ambiguous()))
            .collect();
        calls.sort();
        calls.dedup();
        // A fixture's member, through a typedef of it, of a class that
        // derives from its argument; a member; an object the macro declares
        // (a call its body writes, which is the macro's).
        let want = |c: &str| (c.to_string(), "Mock::gmock_X".to_string(), true);
        assert_eq!(calls, [want("Alias_A_Test::TestBody"), want("CHECK"), want("Fixture_B_Test::TestBody")]);
    }

    #[test]
    fn an_overload_declared_beside_inline_ones_is_the_definition_elsewhere() {
        let d = Dir::new("arity-elsewhere");
        d.write("cat.h", "#include <string>\nnamespace lib {\ninline std::string Cat () { return std::string (); }\ninline std::string Cat (int a) { return std::string (); }\nstd::string Cat (int a, int b);\n}\n");
        d.write("cat.cpp", "#include \"cat.h\"\nnamespace lib {\nstd::string Cat (int a, int b) { return Cat (a) + Cat (b); }\n}\n");
        d.write("use.cpp", "#include \"cat.h\"\nstd::string use () { return lib::Cat (1, 2) + lib::Cat (3); }\n");
        let s = Session::open(&d.0, Options::default());
        let g = &s.graph;
        let mut calls: Vec<(String, u32, bool)> = g
            .find("use")
            .iter()
            .flat_map(|&c| g.refs_from(c))
            .map(|e| (g.file_path(g.syms[e.other as usize].file).to_string(), g.syms[e.other as usize].line, !e.ambiguous()))
            .collect();
        calls.sort();
        calls.dedup();
        assert_eq!(calls, [("cat.cpp".to_string(), 3, true), ("cat.h".to_string(), 4, true)]);
    }

    #[test]
    fn an_alias_or_an_operator_out_of_sight_is_none() {
        let d = Dir::new("out-of-sight");
        d.write("set.h", "namespace lib {\ntemplate <class T> class btree_set {\n public:\n  btree_set () {}\n};\n}\n");
        d.write("matchers.h", "enum class Code { kOk, kBad };\ninline bool operator== (const Code& a, const Code& b) { return false; }\n");
        d.write("set_test.cpp", "#include \"set.h\"\n#include \"matchers.h\"\nvoid local () {\n  using set = lib::btree_set<int>;\n  set s;\n}\nbool same (Code a) { return a == Code::kOk; }\n");
        d.write("other.cpp", "#include <set>\nenum class Code { kOk, kBad };\nvoid made () { std::set<int> s; }\nbool also (Code a) { return a == Code::kOk; }\n");
        let s = Session::open(&d.0, Options::default());
        let g = &s.graph;
        let q = crate::graph::Qualifier::new(g);
        let callees = |caller: &str| -> Vec<String> {
            let mut v: Vec<String> = g.find(caller).iter().flat_map(|&c| g.refs_from(c)).filter(|e| e.kind() == crate::model::refkind::CALL).map(|e| q.name(g, e.other).into_owned()).collect();
            v.sort();
            v.dedup();
            v
        };
        // Where they are seen, they are meant.
        assert_eq!(callees("local"), ["btree_set::btree_set"]);
        assert_eq!(callees("same"), ["operator=="]);
        // Not elsewhere: `std::set`, and the built-in `==`.
        assert_eq!((callees("made"), callees("also")), (vec![], vec![]));
    }

    #[test]
    fn a_plain_call_in_a_method_is_of_its_class_or_its_bases() {
        let d = Dir::new("plain-in-method");
        d.write("a.h", "class Handler {\n protected:\n  int Parse () { return 0; }\n};\ntypedef Handler Gen;\nclass Sink {\n public:\n  void Send (int);\n};\nstruct Adjuster {\n  static int Adjust (int);\n};\nstruct B {\n  B& operator= (const B&);\n};\nstruct D : B {};\n");
        d.write("a.cpp", "#include \"a.h\"\nvoid Sink::Send (int) {}\nint Adjuster::Adjust (int a) { return a; }\nB& B::operator= (const B&) { return *this; }\n");
        d.write("t.cpp", "#include <gtest/gtest.h>\n#include \"a.h\"\nstruct Gen_A_Test : Gen { int ParseIt () { return Parse (); } };\nstruct Case : testing::Test {\n  void SendIt () {\n    Send (1);\n    Adjust (2);\n  }\n};\nvoid assign () { D a, b; a = b; }\n");
        let s = Session::open(&d.0, Options::default());
        let g = &s.graph;
        let q = crate::graph::Qualifier::new(g);
        let callees = |caller: &str| -> Vec<(String, bool)> {
            let mut v: Vec<(String, bool)> = g.find(caller).iter().flat_map(|&c| g.refs_from(c)).filter(|e| e.kind() == crate::model::refkind::CALL).map(|e| (q.name(g, e.other).into_owned(), !e.ambiguous())).collect();
            v.sort();
            v.dedup();
            v
        };
        // A base through a typedef of it.
        assert_eq!(callees("ParseIt"), [("Handler::Parse".to_string(), true)]);
        // Not a method of a class it is none of (the base's, the library's),
        // not even a `static` one, written so. (In what a macro writes there,
        // it may be: called by its class's name in a way not read.)
        assert_eq!(callees("SendIt"), []);
        // The class's own `operator=`, the compiler's, hides its base's.
        assert_eq!(callees("assign"), []);
    }

    #[test]
    fn a_method_of_a_class_another_source_file_keeps_is_out_of_sight() {
        let d = Dir::new("unseen-class");
        d.write("a.cpp", "class Fixture {\n public:\n  int GetParam () const { return 1; }\n  int Run () { return GetParam (); }\n};\n");
        d.write("b.cpp", "#include <gtest/gtest.h>\nstruct Case : testing::TestWithParam<int> { int Body () { return GetParam (); } };\n");
        let s = Session::open(&d.0, Options::default());
        let g = &s.graph;
        let q = crate::graph::Qualifier::new(g);
        let callees = |caller: &str| -> Vec<String> {
            let mut v: Vec<String> = g.find(caller).iter().flat_map(|&c| g.refs_from(c)).filter(|e| e.kind() == crate::model::refkind::CALL).map(|e| q.name(g, e.other).into_owned()).collect();
            v.sort();
            v.dedup();
            v
        };
        // Its own file's; not b.cpp's, which sees no `Fixture` (the library's).
        assert_eq!((callees("Run"), callees("Body")), (vec!["Fixture::GetParam".to_string()], vec![]));
    }

    #[test]
    fn a_method_of_a_class_that_is_an_alias_in_another_reading_is_one_reading() {
        let d = Dir::new("aliased-class");
        d.write("view.h", "#include <string_view>\nnamespace lib {\n#ifdef USE_STD_VIEW\nusing view = std::string_view;\n#else\nclass view {\n public:\n  view () {}\n  view (const char* p) : p_ (p) {}\n  int size () const { return 0; }\n private:\n  const char* p_;\n};\n#endif\nclass Kept {\n public:\n  int count () const { return 1; }\n};\n}\n");
        d.write("a.cpp", "#include \"view.h\"\nint use (const char* p) {\n  lib::view v (p);\n  lib::view w;\n  lib::Kept k;\n  return v.size () + w.size () + k.count ();\n}\n");
        let s = Session::open(&d.0, Options::default());
        let g = &s.graph;
        let q = crate::graph::Qualifier::new(g);
        let mut calls: Vec<(String, bool)> = g.find("use").iter().flat_map(|&c| g.refs_from(c)).filter(|e| e.kind() == crate::model::refkind::CALL).map(|e| (q.name(g, e.other).into_owned(), !e.ambiguous())).collect();
        calls.sort();
        calls.dedup();
        // `std::string_view`'s where the alias is compiled: not certainly
        // the class's. (A class beside it, not in the branch, is certain.)
        assert_eq!(calls, [("Kept::count".to_string(), true), ("view::size".to_string(), false), ("view::view".to_string(), false)]);
    }

    #[test]
    fn a_switch_in_a_configuration_header_decides_branches_everywhere() {
        let d = Dir::new("source-defines");
        d.write("config.h", "#ifndef CONFIG_H\n#define CONFIG_H\n#define USE_NET 1\n#define USE_USB 0\n#endif\n");
        d.write("a.c", "#if USE_NET\nint before (void) { return 1; }\n#endif\n#include \"config.h\"\n#if USE_NET\nint net_init (void) { return 1; }\n#else\nint net_stub (void) { return 0; }\n#endif\n#if USE_USB\nint usb_init (void) { return 1; }\n#endif\n");
        let cache = d.0.join("cache-outside-scan");
        let open = |d: &Dir| Session::open_cached(&d.0, Options::default(), cache.clone());
        let (mut s, _) = open(&d);
        assert_eq!((functions(&s, "net_init"), functions(&s, "net_stub"), functions(&s, "usb_init")), (1, 0, 0));
        // Tested above the include that brings the switch in: the header
        // defines it outright, so it was not defined before.
        assert_eq!(functions(&s, "before"), 0);
        // The switch is thrown in the header: the file that tests it is read again.
        d.write("config.h", "#ifndef CONFIG_H\n#define CONFIG_H\n#define USE_NET 0\n#define USE_USB 1\n#endif\n");
        let up = s.update(&[d.0.join("config.h")]);
        assert_eq!((up.extracted, functions(&s, "net_init"), functions(&s, "net_stub"), functions(&s, "usb_init")), (2, 0, 1, 1));
        drop(s);
        // From the save, the same.
        let (mut s, up) = open(&d);
        assert_eq!((up.loaded, up.extracted, functions(&s, "net_stub"), functions(&s, "usb_init")), (2, 0, 1, 1));
        // The settings overrule the sources, and can turn this off.
        let mut settings = Settings::default();
        settings.defines.insert("USE_NET".into(), "1".into());
        s.set_conditions(&settings).unwrap();
        assert_eq!((functions(&s, "net_init"), functions(&s, "net_stub")), (1, 0));
        s.set_conditions(&Settings { source_defines: Some(false), ..Settings::default() }).unwrap();
        assert_eq!((functions(&s, "net_init"), functions(&s, "net_stub"), functions(&s, "usb_init")), (1, 1, 1));
    }

    #[test]
    fn what_is_written_where_a_macro_does_not_use_it_is_not_called() {
        // nrfx's glue: an assertion compiled out; another kept where some
        // definition uses its argument.
        let d = Dir::new("discarded-arguments");
        d.write("glue.h", "#define NRFX_ASSERT(expression)\n#define IRQ_SET(irq, prio)\n#ifdef DEBUG\n#define CHECK(e) do { if (!(e)) halt(); } while (0)\n#else\n#define CHECK(e) ((void)0)\n#endif\n");
        d.write("a.c", "#include \"glue.h\"\nint valid (int a) { return a > 0; }\nint irq (void) { return 3; }\nvoid halt (void) {}\nvoid f (int a)\n{\n    NRFX_ASSERT(valid (a));\n    IRQ_SET(irq (), 1);\n    CHECK(valid (a));\n}\n");
        let (s, _) = Session::open_cached(&d.0, Options::default(), d.0.join("cache-outside-scan"));
        let g = &s.graph;
        let called = |name: &str| -> Vec<u32> {
            let f = g.find(name).iter().copied().find(|&x| g.syms[x as usize].kind == kind::FUNCTION).unwrap();
            let mut lines: Vec<u32> = crate::callers_through_macros(g, f).iter().filter(|c| g.sym_name(c.caller) == "f").map(|c| c.line).collect();
            lines.sort();
            lines
        };
        assert_eq!((called("valid"), called("irq")), (vec![9], vec![]));
    }

    #[test]
    fn a_header_only_a_branch_switched_off_includes_is_read_by_no_compilation() {
        let d = Dir::new("unread-headers");
        d.write("chip.h", "#if SOC == 1\n#include \"a1.h\"\n#elif SOC == 2\n#include \"a2.h\"\n#endif\n");
        d.write("a1.h", "int f1 (void);\n");
        d.write("a2.h", "int f2 (void);\n#include \"a2_more.h\"\n");
        d.write("a2_more.h", "int f2_more (void);\n");
        // Nothing includes it: somebody's, out of sight; read.
        d.write("lone.h", "int lone (void);\n");
        d.write("a.c", "#define SOC 1\n#include \"chip.h\"\n");
        let (s, _) = Session::open_cached(&d.0, Options::default(), d.0.join("cache-outside-scan"));
        let mut unread = crate::readings_of(&s.conditions).unread.clone();
        unread.sort();
        assert_eq!(unread, ["a2.h", "a2_more.h"]);
    }

    #[test]
    fn a_header_of_one_branch_does_not_see_the_macros_of_another_s() {
        // CMSIS: one header per compiler, chosen by an `#if` not known;
        // IAR's `#define __QSUB8 __iar_builtin_QSUB8` is not GCC's.
        let d = Dir::new("rival-headers");
        d.write("compiler.h", "#ifndef COMPILER_H\n#define COMPILER_H\n#if defined(__CC_ARM)\n#include \"armcc.h\"\n#elif defined(__GNUC__)\n#include \"gcc.h\"\n#elif defined(__ICCARM__)\n#include \"iccarm.h\"\n#endif\n#endif\n");
        d.write("armcc.h", "#define __QSUB8 __qsub8\n#define __INLINE __inline\n");
        d.write("iccarm.h", "#define __QSUB8 __iar_builtin_QSUB8\n#define __INLINE inline\n");
        d.write("gcc.h", "static inline unsigned __QSUB8(unsigned a, unsigned b) { return a - b; }\n");
        for c in ["a.c", "b.c", "c.c", "d.c", "e.c", "f.c", "g.c", "h.c", "i.c", "j.c", "k.c", "l.c", "m.c", "n.c", "o.c", "p.c", "q.c", "r.c", "s.c", "t.c"] {
            d.write(c, "#include \"compiler.h\"\nunsigned use (void) { return __QSUB8 (2, 1); }\n");
        }
        let (s, _) = Session::open_cached(&d.0, Options::default(), d.0.join("cache-outside-scan"));
        assert_eq!((functions(&s, "__QSUB8"), functions(&s, "__iar_builtin_QSUB8"), functions(&s, "__qsub8")), (1, 0, 0));
    }

    #[test]
    fn of_one_chip_s_definitions_the_one_read_with_the_file_is_the_value() {
        let d = Dir::new("chip-values");
        d.write("plat.h", "#if FOO\nint p1;\n#else\nint p2;\n#endif\n");
        d.write("reg_5037.h", "#define NOBLK_SQ (2)\n");
        d.write("reg_2321.h", "#define NOBLK_SQ (4)\n");
        d.write("api.h", "#include \"reg_5037.h\"\n#define Q3 (3 * NOBLK_SQ)\n");
        d.write("a.c", "#define FOO 1\n#include \"plat.h\"\n#include \"api.h\"\n");
        d.write("lpm.c", "#include \"plat.h\"\n#include \"reg_2321.h\"\n");
        let (s, _) = Session::open_cached(&d.0, Options::default(), d.0.join("cache-outside-scan"));
        let g = &s.graph;
        let root = d.0.clone();
        let mut read = |p: &str| std::fs::read(root.join(p)).ok().map(std::sync::Arc::new);
        let readings = crate::readings_of(&s.conditions);
        let q3 = g.find("Q3")[0];
        let mut values = crate::value::Values::new(g, &s.conditions, &mut read).asked_at("api.h", 2).read_with(&readings, "api.h");
        assert_eq!(values.of_macro(q3).map(|v| v.number), Some(6));
    }

    #[test]
    fn a_macro_s_value_is_worked_out_as_an_enumerator_s_is() {
        let d = Dir::new("macro-values");
        d.write("reg.h", "typedef unsigned int U32;\n#define BUF_X_BASE (((0x00400000)) + ((32) << (0x05)) + ((32) << (0x05)))\n#define BUF_X_MASK ((4) - 1)\n#define BUF_X_DATA_SIZE_LOG ((0x04))\n#define M_BUF_PTR(BUFID, OFFSET) (void *)((BUFID ## _BASE) + ((U32)(OFFSET & (BUFID ## _MASK)) << (BUFID ## _DATA_SIZE_LOG)))\n#define BUF_BASE (0x1000u)\n#define BUF_STRIDE ((U32)4)\n#define BUF_Q(n) (BUF_BASE + (n) * BUF_STRIDE)\n#define BUF_Q3 BUF_Q(3)\nenum q { Q_A, Q_B = 5, Q_C,\n  Q_D = Q_C * 2 };\n#define WITH_ENUM (Q_D + 1)\n#ifdef BIG\n#define WIDTH 64\n#else\n#define WIDTH 32\n#endif\n#define NAMED_ELSEWHERE (UNKNOWN_THING + 1)\n#define TWICE_W (WIDTH * 2)\n");
        d.write("a.c", "#include \"reg.h\"\n");
        // One per chip, each header its own: the one beside what names it.
        d.write("chip_a/regs.h", "#define REG_BASE 0x100\n#define REG_X (REG_BASE + 4)\n");
        d.write("chip_b/regs.h", "#define REG_BASE 0x200\n");
        // A type that is a macro, cast to.
        d.write("types.h", "#define U32 unsigned long\n#define u32 U32\n#define Q_SIZE ((u32)0x10 << 2)\n#define Q_END ((U32)Q_SIZE + (U32)(REG_SIZE * 2))\n#define REG_SIZE (8)\n");
        let (s, _) = Session::open_cached(&d.0, Options::default(), d.0.join("cache-outside-scan"));
        let g = &s.graph;
        let root = d.0.clone();
        let mut read = |p: &str| std::fs::read(root.join(p)).ok().map(std::sync::Arc::new);
        let conditions = Conditions::default();
        let mut values = crate::value::Values::new(g, &conditions, &mut read);
        let mut of = |name: &str| {
            let sym = g.find(name).iter().copied().find(|&x| matches!(g.syms[x as usize].kind, kind::MACRO | kind::ENUM_CONST))?;
            if g.syms[sym as usize].kind == kind::ENUM_CONST { values.enumerator(sym) } else { values.of_macro(sym).map(|v| v.number) }
        };
        assert_eq!(of("BUF_BASE"), Some(0x1000));
        assert_eq!(of("BUF_Q3"), Some(0x1000 + 12));
        assert_eq!((of("Q_A"), of("Q_C"), of("Q_D")), (Some(0), Some(6), Some(12)));
        assert_eq!(of("WITH_ENUM"), Some(13));
        assert_eq!(of("NAMED_ELSEWHERE"), None);
        // Naming a macro defined two ways: no one value.
        assert_eq!(of("TWICE_W"), None);
        assert_eq!(of("REG_X"), Some(0x104));
        assert_eq!((of("Q_SIZE"), of("Q_END")), (Some(64), Some(80)));
        // What of it is numbers, worked out; the rest as written.
        let at = g.syms[g.find("BUF_Q")[0] as usize].file;
        assert_eq!(values.folded("M_BUF_PTR(BUF_X, gRing.Used[(2)])", at).as_deref(), Some("(void *)(0x400800 + ((U32)(gRing.Used[2] & 3) << 4))"));
        assert_eq!(values.folded("BUF_X_BASE", at).as_deref(), Some("0x400800"));
        // Defined two ways, the build deciding: each its own.
        let mut widths: Vec<Option<i64>> = g.find("WIDTH").iter().map(|&w| values.of_macro(w).map(|v| v.number)).collect();
        widths.sort();
        assert_eq!(widths, [Some(32), Some(64)]);
    }

    #[test]
    fn a_call_under_the_if_a_header_is_included_under_reaches_it_for_sure() {
        // A whole file inside `#if FEATURE_EN`, its includes too: where the
        // call is compiled, the macro's header was read.
        let d = Dir::new("include-under-if");
        d.write("plat.h", "#if FOO\nint p1;\n#else\nint p2;\n#endif\n");
        d.write("ring.h", "#define M_GET(x) ((x) + 2)\n");
        // (Read first under one more `#if`, through another header; then,
        // already read, through one under `FEATURE_EN` alone.)
        d.write("ext.h", "#include \"ring.h\"\n");
        d.write("mod.h", "#include \"ring.h\"\n");
        d.write("c2.c", "#ifdef R\n#define OPT_X 1\n#endif\n");
        // (And before all that, through a header's own `#if` not known.)
        d.write("pre.h", "#if OPT_X\n#include \"ring.h\"\n#endif\n");
        d.write("a.c", "#define FOO 1\n#include \"plat.h\"\n#include \"pre.h\"\n#if FEATURE_EN\n#if OPT_X\n#include \"ext.h\"\n#endif\n#include \"mod.h\"\nint f (void) { return M_GET (1); }\n#endif\nint g (void) { return M_GET (2); }\n");
        d.write("b.c", "#include \"plat.h\"\n");
        d.write("c.c", "#ifdef R\n#define FEATURE_EN 1\n#endif\n");
        let (s, _) = Session::open_cached(&d.0, Options::default(), d.0.join("cache-outside-scan"));
        let g = &s.graph;
        let m = g.find("M_GET")[0];
        let mut callers: Vec<(&str, bool)> = crate::callers_through_macros(g, m).iter().map(|c| (g.sym_name(c.caller), !c.ambiguous)).collect();
        callers.sort();
        assert_eq!(callers, [("f", true), ("g", false)]);
    }

    #[test]
    fn parameters_and_local_variables_are_kept_with_their_uses() {
        let d = Dir::new("locals");
        d.write("a.c", "int total;\nint sum (int *values, int count)\n{\n  int i, acc = 0;\n  for (i = 0; i < count; i++)\n    acc += values[i];\n  total = acc;\n  return acc;\n}\nint other (int count) { return count; }\n");
        let s = Session::open(&d.0, Options::default());
        let f = s.facts_of("a.c").unwrap();
        let of = |name: &str| -> Vec<(u32, bool, Vec<u32>)> {
            f.locals
                .iter()
                .enumerate()
                .filter(|(_, l)| f.name(l.name as usize) == name)
                .map(|(i, l)| (l.line, l.param, f.local_uses.iter().filter(|u| u.0 == i as u32).map(|u| u.1).collect()))
                .collect()
        };
        assert_eq!(of("values"), [(2, true, vec![6])]);
        // The same name in two functions is two locals.
        assert_eq!(of("count"), [(2, true, vec![5]), (10, true, vec![10])]);
        assert_eq!(of("i"), [(4, false, vec![5, 5, 5, 6])]);
        assert_eq!(of("acc"), [(4, false, vec![6, 7, 8])]);
        // A global used in the function is the graph's, not a local.
        assert!(of("total").is_empty());
        assert_eq!(f.name(f.defs[f.locals[0].scope as usize].name as usize), "sum");
    }

    #[test]
    fn files_come_and_go() {
        let d = Dir::new("files");
        d.write("a.c", "int a (void) { return b (); }\n");
        let mut s = Session::open(&d.0, Options::default());
        assert_eq!((s.files(), functions(&s, "b")), (1, 0));
        let b = d.write("b.c", "int b (void) { return 0; }\n");
        assert_eq!(s.update(std::slice::from_ref(&b)).added, 1);
        assert_eq!((s.files(), functions(&s, "b")), (2, 1));
        let calls: Vec<&str> = s.graph.find("a").iter().flat_map(|&x| s.graph.refs_from(x)).map(|e| s.graph.sym_name(e.other)).collect();
        assert_eq!(calls, ["b"]);
        std::fs::remove_file(d.0.join("b.c")).unwrap();
        assert_eq!(s.update(&[b]).removed, 1);
        assert_eq!((s.files(), functions(&s, "b")), (1, 0));
    }
}
