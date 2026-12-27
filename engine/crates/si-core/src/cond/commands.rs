//! Build inputs that vary between translation units. A compilation database
//! describes a command line; nothing here invokes the compiler or shell.
use super::{words, Conditions, Local};
use std::borrow::Cow;
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Commands {
    rows: BTreeMap<String, Command>,
    // Candidate path (lookup spelling) -> (as written, existed at load).
    // Include missing candidates before the winner for generated headers.
    forced_inputs: BTreeMap<String, (String, bool)>,
    pub(crate) fingerprint: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Command {
    values: Local,
    quote: Vec<String>,
    dirs: Vec<String>,
    forced: Vec<String>,
    assembler: bool,
}

fn clean(p: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in p.components() {
        match component {
            Component::CurDir => (),
            Component::ParentDir if result.file_name().is_some() => { result.pop(); }
            Component::ParentDir if result.has_root() => (),
            _ => result.push(component),
        }
    }
    result
}

fn key(name: &str) -> String {
    path_key(name).into_owned()
}

pub(crate) fn path_key(name: &str) -> Cow<'_, str> {
    if cfg!(windows) && name.bytes().any(|b| b.is_ascii_uppercase()) {
        Cow::Owned(name.to_ascii_lowercase())
    } else {
        Cow::Borrowed(name)
    }
}

/// Keep indexed spelling for display. A Windows compilation database may
/// spell an include directory or header with different ASCII case.
pub(crate) struct IncludePaths<'a>(rustc_hash::FxHashMap<Cow<'a, str>, u32>);

impl<'a> IncludePaths<'a> {
    pub(crate) fn new(paths: impl Iterator<Item = &'a str>) -> Self {
        Self(paths.enumerate().map(|(i, p)| (path_key(p), i as u32)).collect())
    }

    pub(crate) fn get(&self, path: &str) -> Option<&u32> {
        self.0.get(path_key(path).as_ref())
    }
}

pub(super) fn argv(row: &serde_json::Value) -> Vec<String> {
    if let Some(args) = row["arguments"].as_array() {
        args.iter().filter_map(|s| s.as_str().map(String::from)).collect()
    } else {
        words(row["command"].as_str().unwrap_or(""))
    }
}

impl Commands {
    /// An out-of-tree database may guide navigation without changing the
    /// project's preprocessor settings or dropping unlisted source files.
    pub fn for_navigation(root: &Path, text: &str) -> Self {
        let mut commands = Self::default();
        commands.read(root, text.trim_start_matches('\u{feff}'));
        commands
    }

    /// None when unlisted, false for an explicit assembly-language input.
    pub fn source_unit(&self, unit: &str) -> Option<bool> {
        self.get(unit).map(|cmd| !cmd.assembler)
    }

    pub fn directly_includes(&self, unit: &str, facts: &crate::model::FileFacts, header: &str,
                             lookup: impl Fn(&str) -> Option<u32>, target: u32) -> bool {
        let Some(command) = self.get(unit) else { return false };
        command.forced.iter().any(|p| path_key(p) == path_key(header)) ||
            facts.include_operands().enumerate().any(|(i, (op, quoted))| {
                !facts.include_conditional.get(i).copied().unwrap_or(false) &&
                    header.rsplit('/').next() == op.rsplit('/').next() &&
                    command.find(unit, op, quoted, &lookup) == Some(target)
            })
    }

    pub(super) fn read(&mut self, root: &Path, text: &str) {
        let Ok(serde_json::Value::Array(entries)) = serde_json::from_str(text) else { return };
        let root = clean(&std::path::absolute(root).unwrap_or_else(|_| root.to_owned()));
        let project = root.to_string_lossy().replace('\\', "/");
        let relative = |path: PathBuf| -> Option<String> {
            let path = clean(&path).to_string_lossy().replace('\\', "/");
            let base = project.trim_end_matches('/');
            if key(&path) == key(base) { return Some(String::new()); }
            if key(&path).strip_prefix(&key(base))?.starts_with('/') {
                return Some(path[base.len()+1..].to_owned());
            }
            None
        };
        for row in entries {
            let Some(file) = row["file"].as_str() else { continue };
            let dir = root.join(row["directory"].as_str().unwrap_or("."));
            let Some(path) = relative(dir.join(file)) else { continue };
            let args = argv(&row);
            if args.is_empty() { continue; }
            let mut command = Command::default();
            let mut flags = Conditions::default();
            let mut system = Vec::new();
            let mut after = Vec::new();
            let mut includes = Vec::new();
            let mut args = args.iter().skip(1);
            while let Some(arg) = args.next() {
                if let Some(language) = arg.strip_prefix("-x") {
                    let language = if language.is_empty() { args.next().map_or("", String::as_str) } else { language };
                    command.assembler = matches!(language, "assembler" | "assembler-with-cpp");
                    continue;
                }
                if arg.starts_with("-include-") { continue; }
                let Some((flag, rest)) = ["-iquote", "-isystem", "-idirafter", "-include", "/FI", "-I", "/I", "-D", "/D", "-U", "/U"]
                    .iter().find_map(|&f| arg.strip_prefix(f).map(|s| (f,s))) else { continue };
                let value = if rest.is_empty() { args.next().map_or("", String::as_str) } else { rest };
                if value.is_empty() { continue; }
                match flag {
                    "-D" | "/D" => {
                        let (name, body) = value.split_once('=').unwrap_or((value, "1"));
                        flags.define(name, body);
                    }
                    "-U" | "/U" => flags.undefine(value),
                    "-include" | "/FI" => includes.push(value),
                    "-iquote" => command.quote.extend(relative(dir.join(value))),
                    "-isystem" => system.extend(relative(dir.join(value))),
                    "-idirafter" => after.extend(relative(dir.join(value))),
                    _ => command.dirs.extend(relative(dir.join(value))),
                }
            }
            command.dirs.extend(system);
            command.dirs.extend(after);
            for include in includes {
                let direct = relative(dir.join(include)).into_iter();
                let search = command.quote.iter().chain(&command.dirs)
                    .filter_map(|p| relative(root.join(p).join(include)));
                for path in direct.chain(search) {
                    let (file, exists) = self.forced_inputs.entry(key(&path))
                        .or_insert_with(|| (path.clone(), root.join(&path).is_file()));
                    if *exists {
                        command.forced.push(file.clone());
                        break;
                    }
                }
            }
            for (name, value) in flags.defined {
                command.values.insert(name, Some(Some(value)));
            }
            for name in flags.undefined {
                command.values.insert(name, Some(None));
            }
            // An unselected build target is not a reason to choose an arbitrary
            // configuration. Keep only agreements and leave conflicting values open.
            self.rows.entry(key(&path)).and_modify(|old| {
                for (n, v) in &mut old.values {
                    if command.values.get(n) != Some(v) { *v = None; }
                }
                for n in command.values.keys() {
                    old.values.entry(n.clone()).or_insert(None);
                }
                if old.quote != command.quote { old.quote.clear(); }
                if old.dirs != command.dirs { old.dirs.clear(); }
                if old.forced != command.forced { old.forced.clear(); }
                old.assembler |= command.assembler;
            }).or_insert(command);
        }
        self.fingerprint = xxhash_rust::xxh3::xxh3_64_with_seed(text.as_bytes(), self.fingerprint);
        // Whether a forced header exists (and which directory wins) can change
        // while compile_commands.json and all previously indexed files stay put.
        for (file, cmd) in self.rows.iter().filter(|(_, c)| !c.forced.is_empty()) {
            for path in std::iter::once(file).chain(&cmd.forced) {
                self.fingerprint = xxhash_rust::xxh3::xxh3_64_with_seed(path.as_bytes(), self.fingerprint);
            }
        }
    }

