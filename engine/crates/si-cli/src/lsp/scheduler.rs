//! While a worker owns the single writable Session, readers keep one frozen
//! generation. Global queries and reads depending on edited files wait for
//! publication. Version numbers always describe bytes actually in the graph.
use super::*;
use std::sync::mpsc::Sender;

pub(super) struct Schedule {
    pub(super) progress: progress::Reporter,
    writer: Sender<(Session, Vec<PathBuf>)>,
    generation: u64,
    pub(super) docs: HashMap<PathBuf, i64>,
    pub(super) dirty: std::collections::HashSet<PathBuf>,
    pub(super) pending: std::collections::HashSet<PathBuf>,
    pub(super) indexed: HashMap<PathBuf, i64>,
    pub(super) paths: Option<Vec<PathBuf>>,
    extra: Vec<String>,
    include_names: Vec<String>,
}

impl Schedule {
    pub(super) fn new(events: Sender<Event>) -> Self {
        let (writer, work) = std::sync::mpsc::channel::<(Session, Vec<PathBuf>)>();
        // Reuse one writer thread; keep exactly one update in flight. Propagate
        // a panic to the event loop instead of leaving every waiter stranded.
        std::thread::spawn(move || {
            let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                for (mut session, paths) in work {
                    let up = session.update(&paths);
                    if events.send(Event::Updated(Box::new((session, up)))).is_err() { break; }
                }
            }));
            if let Err(panic) = run { let _ = events.send(Event::WriterFailed(panic)); }
        });
        Self { writer, progress: progress::Reporter::new(), generation: 0, docs: HashMap::new(), dirty: Default::default(),
            pending: Default::default(), indexed: HashMap::new(), paths: None, extra: Vec::new(), include_names: Vec::new() }
    }

    pub(super) fn record(&mut self, path: &Path) {
        if let Some(&v) = self.docs.get(path) {
            self.indexed.insert(path.to_owned(), v);
        }
    }

    pub(super) fn busy(&self) -> bool { self.paths.is_some() }
}

impl Server {
    pub(super) fn tag(&self, mut result: Value, inputs: bool) -> Value {
        result["generation"] = json!(self.schedule.generation);
        result["versions"] = json!(self.schedule.indexed.iter()
            .map(|(path, v)| (path_to_uri(path), v)).collect::<HashMap<_, _>>());
        if inputs {
            result["extraInputs"] = json!(self.schedule.extra);
            result["includeNames"] = json!(self.schedule.include_names);
        }
        result
    }

    pub(super) fn publish(&mut self, result: Value, inputs: bool) -> Value {
        self.contexts.invalidate();
        if inputs {
            let g = self.g();
            let extra = (0..g.files.len() as u32).map(|f| g.file_path(f))
                .filter(|name| !si_core::is_source(name)).map(|name| self.root.join(name));
            let settings = self.session.condition_settings();
            let configs = settings.condition_files.iter().chain(&settings.include_first)
                .map(|s| self.root.join(s.split('#').next().unwrap_or(s)));
            // Watch a missing generated header too: it can later become the
            // first match ahead of the currently selected forced include.
            let forced = self.session.forced_inputs().map(|s| self.root.join(s));
            self.schedule.extra = extra.chain(configs).chain(forced).map(|p| path_to_uri(&p)).collect();
            self.schedule.extra.sort_unstable();
            self.schedule.extra.dedup();
            self.schedule.include_names = self.session.generated_names().into_iter().map(str::to_owned).collect();
        }
        for (path, doc) in &self.open {
            if self.relative(path).and_then(|rel| self.session.facts_of(&rel))
                .is_some_and(|f| doc.matches(f)) {
                self.schedule.record(path);
            } else {
                self.schedule.indexed.remove(path);
            }
        }
        self.schedule.generation += 1;
        self.tag(result, inputs)
    }

    pub(super) fn begin_update(&mut self, paths: Vec<PathBuf>) {
        debug_assert!(!self.loading && !self.schedule.busy());
        self.schedule.progress.update(Some(paths.len()));
        let snapshot = self.session.snapshot();
        let writer = std::mem::replace(&mut self.session, snapshot);
        self.schedule.paths = Some(paths.clone());
        self.schedule.writer.send((writer, paths)).expect("index writer stopped");
    }