    pub(crate) fn is_empty(&self) -> bool { self.rows.is_empty() }

    pub(crate) fn forced_inputs(&self) -> impl Iterator<Item = &str> {
        self.forced_inputs.values().map(|(path, _)| path.as_str())
    }

    pub(crate) fn forced_changed(&self, rel: &str, path: &Path) -> bool {
        self.forced_inputs.get(path_key(rel).as_ref()).is_some_and(|(_, existed)| *existed != path.is_file())
    }

    pub(crate) fn get(&self, path: &str) -> Option<&Command> {
        if self.rows.is_empty() { return None; }
        self.rows.get(path_key(path).as_ref())
    }

    /// Distinct search orders, even when many translation units share flags.
    pub(crate) fn searches(&self) -> Vec<&Command> {
        let mut seen = rustc_hash::FxHashSet::default();
        self.rows.values().filter(|c| (!c.dirs.is_empty() || !c.quote.is_empty()) && seen.insert((&c.quote, &c.dirs))).collect()
    }

    /// Group readers by include search order. The bitsets use Readings.paths
    /// indices so all headers can be resolved without a header × unit scan.
    pub(crate) fn readers(&self, readings: &crate::units::Readings) -> Vec<(&Command, Vec<u64>)> {
        let mut groups = rustc_hash::FxHashMap::default();
        if self.is_empty() { return Vec::new(); }
        for ((unit, _), bits) in readings.units.iter().zip(&readings.reads) {
            let Some(cmd) = self.get(unit) else { continue };
            let (_, union) = groups.entry((&cmd.quote, &cmd.dirs)).or_insert_with(|| (cmd, vec![0u64; bits.len()]));
            for (a, b) in union.iter_mut().zip(bits.iter()) { *a |= b; }
        }
        groups.into_values().collect()
    }

    pub(crate) fn for_path<'a>(&'a self, path: &str, readings: &crate::units::Readings) -> Vec<&'a Command> {
        if let Some(cmd) = self.get(path) { return vec![cmd]; }
        if self.is_empty() { return Vec::new(); }
        let key = path_key(path);
        let Some(i) = readings.paths.iter().position(|p| path_key(p) == key) else { return Vec::new() };
        let mut seen = rustc_hash::FxHashSet::default();
        readings.units.iter().enumerate()
            .filter(|(u, _)| readings.reads(*u as u32, i as u32))
            .filter_map(|(_, (p, _))| self.get(p))
            .filter(|c| seen.insert((&c.quote, &c.dirs))).collect()
    }
}

impl Command {
    pub(crate) fn seed(&self, c: &Conditions, local: &mut Local) {
        for (name, value) in &self.values {
            if !c.forced(name) { local.insert(name.clone(), value.clone()); }
        }
    }

    pub(crate) fn forced(&self) -> &[String] { &self.forced }

    pub(crate) fn find(&self, from: &str, name: &str, quoted: bool, lookup: impl Fn(&str) -> Option<u32>) -> Option<u32> {
        let candidate = |dir: &str| {
            let p = clean(&Path::new(dir).join(name));
            lookup(&p.to_string_lossy().replace('\\', "/"))
        };
        if quoted {
            let dir = from.rsplit_once('/').map_or("", |p| p.0);
            if let Some(id) = candidate(dir) { return Some(id); }
            if let Some(id) = self.quote.iter().find_map(|dir| candidate(dir)) { return Some(id); }
        }
        self.dirs.iter().find_map(|dir| candidate(dir))
    }
}