    pub(super) fn flush_pending(&mut self) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        for path in std::mem::take(&mut self.schedule.pending) {
            let Some(rel) = self.relative(&path) else { continue };
            if !self.session.scope().contains(&rel) || self.session.facts_of(&rel).is_none() { continue; }
            if let Some(doc) = self.open.get(&path) {
                if !self.session.facts_of(&rel).is_some_and(|f| doc.matches(f)) {
                    // didOpen may already carry edits restored by the editor.
                    // A forced rebuild must restore those overlays, too.
                    self.schedule.dirty.insert(path.clone());
                    self.session.buffer(path.clone(), Some(doc.text.clone()));
                    paths.push(path);
                } else {
                    self.schedule.record(&path);
                }
            }
        }
        paths
    }

    pub(super) fn config_changed(&mut self) {
        self.lines.clear();
        self.listing = [None,None];
        self.hidden = None;
        let result = self.publish(json!({"files":self.session.files(), "symbols":self.g().syms.len(),
            "limited":self.session.stats.limited_expansions,"skipped":si_core::skipped_files()}), true);
        write_message(&mut std::io::stdout(), &json!({"jsonrpc":"2.0","method":"source-onsight/changed","params":result}));
    }

    // Local reads can use the previous snapshot only if neither the document
    // nor a possible definition in that snapshot is being replaced. For a
    // changed header, an external edit or a new spelling, take the barrier.
    fn independent(&mut self, method: &str, params: &Value) -> bool {
        if !matches!(method, "textDocument/definition" | "source-onsight/resolve" | "si/context"
            | "textDocument/documentSymbol" | "si/locals" | "source-onsight/fileSymbols") {
            return false;
        }
        let Some(uri) = params["textDocument"]["uri"].as_str() else { return false };
        let Some(doc) = self.relative(&uri_to_path(uri)).map(|p| self.root.join(p)) else { return false };
        if !self.schedule.pending.is_empty() || self.schedule.docs.get(&doc) != self.schedule.indexed.get(&doc) {
            return false;
        }
        let name = self.at(params).map(|(_, _, name)| name);
        let Some(paths) = &self.schedule.paths else { return false };
        // A second burst of typing in the same files must not form a global
        // barrier. Do not bypass saves, configuration changes or other writes.
        let same = |uri: &Value| uri.as_str().and_then(|u| self.relative(&uri_to_path(u)))
            .is_some_and(|p| paths.contains(&self.root.join(p)));
        for msg in &self.waiting {
            if msg.get("id").is_some() {
                let queued = msg["method"].as_str().unwrap_or_default();
                if changes(queued) || matches!(queued, "source-onsight/rebuild" | "si/mcp" | "shutdown") { return false; }
                continue;
            }
            let p = &msg["params"];
            match msg["method"].as_str() {
                Some("textDocument/didChange") if same(&p["textDocument"]["uri"])
                    && p["contentChanges"].as_array().and_then(|c| c.last()).and_then(|c| c["text"].as_str())
                        .is_some_and(|t| !t.contains('#') && !name.as_ref().is_some_and(|n| t.contains(n)))
                    && paths.iter().all(|path| self.open.get(path).is_some_and(|s| !s.text.contains('#'))) => (),
                Some("source-onsight/buffers") if p["changes"].as_array().is_some_and(|items|
                    items.iter().all(|i| same(&i["uri"]) && i["dirty"] == true)) => (),
                _ => return false,
            }
        }
        for path in paths {
            let Some(rel) = self.relative(path) else { return false };
            if !si_core::is_unit(&rel) || path == &doc { return false; }
            // Translation units can determine the active branches of other
            // files. A changed #define/#include is a cross-file dependency
            // even when the token being queried never occurs in this source.
            if !self.schedule.dirty.contains(path) { return false; }
            let Some(edited) = self.open.get(path) else { return false };
            let Some(facts) = self.session.facts_of(&rel) else { return false };
            if edited.directive_shape() != facts.skeleton.shape || !facts.same_defined_names(edited.text.as_bytes()) {
                return false;
            }
            if let Some(name) = name.as_deref() {
                let g = self.g();
                if edited.text.contains(name) || g.find(name).iter().any(|&s| g.file_path(g.syms[s as usize].file) == rel) {
                    return false;
                }
            }
        }
        true
    }

    pub(super) fn defer(&mut self, method: &str, params: &Value) -> bool {
        if self.schedule.busy() {
            return !self.independent(method, params);
        }
        if self.schedule.pending.is_empty() { return false; }
        // Every document reader, including decoration providers, must see
        // coordinates for the same bytes. Rename checks disk independently.
        let document_read = method.starts_with("textDocument/") && !method.starts_with("textDocument/did")
            && !matches!(method, "textDocument/rename" | "textDocument/prepareRename");
        let barrier = document_read || matches!(method, "source-onsight/resolve" | "source-onsight/fileSymbols"
            | "source-onsight/related" | "source-onsight/relatedBatch" | "source-onsight/relationBatch" | "source-onsight/contextSites"
            | "source-onsight/localUses" | "source-onsight/referenceRoles" | "callHierarchy/incomingCalls" | "callHierarchy/outgoingCalls"
            | "si/locals" | "si/context" | "si/relation" | "si/references" | "si/assignments"
            | "si/search" | "si/symbols" | "si/place" | "si/inactive" | "si/counterpart" | "workspace/symbol");
        if !barrier { return false; }
        if self.loading {
            // A preview may answer for bytes actually present in it. A dirty
            // document has to wait for the rebuild to restore its overlay.
            return self.schedule.pending.iter().any(|path| {
                self.schedule.dirty.contains(path) || self.open.get(path).is_some_and(|doc|
                    self.relative(path).and_then(|p| self.session.facts_of(&p)).is_none_or(|f| !doc.matches(f)))
            }) || (!self.session.is_early() && !self.waiting.is_empty());
        }
        let paths = self.flush_pending();
        if paths.is_empty() { return false; }
        self.update(paths);
        self.schedule.busy() && !self.independent(method, params)
    }

    pub(super) fn enqueue(&mut self, msg: Value) {
        // Only coalesce adjacent full-text notifications. Never move a change
        // across a save, close, or an explicit request for the earlier text.
        if let Some(prev) = self.waiting.last_mut().filter(|m| m["method"] == msg["method"]) {
            if msg["method"] == "textDocument/didChange"
                && msg["params"]["textDocument"]["uri"] == prev["params"]["textDocument"]["uri"] {
                if msg["params"]["textDocument"]["version"].as_i64() >= prev["params"]["textDocument"]["version"].as_i64() {
                    *prev = msg;
                }
                return;
            }
            if msg["method"] == "source-onsight/buffers" {
                if let (Some(old), Some(new)) = (prev["params"]["changes"].as_array_mut(), msg["params"]["changes"].as_array()) {
                    for change in new {
                        if let Some(item) = old.iter_mut().find(|i| i["uri"] == change["uri"]) {
                            if change["version"].as_i64() >= item["version"].as_i64() { *item = change.clone(); }
                        } else { old.push(change.clone()); }
                    }
                    return;
                }
            }
        }
        self.waiting.push(msg);
    }
}
