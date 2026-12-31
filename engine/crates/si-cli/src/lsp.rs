// Modified for Source Onsight. See NOTICE for upstream attribution and changes.
//! `si lsp`: the index as a Language Server, over stdin/stdout.
//!
//! Go to definition, find references, document and workspace symbols, and
//! call hierarchy (through macros and function pointers), kept up to date as
//! files are saved. An editor extension is then only what starts this.
//!
//! The index keeps source byte positions. Convert them to UTF-16 at the LSP
//! boundary; only inferred edges need a fallback when no token was written.

use serde_json::{json, Value};
use si_core::graph::Graph;
use si_core::model::{flag, kind, refkind};
use si_core::session::Session;

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

mod more;
mod scheduler;
mod compilation;
mod progress;

/// Results sent for one request at most.
const LIMIT: usize = 2000;

/// With `NORN_TRACE` set to a file, what the server was asked and when
/// (milliseconds since it started), and what each change of the index
/// cost: to see what an editor does with it at start.
fn trace(line: impl FnOnce() -> String) {
    use std::sync::{Mutex, OnceLock};
    static FILE: OnceLock<Option<(std::time::Instant, Mutex<std::fs::File>)>> = OnceLock::new();
    let file = FILE.get_or_init(|| {
        let path = std::env::var_os("NORN_TRACE")?;
        let file = std::fs::OpenOptions::new().create(true).append(true).open(path).ok()?;
        Some((std::time::Instant::now(), Mutex::new(file)))
    });
    if let Some((start, file)) = file {
        let _ = writeln!(file.lock().unwrap(), "{:>8.0} {}", start.elapsed().as_secs_f64() * 1000.0, line());
    }
}

fn read_message(input: &mut impl BufRead) -> Option<Value> {
    let mut length = 0usize;
    loop {
        let mut line = String::new();
        if input.read_line(&mut line).ok()? == 0 {
            return None;
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            length = v.trim().parse().ok()?;
        }
    }
    let mut body = vec![0u8; length];
    input.read_exact(&mut body).ok()?;
    serde_json::from_slice(&body).ok()
}

fn write_message(out: &mut impl Write, msg: &Value) {
    // In one write: the progress thread writes to the same stream.
    let body = msg.to_string();
    let _ = out.write_all(format!("Content-Length: {}\r\n\r\n{}", body.len(), body).as_bytes());
    let _ = out.flush();
}

/// A parameter or local variable found under the cursor.
/// A line with its comments taken out (`//` to the end, `/* */` on it).
fn uncommented(line: &str) -> String {
    let mut out = String::new();
    let mut rest = line;
    loop {
        let (a, b) = (rest.find("//"), rest.find("/*"));
        match (a, b) {
            (Some(i), b) if b.is_none_or(|b| i < b) => {
                out.push_str(&rest[..i]);
                return out;
            }
            (_, Some(i)) => {
                out.push_str(&rest[..i]);
                match rest[i + 2..].find("*/") {
                    Some(e) => rest = &rest[i + 2 + e + 2..],
                    None => return out,
                }
            }
            _ => {
                out.push_str(rest);
                return out;
            }
        }
    }
}

/// The words of a comment, its markers taken out.
fn comment_words(lines: &[String]) -> String {
    let mut out: Vec<String> = Vec::new();
    for l in lines {
        let mut t = l.trim();
        for p in ["/**<", "/*!<", "///<", "//!<", "/**", "/*!", "/*", "///", "//!", "//"] {
            if let Some(r) = t.strip_prefix(p) {
                t = r;
                break;
            }
        }
        let t = t.trim_end().trim_end_matches("*/").trim();
        let t = t.strip_prefix('*').map_or(t, str::trim);
        if !t.is_empty() || out.last().is_some_and(|l| !l.is_empty()) {
            out.push(t.to_string());
        }
    }
    while out.last().is_some_and(String::is_empty) {
        out.pop();
    }
    out.join("  \n")
}

/// The type a declaration gives `name`: the last word before it that is
/// no qualifier (`static const struct foo *p` gives `foo`).
fn type_word(decl: &str, name: &str) -> Option<String> {
    const NOT: &[&str] = &[
        "static", "extern", "const", "volatile", "register", "inline", "struct", "union", "enum", "unsigned", "signed", "restrict", "typedef", "__IO",
        "__I", "__O", "__IM", "__OM", "__IOM", "__restrict", "__inline", "__volatile__", "__const",
    ];
    // (What is between braces is the members of a struct written there.)
    let mut flat = String::new();
    let mut depth = 0;
    for c in decl.chars() {
        match c {
            '{' => depth += 1,
            '}' => depth -= 1,
            _ if depth == 0 => flat.push(c),
            _ => {}
        }
    }
    let decl = flat.as_str();
    let b = decl.as_bytes();
    let at = decl.match_indices(name).map(|m| m.0).find(|&i| (i == 0 || !is_ident(b[i - 1])) && b.get(i + name.len()).is_none_or(|&c| !is_ident(c)))?;
    let words: Vec<&str> = decl[..at].split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).filter(|w| !w.is_empty() && !w.as_bytes()[0].is_ascii_digit()).collect();
    words.iter().rev().find(|w| !NOT.contains(w)).map(|w| w.to_string())
}

const C_KEYWORDS: &[&str] = &[
    "auto", "break", "case", "char", "const", "continue", "default", "do", "double", "else", "enum", "extern", "float", "for", "goto", "if", "inline",
    "int", "long", "register", "restrict", "return", "short", "signed", "sizeof", "static", "struct", "switch", "typedef", "union", "unsigned", "void",
    "volatile", "while", "_Bool", "_Static_assert", "_Alignof", "_Alignas", "_Noreturn", "_Atomic", "_Thread_local", "_Generic", "bool", "true", "false",
    "NULL",
];

struct LocalHit {
    file: String,
    name: String,
    /// The line of its declaration.
    line: u32,
    column: u32,
    param: bool,
    type_name: Option<String>,
    function: String,
    function_line: u32,
    /// The lines it is used on, in order.
    uses: Vec<(u32, u32)>,
}

/// `file:///e%3A/dir/a.c` to a path, and back.
pub(crate) fn uri_to_path(uri: &str) -> PathBuf {
    let rest = uri.strip_prefix("file://").unwrap_or(uri);
    let mut bytes = Vec::with_capacity(rest.len());
    let raw = rest.as_bytes();
    let mut i = 0;
    while i < raw.len() {
        let hex = |b: u8| (b as char).to_digit(16);
        match (raw[i], raw.get(i + 1).copied().and_then(hex), raw.get(i + 2).copied().and_then(hex)) {
            (b'%', Some(h), Some(l)) => {
                bytes.push((h * 16 + l) as u8);
                i += 3;
            }
            (b, _, _) => {
                bytes.push(b);
                i += 1;
            }
        }
    }
    let mut path = String::from_utf8_lossy(&bytes).into_owned();
    // `/e:/dir` is `e:/dir` on Windows.
    if path.as_bytes().get(2) == Some(&b':') && path.starts_with('/') {
        path.remove(0);
    }
    PathBuf::from(path)
}

fn path_to_uri(path: &Path) -> String {
    let p = path.to_string_lossy().replace('\\', "/");
    let mut out = String::from("file://");
    if !p.starts_with('/') {
        out.push('/');
    }
    for b in p.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

// LSP uses UTF-16 positions. Tree-sitter stores byte columns.
fn byte_at(text: &str, column: usize) -> usize {
    if text.is_ascii() { return column.min(text.len()); }
    let mut units = 0;
    for (i, ch) in text.char_indices() {
        units += ch.len_utf16();
        if units > column { return i; }
    }
    text.len()
}
fn utf16_at(text: &str, byte: usize) -> usize {
    text[..text.floor_char_boundary(byte.min(text.len()))].encode_utf16().count()
}
fn is_ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn symbol_kind(k: u8) -> u32 {
    match k {
        kind::FILE => 1,
        kind::FUNCTION => 12,
        kind::MACRO => 14,
        kind::STRUCT | kind::UNION => 23,
        kind::ENUM => 10,
        kind::ENUM_CONST => 22,
        kind::TYPEDEF => 5,
        kind::GLOBAL => 13,
        kind::FIELD => 8,
        kind::CLASS => 5,
        kind::NAMESPACE => 3,
        _ => 13,
    }
}

/// How a symbol is shown: a C++ member with its classes (`DBImpl::Get`).
/// (Looked up again by its own name, which `data` carries.)
fn display_name(g: &Graph, sym: u32) -> String {
    if g.owner_of(sym).is_none() {
        return g.sym_name(sym).to_string();
    }
    g.qualifier().name(g, sym).into_owned()
}

/// Keep the line index with the exact text it describes. Many editor changes
/// are superseded before a lookup, so only index on the first request.
struct SourceText {
    text: String,
    disk_bom: bool,
    starts: std::cell::OnceCell<Vec<usize>>,
    hash: std::cell::OnceCell<u64>,
    directives: std::cell::OnceCell<u64>,
}

impl SourceText {
    fn new(text: String) -> Self {
        Self { text, disk_bom: false, starts: Default::default(), hash: Default::default(), directives: Default::default() }
    }

    fn from_disk(bytes: Vec<u8>) -> Self {
        match String::from_utf8(bytes) {
            Ok(text) => Self { disk_bom: text.starts_with('\u{feff}'), ..Self::new(text) },
            Err(err) => {
                // Tree-sitter indexed the original bytes. A replacement
                // character can occupy more bytes than the invalid sequence,
                // shifting every subsequent token, even on unrelated lines.
                let raw = err.as_bytes();
                let mut text = String::with_capacity(raw.len());
                for chunk in raw.utf8_chunks() {
                    text.push_str(chunk.valid());
                    text.extend(std::iter::repeat_n('?', chunk.invalid().len()));
                }
                let source = Self::new(text);
                source.hash.set(si_core::model::FileFacts::source_hash(raw)).unwrap();
                source
            }
        }
    }

    // Publishing a generation visits every open document. Only hash a
    // particular version once, even during edits in a different document.
    fn matches(&self, facts: &si_core::model::FileFacts) -> bool {
        facts.hash == self.hash()
    }

    fn hash(&self) -> u64 {
        *self.hash.get_or_init(|| si_core::model::FileFacts::source_hash(self.text.as_bytes()))
    }

    fn directive_shape(&self) -> u64 {
        *self.directives.get_or_init(|| {
            let src = if self.text.contains('#') { self.text.as_bytes() } else { &[] };
            si_core::mask::script(src).skeleton().shape
        })
    }

    fn starts(&self) -> &[usize] {
        self.starts.get_or_init(|| {
            std::iter::once(0).chain(self.text.match_indices('\n').map(|(i, _)| i + 1)).collect()
        })
    }

    fn token_position(&self, offset: u32, name: &str) -> Option<(u32, u32)> {
        let offset = offset as usize;
        if !self.text.get(offset..)?.starts_with(name) { return None; }
        let n = self.starts().partition_point(|&s| s <= offset);
        Some((n as u32, (offset - self.starts()[n - 1]) as u32))
    }

    // The index includes the UTF-8 BOM in byte offsets. Editors omit it
    // from UTF-16 positions, and supply already decoded buffers on open.
    fn byte_column(&self, index: usize, character: usize) -> usize {
        let bom = usize::from(index == 0 && self.disk_bom);
        byte_at(self.line(index), character.saturating_add(bom))
    }

    fn utf16_column(&self, index: usize, byte: usize) -> usize {
        let bom = usize::from(index == 0 && self.disk_bom);
        utf16_at(self.line(index), byte).saturating_sub(bom)
    }

    fn line(&self, index: usize) -> &str {
        let starts = self.starts();
        let Some(&start) = starts.get(index) else { return "" };
        let Some(&next) = starts.get(index + 1) else { return &self.text[start..] };
        // Match str::lines: only strip CR when it is followed by LF.
        let line = &self.text[start..next - 1];
        line.strip_suffix('\r').unwrap_or(line)
    }
}

#[test]
fn indexed_lines_match_str_lines() {
    for text in ["", "\n", "one\n\n", "中文😀\r\nx\ry\nz\r", "a\r\r\nb"] {
        let source = SourceText::new(text.to_owned());
        for i in (0..text.lines().count() + 2).rev() {
            assert_eq!(source.line(i), text.lines().nth(i).unwrap_or(""));
        }
    }
}

struct Server {
    session: Session,
    /// At start: files read back from the last run's save, files parsed.
    opened: (usize, usize),
    root: PathBuf,
    /// Text of the documents the editor has open, by path.
    open: HashMap<PathBuf, SourceText>,
    /// Files read from disk to place results, until the next update.
    lines: HashMap<String, SourceText>,
    /// Every symbol worth listing, by name without regard to case; made
    /// when first asked for and dropped when the index changes.
    listing: [Option<Vec<u32>>; 2],
    /// Per file of the index, whether no compilation reads it under these
    /// conditions (a header only `#if`s they switch off include): what is
    /// in it is not listed, searched or related; made when first asked for.
    hidden: Option<std::rc::Rc<Vec<bool>>>,
    contexts: compilation::Contexts,
    /// The editor has the C/C++ extension too (`initializationOptions`):
    /// a hover says only what its does not.
    alongside: bool,
    /// The index is still being read or made: the session answers with
    /// what was saved (or nothing), and what would change it waits.
    loading: bool,
    waiting: Vec<Value>,
    schedule: scheduler::Schedule,
}

/// What changes the index, and so has to wait for there to be one.
fn changes(method: &str) -> bool {
    matches!(method, "source-onsight/buffers" | "si/setConditions" | "si/setScope" | "si/sync" | "textDocument/didSave" | "workspace/didChangeWatchedFiles")
}

#[path = "source_onsight.rs"]
mod source_onsight;

impl Server {
    fn g(&self) -> &Graph {
        &self.session.graph
    }

    /// The path as the index names it, if it is under the root.
    fn relative(&self, path: &Path) -> Option<String> {
        let (p, root) = (path.to_string_lossy().replace('\\', "/"), self.root.to_string_lossy().replace('\\', "/"));
        let root = root.trim_end_matches('/');
        let under = p.len() > root.len() && p.get(..root.len()).is_some_and(|s| s.eq_ignore_ascii_case(root)) && p.as_bytes()[root.len()] == b'/';
        if !under { return None; }
        let rel = &p[root.len() + 1..];
        if rel.split('/').any(|part| matches!(part, "" | "." | "..") || part.contains(':')) {
            return None;
        }
        Some(rel.to_string())
    }

    fn source(&mut self, file: &str) -> &SourceText {
        let path = self.root.join(file);
        match self.open.get(&path) {
            Some(source) => source,
            None => self.lines.entry(file.to_owned()).or_insert_with(|| {
                let bytes = std::fs::read(&path).unwrap_or_default();
                SourceText::from_disk(bytes)
            }),
        }
    }

    fn line_text(&mut self, file: &str, line: u32) -> String {
        if line == 0 { return String::new(); }
        self.source(file).line(line as usize - 1).to_owned()
    }

    /// (file, 1-based line, identifier) at a `textDocument` position.
    fn at(&mut self, params: &Value) -> Option<(String, u32, String)> {
        self.token(params).map(|(file, line, _, _, name)| (file, line, name))
    }

    /// File, line, byte column and absolute byte offset of the token.
    fn token(&mut self, params: &Value) -> Option<(String, u32, u32, u32, String)> {
        let path = uri_to_path(params["textDocument"]["uri"].as_str()?);
        let file = self.relative(&path)?;
        let line = u32::try_from(params["position"]["line"].as_u64()?).ok()?.checked_add(1)?;
        let character = params["position"]["character"].as_u64()? as usize;
        let source = self.source(&file);
        let base = *source.starts().get(line as usize - 1)?;
        let text = source.line(line as usize - 1);
        let b = text.as_bytes();
        let at = source.byte_column(line as usize - 1, character);
        let asm = si_core::assembly::supports(&file);
        let word = |c| is_ident(c) || (asm && (c == b'.' || c == b'$'));
        let start = (0..at).rev().take_while(|&i| word(b[i])).last().unwrap_or(at);
        let end = (at..b.len()).take_while(|&i| word(b[i])).last().map_or(at, |i| i + 1);
        (end > start).then(|| (file, line, start as u32, (base + start) as u32, text[start..end].to_string()))
    }

    /// Where `name` is written on a line, as an LSP location: on the
    /// line, or a line or two below it (GNU style: `static int` on a line
    /// of its own, the name on the next); else the line itself.
    fn location(&mut self, file: &str, line: u32, name: &str) -> Value {
        let mut found = None;
        for l in line..line.saturating_add(3) {
            let text = self.line_text(file, l);
            let b = text.as_bytes();
            // A graph reference shares its line with a shadowing local in
            // compact code. Avoid selecting that local for a nonlocal jump.
            let col = text
                .match_indices(name)
                .map(|(i, _)| i)
                .filter(|&i| (i == 0 || !is_ident(b[i - 1])) && b.get(i + name.len()).is_none_or(|&c| !is_ident(c)))
                .find(|&i| !self.session.facts_of(file).is_some_and(|f| f.bound_token(l,i as u32)));
            if let Some(c) = col {
                found = Some((l, self.source(file).utf16_column(l.saturating_sub(1) as usize, c)));
                break;
            }
        }
        let (line, (start, end)) = found.map_or((line, (0, 0)), |(l, c)| (l, (c, c + name.encode_utf16().count())));
        let l = line.saturating_sub(1);
        json!({ "uri": path_to_uri(&self.root.join(file)),
                "range": { "start": { "line": l, "character": start }, "end": { "line": l, "character": end } } })
    }

    fn site_location(&mut self, file: &str, line: u32, column: u32, name: &str) -> Value {
        if column != si_core::model::NONE && line > 0 &&
            self.source(file).line(line as usize - 1).get(column as usize..).is_some_and(|s| s.starts_with(name)) {
            self.exact_location(file, line, column, name)
        } else {
            self.location(file, line, name)
        }
    }

    fn sym_location(&mut self, sym: u32) -> Value {
        let (file, line, offset, name) = {
            let g = self.g();
            let s = &g.syms[sym as usize];
            (g.file_path(s.file).to_string(), s.line, s.offset, g.sym_name(sym).to_string())
        };
        if let Some((line, column)) = self.source(&file).token_position(offset, &name) {
            return self.exact_location(&file, line, column, &name);
        }
        self.location(&file, line, &name)
    }

    /// Per file of the index, whether no compilation reads it.
    fn hidden(&mut self) -> std::rc::Rc<Vec<bool>> {
        if let Some(h) = &self.hidden {
            return h.clone();
        }
        let readings = si_core::readings_of(self.session.conditions());
        let unread: std::collections::HashSet<&str> = readings.unread.iter().map(String::as_str).collect();
        let g = &self.session.graph;
        let h = std::rc::Rc::new((0..g.files.len() as u32).map(|f| !si_core::assembly::supports(g.file_path(f)) && unread.contains(g.file_path(f))).collect::<Vec<bool>>());
        self.hidden = Some(h.clone());
        h
    }

    /// Whether symbol `sym` is in a file some compilation reads.
    fn shown(&mut self, sym: u32) -> bool {
        let file = self.session.graph.syms[sym as usize].file as usize;
        !self.hidden().get(file).copied().unwrap_or(false)
    }

    /// What the name under the cursor refers to; definitions first, and
    /// those in a file no compilation reads only if there is nothing else.
    fn targets(&mut self, params: &Value) -> Vec<u32> {
        if self.local_at(params).is_some() { return Vec::new(); }
        let Some((file, line, column, offset, name)) = self.token(params) else { return Vec::new() };
        let hidden = self.hidden();
        let g = self.g();
        let Some(f) = g.file_id(&file) else { return Vec::new() };
        let mut found = g.at_token(f, line, column, offset, &name);
        if found.is_empty() {
            found = si_core::definition_at(g, &file, line, &name);
        } else if found.iter().any(|&id| g.syms[id as usize].offset == offset && g.syms[id as usize].file == f) {
            found = self.same_thing(&found);
        }
        found.sort_by_key(|&s| (g.syms[s as usize].flags & flag::DECL != 0, s));
        if found.iter().any(|&s| !hidden[g.syms[s as usize].file as usize]) {
            found.retain(|&s| !hidden[g.syms[s as usize].file as usize]);
        }
        found
    }

    /// Switch between a prototype and its definition per symbol. A
    /// different overload may only have a prototype in this workspace.
    fn prefer_role(&self, mut found: Vec<u32>, declaration: bool) -> Vec<u32> {
        if found.len() < 2 { return found; }
        let g = self.g();
        let wanted = |s: u32| (g.syms[s as usize].flags & flag::DECL != 0) == declaration;
        if !found.iter().all(|&s| wanted(s)) {
            let preferred: Vec<u32> = found.iter().copied().filter(|&s| wanted(s)).collect();
            found.retain(|&s| wanted(s) || !preferred.iter().any(|&t| g.same_symbol(s, t)));
        }
        found
    }

    /// The parameter or local variable the name under the cursor is, when
    /// it is one: locals are no part of the graph, they are looked up in
    /// the facts of the file, in the function the cursor is in.
    fn local_at(&mut self, params: &Value) -> Option<LocalHit> {
        self.local_hit(params, false)
    }

    fn local_hit(&mut self, params: &Value, with_uses: bool) -> Option<LocalHit> {
        let (file, line, start, _, name) = self.token(params)?;
        let f = self.session.facts_of(&file)?;
        // Only actual identifier nodes are candidates. This also disambiguates
        // a struct field, a comment, and a same-named local on a single line.
        let i = f.binding_at(line, start)?;
        let l = f.locals.get(i)?;
        if !l.visible(line, start) || f.name(l.name as usize) != name { return None; }
        let d = f.defs.get(l.scope as usize)?;
        let uses = if with_uses {
            f.local_uses.iter().filter(|u| u.0 == i as u32).map(|u| (u.1, u.2)).collect()
        } else { Vec::new() };
        Some(LocalHit {
            file,
            name,
            line: l.line,
            column: l.column,
            param: l.param,
            type_name: (l.type_name != si_core::model::NONE).then(|| f.name(l.type_name as usize).to_string()),
            function: f.name(d.name as usize).to_string(),
            function_line: d.line,
            uses,
        })
    }

    fn exact_location(&mut self, file: &str, line: u32, byte: u32, name: &str) -> Value {
        let col = self.source(file).utf16_column(line as usize - 1, byte as usize);
        json!({ "uri": path_to_uri(&self.root.join(file)),
            "range": { "start": { "line": line-1, "character": col },
                       "end": { "line": line-1, "character": col + name.encode_utf16().count() } } })
    }
    /// A local as the views take a symbol.
    fn local_entry(&mut self, h: &LocalHit) -> Value {
        let loc = self.exact_location(&h.file, h.line, h.column, &h.name);
        json!({ "name": h.name, "kind": if h.param { "parameter" } else { "local" }, "file": h.file, "line": h.line, "endLine": h.line,
                "declaration": false, "uri": loc["uri"], "range": loc["range"], "function": h.function, "type": h.type_name,
                "data": { "file": h.file, "line": h.line, "name": h.name } })
    }

    /// `si/locals`: the parameters and local variables of each function of
    /// a file, for listing under the functions.
    fn locals(&mut self, params: &Value) -> Value {
        let path = uri_to_path(params["textDocument"]["uri"].as_str().unwrap_or(""));
        let Some(file) = self.relative(&path) else { return json!([]) };
        let Some(f) = self.session.facts_of(&file) else { return json!([]) };
        let rows: Vec<_> = f
            .locals
            .iter()
            .filter_map(|l| {
                let d = f.defs.get(l.scope as usize)?;
                let ty = (l.type_name != si_core::model::NONE).then(|| f.name(l.type_name as usize).to_string());
                Some((f.name(d.name as usize).to_string(), d.line, f.name(l.name as usize).to_string(), l.line, l.column, l.param, ty))
            })
            .collect();
        let mut out = Vec::new();
        for (function, function_line, name, line, column, param, ty) in rows {
            let loc = self.exact_location(&file, line, column, &name);
            out.push(json!({ "function": function, "functionLine": function_line, "name": name, "line": line, "kind": if param { "parameter" } else { "local" },
                             "type": ty, "uri": loc["uri"], "range": loc["range"] }));
        }
        Value::Array(out)
    }

    /// `textDocument/hover` on a macro or an enumerator: what it is
    /// defined as, and the number it comes to (an `#if`'s arithmetic over
    /// the definitions the index has).
    fn hover(&mut self, params: &Value) -> Value {
        // A macro with arguments, written with them here: `BUF_Q(3)`.
        let asked = self.at(params);
        let here_file = asked.as_ref().map(|a| a.0.clone());
        let used = self.at(params).and_then(|(file, line, name)| {
            let text = self.line_text(&file, line);
            let b = text.as_bytes();
            let mut from = 0;
            while let Some(i) = text[from..].find(&name).map(|i| from + i) {
                from = i + name.len();
                if i > 0 && is_ident(b[i - 1]) || b.get(from).is_some_and(|&c| is_ident(c)) {
                    continue;
                }
                let open = from + text[from..].len() - text[from..].trim_start().len();
                if b.get(open) != Some(&b'(') {
                    continue;
                }
                let mut depth = 0;
                for (j, &c) in b.iter().enumerate().skip(open) {
                    depth += (c == b'(') as i32 - (c == b')') as i32;
                    if depth == 0 {
                        return Some(format!("{name}{}", &text[open..=j]));
                    }
                }
            }
            None
        });
        if !self.alongside {
            if let Some(h) = self.local_at(params) {
                return self.local_hover(&h);
            }
        }
        let mut found = self.targets(params);
        let g = &self.session.graph;
        if !self.alongside && !found.is_empty() && !found.iter().any(|&s| matches!(g.syms[s as usize].kind, kind::MACRO | kind::ENUM_CONST)) {
            return self.declaration_hover(found);
        }
        let g = &self.session.graph;
        found.retain(|&s| matches!(g.syms[s as usize].kind, kind::MACRO | kind::ENUM_CONST) && g.syms[s as usize].flags & flag::DECL == 0);
        if found.is_empty() {
            return Value::Null;
        }
        // On a definition: that one.
        if let Some((file, line, _)) = self.at(params) {
            let g = &self.session.graph;
            let here: Vec<u32> = found.iter().copied().filter(|&s| g.syms[s as usize].line == line && g.file_path(g.syms[s as usize].file) == file).collect();
            if !here.is_empty() {
                found = here;
            }
        }
        let g = &self.session.graph;
        // Certainly compiled first.
        found.sort_by_key(|&s| (g.syms[s as usize].flags & flag::CONDITIONAL != 0, s));
        found.truncate(6);
        let (root, open) = (self.root.clone(), &self.open);
        let mut read_files: HashMap<String, std::sync::Arc<Vec<u8>>> = HashMap::new();
        let mut read = |p: &str| -> Option<std::sync::Arc<Vec<u8>>> {
            if let Some(b) = read_files.get(p) {
                return Some(b.clone());
            }
            let path = root.join(p);
            let bytes = std::sync::Arc::new(match open.get(&path) {
                Some(source) => source.text.as_bytes().to_vec(),
                None => std::fs::read(&path).ok()?,
            });
            read_files.insert(p.to_string(), bytes.clone());
            Some(bytes)
        };
        let conditions = self.session.conditions();
        let readings = si_core::readings_of(conditions);
        let mut values = si_core::value::Values::new(g, conditions, &mut read).without(&readings.unread);
        if let Some((file, line, _)) = &asked {
            values = values.asked_at(file, *line).read_with(&readings, file);
        }
        let shown = |n: i64, unsigned: bool| {
            let dec = if unsigned { (n as u64).to_string() } else { n.to_string() };
            if (0..10).contains(&n) { dec } else { format!("{dec} /* 0x{:X} */", n as u64) }
        };
        // Beside the C/C++ extension, whose hover has the definition and
        // its expansion: only what it does not, the value.
        let alongside = self.alongside;
        let several = found.len() > 1;
        let mut parts = Vec::new();
        for s in found {
            let sym = &g.syms[s as usize];
            let at = format!("{}:{}", g.file_path(sym.file), sym.line);
            let name = g.sym_name(s).to_string();
            let maybe = if sym.flags & flag::CONDITIONAL != 0 { " · only where an #if not known holds" } else { "" };
            if sym.kind == kind::ENUM_CONST {
                if alongside {
                    continue;
                }
                let v = values.enumerator(s).map_or(String::new(), |n| format!(" = {}", shown(n, false)));
                parts.push(format!("```c\n{name}{v}\n```\n\n{at}{maybe}"));
                continue;
            }
            let Some(d) = values.define(s) else { continue };
            let head = match &d.params {
                Some(p) => format!("#define {}({}) {}", d.name, p.join(", "), d.body),
                None => format!("#define {} {}", d.name, d.body),
            };
            // The number it comes to; else what of it is numbers worked
            // out, the rest as written (a variable, a member); else why not.
            let squeeze = |t: &str| t.chars().filter(|c| !c.is_whitespace() && *c != '(' && *c != ')').collect::<String>();
            // (Names defined more than one way, left as written.)
            let several_ways = |values: &si_core::value::Values| -> String {
                let names: Vec<String> = values.missing.iter().filter(|m| m.1.contains("definitions")).take(3).map(|(n, w)| format!("`{n}`: {w}")).collect();
                if names.is_empty() { String::new() } else { format!("Not expanded: {}", names.join("; ")) }
            };
            values.missing.clear();
            // (What it is written as, what it comes to; a note.)
            let mut value: Option<(String, String)> = None;
            let mut note = String::new();
            if d.params.is_none() {
                if let Some(n) = values.of_macro(s) {
                    value = Some((name.clone(), shown(n.number, n.unsigned)));
                } else {
                    match values.fold_or_why(&d.body, sym.file) {
                        Ok(f) if squeeze(&f) != squeeze(&d.body) => {
                            value = Some((name.clone(), f));
                            note = several_ways(&values);
                        }
                        Ok(_) => {}
                        Err(why) => note = format!("No value: {why}"),
                    }
                    if value.is_none() && note.is_empty() && !values.missing.is_empty() {
                        let why: Vec<String> = values.missing.iter().take(3).map(|(n, w)| format!("`{n}`: {w}")).collect();
                        note = format!("No value: {}", why.join("; "));
                    }
                }
            }
            if let (Some(_), Some(here)) = (&d.params, &used) {
                let at = here_file.as_deref().and_then(|f| g.file_id(f)).unwrap_or(sym.file);
                values.missing.clear();
                match values.of(here, at) {
                    Some(n) => value = Some((here.clone(), shown(n.number, n.unsigned))),
                    None => match values.fold_or_why(here, at) {
                        Ok(f) => {
                            value = Some((here.clone(), f));
                            note = several_ways(&values);
                        }
                        Err(why) => note = format!("`{here}`: no value: {why}"),
                    },
                }
            }
            let code = value.map(|(what, v)| format!("```c\n{what} = {v}{}\n```", if several && alongside { format!(" // {at}") } else { String::new() }));
            let note = if note.is_empty() { String::new() } else { format!("\n\n{note}") };
            if alongside {
                if code.is_some() || !note.is_empty() {
                    parts.push(format!("{}{note}", code.unwrap_or_default()));
                }
            } else {
                let code = code.map_or(String::new(), |c| format!("\n{c}"));
                parts.push(format!("```c\n{head}\n```{code}{note}\n\n{at}{maybe}"));
            }
        }
        if parts.is_empty() {
            return Value::Null;
        }
        let sep = if several && !alongside { "\n\n---\n\n" } else { "\n" };
        json!({ "contents": { "kind": "markdown", "value": parts.join(sep) } })
    }

    /// The declaration of a symbol as written (a function's up to its
    /// body, a struct's whole as far as 20 lines), and its comment: the one
    /// just above it, else the one after it on its line.
    fn written(&mut self, sym: u32) -> (String, String) {
        let (file, line, end, k, name) = {
            let g = self.g();
            let s = &g.syms[sym as usize];
            (g.file_path(s.file).to_string(), s.line, s.end_line.max(s.line), s.kind, g.sym_name(sym).to_string())
        };
        let whole = matches!(k, kind::STRUCT | kind::UNION | kind::ENUM | kind::TYPEDEF);
        let most = if whole { 20 } else { 8 };
        let mut code: Vec<String> = Vec::new();
        let (mut depth, mut braces) = (0i32, 0i32);
        let mut cut = false;
        for l in line..=end.min(line + most - 1) {
            let raw = self.line_text(&file, l);
            let text = if whole { raw.trim_end().to_string() } else { uncommented(&raw).trim_end().to_string() };
            let mut kept = String::new();
            for c in text.chars() {
                // (A function up to its body; a variable or member to its
                // `;`, braces and all.)
                if !whole && k != kind::MACRO && depth == 0 && braces == 0 && (c == ';' || c == '{' && k == kind::FUNCTION) {
                    cut = c == '{';
                    break;
                }
                depth += (c == '(') as i32 - (c == ')') as i32;
                braces += (c == '{') as i32 - (c == '}') as i32;
                kept.push(c);
            }
            let ended = kept.len() < text.len();
            if !kept.trim().is_empty() {
                code.push(kept.trim_end().to_string());
            }
            if ended {
                break;
            }
        }
        if whole && end >= line + most {
            code.push("    …".into());
        }
        // (Indented as written, less what all of it is indented by.)
        let indent = code.iter().filter(|l| !l.trim().is_empty()).map(|l| l.len() - l.trim_start().len()).min().unwrap_or(0);
        let mut text = code.iter().map(|l| l.get(indent..).unwrap_or(l.trim_start()).to_string()).collect::<Vec<_>>().join("\n");
        if text.trim().is_empty() {
            text = name.clone();
        }
        if cut {
            text.push_str(" { … }");
        } else if !whole && k != kind::MACRO && k != kind::ENUM_CONST && !text.ends_with(';') {
            text.push(';');
        }
        // The comment above; or, a blank line between (GNU style), the one
        // above that if it names the symbol (not a file's own comment).
        let mut doc: Vec<String> = Vec::new();
        let mut l = line;
        let gap = l > 2 && self.line_text(&file, l - 1).trim().is_empty() && {
            let t = self.line_text(&file, l - 2);
            t.trim_end().ends_with("*/") || t.trim_start().starts_with("//")
        };
        if gap {
            l -= 1;
        }
        let above = if l > 1 { self.line_text(&file, l - 1) } else { String::new() };
        if above.trim_end().ends_with("*/") {
            while l > 1 {
                l -= 1;
                let t = self.line_text(&file, l);
                doc.push(t.clone());
                if let Some(i) = t.find("/*") {
                    // (The comment after another declaration is its.)
                    if !t[..i].trim().is_empty() {
                        doc.clear();
                    }
                    break;
                }
                if doc.len() > 40 {
                    break;
                }
            }
            doc.reverse();
        } else {
            while l > 1 && doc.len() < 40 {
                let t = self.line_text(&file, l - 1);
                if !t.trim_start().starts_with("//") {
                    break;
                }
                doc.push(t);
                l -= 1;
            }
            doc.reverse();
        }
        if gap {
            let names = doc.iter().any(|t| {
                let b = t.as_bytes();
                t.match_indices(name.as_str()).any(|(i, _)| (i == 0 || !is_ident(b[i - 1])) && b.get(i + name.len()).is_none_or(|&c| !is_ident(c)))
            });
            if !names {
                doc.clear();
            }
        }
        // Else after it on its line.
        if doc.is_empty() {
            let t = self.line_text(&file, line);
            if let Some(i) = t.find("//").or_else(|| t.find("/*")).filter(|&i| !t[..i].trim().is_empty()) {
                doc.push(t[i..].to_string());
            }
        }
        (text, comment_words(&doc))
    }

    /// The comment a prototype of a function has (a header's, where the
    /// definition has none of its own).
    fn prototype_doc(&mut self, sym: u32) -> String {
        let protos: Vec<u32> = {
            let g = self.g();
            g.find(g.sym_name(sym)).iter().copied().filter(|&s| g.same_symbol(sym, s) && g.syms[s as usize].flags & flag::DECL != 0).take(8).collect()
        };
        for s in protos {
            let (_, doc) = self.written(s);
            if !doc.is_empty() {
                return doc;
            }
        }
        String::new()
    }

    /// A hover for what is no macro: its declaration and its comment.
    fn declaration_hover(&mut self, found: Vec<u32>) -> Value {
        let defs = self.prefer_role(found, false);
        let mut parts: Vec<String> = Vec::new();
        let mut doc_seen = String::new();
        for &s in defs.iter().take(3) {
            let (code, mut doc) = self.written(s);
            if doc.is_empty() {
                doc = self.prototype_doc(s);
            }
            let g = self.g();
            let sym = &g.syms[s as usize];
            let maybe = if sym.flags & flag::CONDITIONAL != 0 { " · only where an #if not known holds" } else { "" };
            let at = format!("{}:{}", g.file_path(sym.file), sym.line);
            let shown = if doc.is_empty() || doc == doc_seen { String::new() } else { format!("\n\n{doc}") };
            doc_seen = doc;
            parts.push(format!("```c\n{code}\n```{shown}\n\n{at}{maybe}"));
        }
        if parts.is_empty() {
            return Value::Null;
        }
        json!({ "contents": { "kind": "markdown", "value": parts.join("\n\n---\n\n") } })
    }

    /// A hover for a parameter or local variable: how it is declared.
    fn local_hover(&mut self, h: &LocalHit) -> Value {
        let text = self.line_text(&h.file, h.line);
        let b = text.as_bytes();
        let at = Some(h.column as usize).filter(|&i| text.get(i..).is_some_and(|s|s.starts_with(&h.name))).or_else(||
            text.match_indices(h.name.as_str()).map(|m| m.0).find(|&i| (i == 0 || !is_ident(b[i - 1])) && b.get(i + h.name.len()).is_none_or(|&c| !is_ident(c))));
        let decl = match at {
            // A parameter: between the commas round it.
            Some(i) if h.param => {
                let from = text[..i].rfind(['(', ',']).map_or(0, |p| p + 1);
                let to = text[i..].find([',', ')']).map_or(text.len(), |p| i + p);
                text[from..to].trim().to_string()
            }
            _ => {
                let start = at.and_then(|i|text[..i].rfind([';', '{', '}'])).map_or(0, |i|i+1);
                let t = text[start..].trim();
                t.split_once(';').map_or(t, |x| x.0).trim().to_string() + ";"
            }
        };
        let what = if h.param { "parameter" } else { "local" };
        json!({ "contents": { "kind": "markdown", "value": format!("```c\n{decl}\n```\n\n{what} of `{}` · {}:{}", h.function, h.file, h.line) } })
    }

    /// The members of a type by name: a struct's or union's fields; a
    /// typedef's, of what it names.
    fn members(&mut self, type_name: &str, depth: u32) -> Vec<u32> {
        if depth > 4 {
            return Vec::new();
        }
        let hidden = self.hidden();
        let named: Vec<u32> = {
            let g = self.g();
            g.find(type_name)
                .iter()
                .copied()
                .filter(|&s| {
                    let y = &g.syms[s as usize];
                    matches!(y.kind, kind::STRUCT | kind::UNION | kind::TYPEDEF | kind::CLASS) && y.flags & flag::DECL == 0 && !hidden[y.file as usize]
                })
                .collect()
        };
        let mut out = Vec::new();
        for s in named {
            let (file, line, end, k) = {
                let y = &self.g().syms[s as usize];
                (y.file, y.line, y.end_line.max(y.line), y.kind)
            };
            let fields: Vec<u32> = {
                let g = self.g();
                g.file_syms(file)
                    .filter(|&f| {
                        let y = &g.syms[f as usize];
                        y.kind == kind::FIELD && y.line >= line && y.line <= end
                    })
                    .collect()
            };
            let fields = self.direct(file, line, end, fields);
            if !fields.is_empty() {
                out.extend(fields);
            } else if k == kind::TYPEDEF {
                // `typedef struct tag name;`: the tag's.
                let (text, _) = self.written(s);
                let words: Vec<&str> = text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).filter(|w| !w.is_empty()).collect();
                let name = self.g().sym_name(s).to_string();
                let tag = words.windows(2).find(|w| matches!(w[0], "struct" | "union")).map(|w| w[1].to_string()).or_else(|| type_word(&text, &name));
                if let Some(t) = tag.filter(|t| *t != name) {
                    out.extend(self.members(&t, depth + 1));
                }
            }
            if !out.is_empty() {
                break;
            }
        }
        out
    }

    /// Of the fields in lines `line..=end` (a struct written there), its
    /// own: not those of a struct written inside it with a name of its own
    /// (`struct pos { int x; } at;` has `at`, not `x`); those of one
    /// without one (`union { int a; };`), which are its own.
    fn direct(&mut self, file: u32, line: u32, end: u32, fields: Vec<u32>) -> Vec<u32> {
        let path = self.g().file_path(file).to_string();
        let lines: Vec<String> = (line..=end).map(|l| uncommented(&self.line_text(&path, l))).collect();
        // Per brace pair, whether it is one without a name: `};`.
        let all: Vec<char> = lines.join("\n").chars().collect();
        let mut opens = Vec::new();
        let mut open_of = vec![usize::MAX; all.len()];
        let mut plain = vec![false; all.len()];
        for (i, &c) in all.iter().enumerate() {
            if c == '{' {
                opens.push(i);
            } else if c == '}' {
                if let Some(o) = opens.pop() {
                    open_of[i] = o;
                    plain[o] = !opens.is_empty() && all[i + 1..].iter().find(|c| !c.is_whitespace()) == Some(&';');
                }
            }
        }
        // The depth, of braces that count, of each name on each line.
        let mut at: Vec<Vec<(String, i32)>> = vec![Vec::new(); lines.len()];
        let (mut row, mut depth, mut word) = (0usize, 0i32, String::new());
        let mut stack: Vec<bool> = Vec::new();
        for (i, &c) in all.iter().enumerate() {
            if c.is_ascii_alphanumeric() || c == '_' {
                word.push(c);
                continue;
            }
            if !word.is_empty() {
                at[row].push((std::mem::take(&mut word), depth));
            }
            match c {
                '\n' => row += 1,
                '{' => {
                    let counts = !plain[i];
                    depth += counts as i32;
                    stack.push(counts);
                }
                '}' => depth -= stack.pop().unwrap_or(false) as i32,
                _ => {}
            }
        }
        if !word.is_empty() {
            at[row].push((word, depth));
        }
        let g = self.g();
        fields
            .into_iter()
            .filter(|&f| {
                let y = &g.syms[f as usize];
                let name = g.sym_name(f);
                at.get((y.line - line) as usize).is_some_and(|ws| ws.iter().any(|(w, d)| w == name && *d == 1))
            })
            .collect()
    }

    /// The type of a name as the cursor's function sees it: a local's or
    /// parameter's, else a variable's of the index.
    fn type_of_name(&mut self, file: &str, line: u32, column: u32, name: &str) -> Option<String> {
        let local = self.session.facts_of(file).and_then(|f| {
            let best = f.locals.iter().rev().find(|l| l.visible(line, column) && f.name(l.name as usize) == name);
            best.map(|l| (l.line, (l.type_name != si_core::model::NONE).then(|| f.name(l.type_name as usize).to_string())))
        });
        if let Some((at, ty)) = local {
            return ty.or_else(|| type_word(&uncommented(&self.line_text(file, at)), name));
        }
        // Declared since the file was indexed: as written above, as far as
        // the function's first line.
        for l in (line.saturating_sub(200).max(1)..=line).rev() {
            let raw = self.line_text(file, l);
            let text = uncommented(&raw);
            let b = text.as_bytes();
            let declared = text.match_indices(name).map(|m| m.0).any(|i| {
                if self.session.facts_of(file).is_some_and(|f| f.locals.iter().any(|x|
                    x.line == l && x.column == i as u32 && !x.visible(line, column))) { return false; }
                let after = b.get(i + name.len()).copied();
                let before = text[..i].trim_end();
                (i == 0 || !is_ident(b[i - 1]))
                    && after.is_none_or(|c| !is_ident(c))
                    && before.ends_with(|c: char| c == '*' || c == '_' || c.is_ascii_alphanumeric())
                    && text[i + name.len()..].trim_start().starts_with([';', '=', ',', '[', ')'])
            });
            if declared {
                if let Some(t) = type_word(&text, name).filter(|t| !matches!(t.as_str(), "return" | "sizeof" | "case" | "goto" | "else")) {
                    return Some(t);
                }
            }
            if raw.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') {
                break;
            }
        }
        let syms: Vec<u32> = {
            let g = self.g();
            g.find(name).iter().copied().filter(|&s| matches!(g.syms[s as usize].kind, kind::GLOBAL | kind::FIELD)).collect()
        };
        for s in syms {
            let (text, _) = self.written(s);
            if let Some(t) = type_word(&text, name) {
                return Some(t);
            }
        }
        None
    }

    /// The members a `.` or `->` before `at` on a line can be followed by:
    /// of the type of what it follows (`a.b->` as far as the index knows).
    fn members_after(&mut self, file: &str, line: u32, text: &str, at: usize) -> Option<Vec<u32>> {
        let b = text.as_bytes();
        // The chain of names before, as written: `a`, `b`.
        let mut i = at;
        let mut chain: Vec<String> = Vec::new();
        loop {
            let op = if i >= 1 && b[i - 1] == b'.' {
                1
            } else if i >= 2 && &b[i - 2..i] == b"->" {
                2
            } else if chain.is_empty() {
                return None;
            } else {
                break;
            };
            i -= op;
            while i > 0 && b[i - 1] == b' ' {
                i -= 1;
            }
            // (`a[i].`, `f(x)->`: what is indexed or called.)
            if i > 0 && (b[i - 1] == b']' || b[i - 1] == b')') {
                let (open, close) = if b[i - 1] == b']' { (b'[', b']') } else { (b'(', b')') };
                let mut depth = 0;
                while i > 0 {
                    i -= 1;
                    depth += (b[i] == close) as i32 - (b[i] == open) as i32;
                    if depth == 0 {
                        break;
                    }
                }
            }
            let end = i;
            while i > 0 && is_ident(b[i - 1]) {
                i -= 1;
            }
            if i == end {
                break;
            }
            chain.push(text[i..end].to_string());
        }
        chain.reverse();
        let mut ty = self.type_of_name(file, line, at as u32, chain.first()?)?;
        for member in &chain[1..] {
            let fields = self.members(&ty, 0);
            let f = fields.into_iter().find(|&f| self.g().sym_name(f) == member)?;
            let (decl, _) = self.written(f);
            ty = type_word(&decl, member)?;
        }
        Some(self.members(&ty, 0))
    }

    /// `textDocument/signatureHelp`: in a call being written, how what is
    /// called is declared, and which argument the cursor is at.
    fn signature_help(&mut self, params: &Value) -> Value {
        if self.alongside {
            return Value::Null;
        }
        let Some(path) = params["textDocument"]["uri"].as_str().map(uri_to_path) else { return Value::Null };
        let Some(file) = self.relative(&path) else { return Value::Null };
        let (Some(line), Some(character)) = (params["position"]["line"].as_u64(), params["position"]["character"].as_u64()) else { return Value::Null };
        let line = line as u32 + 1;
        // The few lines up to the cursor, comments out.
        let mut text = String::new();
        for l in line.saturating_sub(5).max(1)..line {
            text.push_str(&uncommented(&self.line_text(&file, l)));
            text.push('\n');
        }
        let here = self.line_text(&file, line);
        let cut = byte_at(&here, character as usize);
        text.push_str(&uncommented(here.get(..cut).unwrap_or(&here)));
        // The `(` not closed, and the commas after it.
        let b = text.as_bytes();
        let (mut depth, mut active, mut open) = (0i32, 0u32, None);
        for i in (0..b.len()).rev() {
            match b[i] {
                b')' | b']' | b'}' => depth += 1,
                b'[' | b'{' if depth > 0 => depth -= 1,
                b'{' | b';' => break,
                b'(' if depth == 0 => {
                    open = Some(i);
                    break;
                }
                b'(' => depth -= 1,
                b',' if depth == 0 => active += 1,
                _ => {}
            }
        }
        let Some(open) = open else { return Value::Null };
        let end = text[..open].trim_end().len();
        let start = (0..end).rev().take_while(|&i| is_ident(b[i])).last().unwrap_or(end);
        if start == end {
            return Value::Null;
        }
        let name = text[start..end].to_string();
        let hidden = self.hidden();
        let mut found: Vec<u32> = {
            let g = self.g();
            let mut f = si_core::definition_at(g, &file, line, &name);
            f.retain(|&s| matches!(g.syms[s as usize].kind, kind::FUNCTION | kind::MACRO) && !hidden[g.syms[s as usize].file as usize]);
            f.sort_by_key(|&s| (g.syms[s as usize].flags & flag::DECL != 0, s));
            f
        };
        found.truncate(4);
        let mut signatures: Vec<Value> = Vec::new();
        let mut labels: HashMap<String, usize> = HashMap::new();
        for s in found {
            let (code, mut doc) = self.written(s);
            if doc.is_empty() {
                doc = self.prototype_doc(s);
            }
            let one: String = code.split_whitespace().collect::<Vec<_>>().join(" ");
            let one = one.strip_prefix("#define ").map_or(one.clone(), str::to_string);
            let b = one.as_bytes();
            let Some(at) = one.match_indices(name.as_str()).map(|m| m.0).find(|&i| (i == 0 || !is_ident(b[i - 1])) && b.get(i + name.len()).is_none_or(|&c| !is_ident(c))) else { continue };
            let Some(p) = one[at..].find('(').map(|p| at + p) else { continue };
            // The parameters, between the commas at the top.
            let (mut depth, mut from, mut parts, mut close) = (0i32, p + 1, Vec::new(), None);
            for (i, c) in one.bytes().enumerate().skip(p) {
                match c {
                    b'(' => depth += 1,
                    b')' => {
                        depth -= 1;
                        if depth == 0 {
                            parts.push((from, i));
                            close = Some(i);
                            break;
                        }
                    }
                    b',' if depth == 1 => {
                        parts.push((from, i));
                        from = i + 1;
                    }
                    _ => {}
                }
            }
            let Some(close) = close else { continue };
            let label = one[..=close].to_string();
            if let Some(&i) = labels.get(&label) {
                if signatures[i].get("documentation").is_none() && !doc.is_empty() {
                    signatures[i]["documentation"] = json!({ "kind": "markdown", "value": doc });
                }
                continue;
            }
            labels.insert(label.clone(), signatures.len());
            let parameters: Vec<Value> = parts
                .iter()
                .map(|&(a, e)| {
                    let t = &one[a..e];
                    let a = a + (t.len() - t.trim_start().len());
                    json!({ "label": [label[..a].encode_utf16().count(), label[..a].encode_utf16().count() + one[a..e].trim().encode_utf16().count()] })
                })
                .filter(|p| p["label"][0] != p["label"][1])
                .collect();
            let mut sig = json!({ "label": label, "parameters": parameters });
            if !doc.is_empty() {
                sig["documentation"] = json!({ "kind": "markdown", "value": doc });
            }
            signatures.push(sig);
        }
        if signatures.is_empty() {
            return Value::Null;
        }
        json!({ "signatures": signatures, "activeSignature": 0, "activeParameter": active })
    }

    /// Completion in an `#include`'s operand: the headers the index has,
    /// each by the shortest end of its path that what is typed begins.
    fn include_completion(&mut self, text: &str, at: usize, line: u64) -> Option<Value> {
        let t = text.trim_start();
        let rest = t.strip_prefix('#')?.trim_start().strip_prefix("include")?;
        let rest = rest.strip_prefix("_next").unwrap_or(rest);
        let open = text.len() - rest.len() + (rest.len() - rest.trim_start().len());
        if !matches!(text.as_bytes().get(open), Some(b'"' | b'<')) || at <= open {
            return None;
        }
        let typed = text[open + 1..at].replace('\\', "/").to_ascii_lowercase();
        let headers = ["h", "hpp", "hh", "hxx", "inl", "inc"];
        let g = self.g();
        let mut found: Vec<String> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for f in 0..g.files.len() as u32 {
            let p = g.file_path(f);
            if !p.rsplit_once('.').is_some_and(|(_, x)| headers.contains(&x.to_ascii_lowercase().as_str())) {
                continue;
            }
            let lower = p.to_ascii_lowercase();
            let mut starts = std::iter::once(0).chain(lower.match_indices('/').map(|m| m.0 + 1));
            if let Some(k) = starts.rfind(|&k| lower[k..].starts_with(&typed)) {
                if seen.insert(p[k..].to_string()) {
                    found.push(p[k..].to_string());
                }
            }
        }
        found.sort_by(|a, b| (a.matches('/').count(), a.len(), a).cmp(&(b.matches('/').count(), b.len(), b)));
        let complete = found.len() <= 200;
        found.truncate(200);
        let range = json!({ "start": { "line": line, "character": text[..open + 1].encode_utf16().count() }, "end": { "line": line, "character": text[..at].encode_utf16().count() } });
        let items: Vec<Value> = found
            .iter()
            .enumerate()
            .map(|(i, p)| json!({ "label": p, "kind": 17, "sortText": format!("{i:04}"), "filterText": p, "textEdit": { "range": range, "newText": p } }))
            .collect();
        Some(json!({ "isIncomplete": !complete, "items": items }))
    }

    /// `textDocument/completion`: the names the index has that the word
    /// being typed matches, best first.
    fn completion(&mut self, params: &Value) -> Value {
        let empty = json!({ "isIncomplete": true, "items": [] });
        let Some(path) = params["textDocument"]["uri"].as_str().map(uri_to_path) else { return empty };
        let Some(file) = self.relative(&path) else { return empty };
        let (Some(line), Some(character)) = (params["position"]["line"].as_u64(), params["position"]["character"].as_u64()) else { return empty };
        let text = self.line_text(&file, line as u32 + 1);
        let b = text.as_bytes();
        let at = byte_at(&text, character as usize);
        let start = (0..at).rev().take_while(|&i| is_ident(b[i])).last().unwrap_or(at);
        let word = text[start..at].to_string();
        let word = word.as_str();
        if let Some(found) = self.include_completion(&text, at, line) {
            return found;
        }
        // After `.` or `->`: the members of what it follows (where the
        // C/C++ extension does not give them), else nothing.
        let before = text[..start].trim_end();
        if before.ends_with('.') || before.ends_with("->") {
            if self.alongside || before.ends_with("..") {
                return empty;
            }
            let Some(fields) = self.members_after(&file, line as u32 + 1, before, before.len()) else { return empty };
            let lower = word.to_ascii_lowercase();
            let g = self.g();
            let mut seen = std::collections::HashSet::new();
            let items: Vec<Value> = fields
                .into_iter()
                .filter(|&f| g.sym_name(f).to_ascii_lowercase().starts_with(&lower) && seen.insert(g.sym_name(f)))
                .map(|f| json!({ "label": g.sym_name(f), "kind": 5, "detail": format!("{}:{}", g.file_path(g.syms[f as usize].file), g.syms[f as usize].line) }))
                .collect();
            return json!({ "isIncomplete": false, "items": items });
        }
        if word.is_empty() || word.as_bytes()[0].is_ascii_digit() {
            return empty;
        }
        // The parameters and locals of the function the cursor is in, and
        // C's keywords (where the C/C++ extension does not give them).
        let mut extra: Vec<Value> = Vec::new();
        if !self.alongside {
            let lower = word.to_ascii_lowercase();
            let here = line as u32 + 1;
            if let Some(f) = self.session.facts_of(&file) {
                let mut seen = std::collections::HashSet::new();
                for l in f.locals.iter().rev() {
                    let name = f.name(l.name as usize);
                    if l.visible(here, at as u32) && name.to_ascii_lowercase().starts_with(&lower) && name != word && seen.insert(name) {
                        let ty = (l.type_name != si_core::model::NONE).then(|| f.name(l.type_name as usize));
                        extra.push(json!({ "label": name, "kind": 6, "detail": format!("{}{}", if l.param { "parameter" } else { "local" }, ty.map_or(String::new(), |t| format!(" · {t}"))) }));
                    }
                }
            }
            for k in C_KEYWORDS.iter().filter(|k| k.starts_with(word) && **k != word) {
                extra.push(json!({ "label": k, "kind": 14 }));
            }
        }
        // The names that start with it, from the listing in name order
        // (made once): where they begin is found by halving. Few of them:
        // those that hold it otherwise too, as a search finds them.
        const MOST: usize = 150;
        self.make_listing(false);
        let g = &self.session.graph;
        let all = self.listing[0].as_deref().unwrap_or(&[]);
        let lower = word.to_ascii_lowercase();
        let first = all.partition_point(|&s| g.sym_name(s).to_ascii_lowercase().as_str() < lower.as_str());
        let mut picked: Vec<u32> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut complete = true;
        for &s in &all[first..] {
            let name = g.sym_name(s);
            if !name.as_bytes().get(..lower.len()).is_some_and(|b| b.eq_ignore_ascii_case(lower.as_bytes())) {
                break;
            }
            if seen.insert(name) {
                if picked.len() == MOST {
                    complete = false;
                    break;
                }
                picked.push(s);
            }
        }
        if complete && picked.len() < MOST / 3 {
            let hidden = self.hidden.clone().unwrap_or_default();
            let g = &self.session.graph;
            for (_, s) in si_core::search::visible(g, word, MOST, &hidden) {
                if picked.len() >= MOST {
                    break;
                }
                if seen.insert(g.sym_name(s)) {
                    picked.push(s);
                }
            }
            complete = false;
        }
        let mut items = Vec::new();
        let ahead = extra.len();
        for (rank, mut item) in extra.into_iter().enumerate() {
            item["sortText"] = json!(format!("{rank:04}"));
            items.push(item);
        }
        for (rank, &s) in picked.iter().enumerate() {
            let rank = rank + ahead;
            let sym = &g.syms[s as usize];
            let name = g.sym_name(s);
            // (LSP's CompletionItemKind.)
            let kind = match sym.kind {
                kind::FUNCTION => 3,
                kind::MACRO => 21,
                kind::STRUCT | kind::UNION => 22,
                kind::ENUM => 13,
                kind::ENUM_CONST => 20,
                kind::TYPEDEF | kind::CLASS => 7,
                kind::FIELD => 5,
                kind::NAMESPACE => 9,
                _ => 6,
            };
            items.push(json!({ "label": name, "kind": kind, "detail": format!("{}:{}", g.file_path(sym.file), sym.line), "sortText": format!("{rank:04}") }));
        }
        // (All of them: the editor narrows the list itself as more is typed.)
        json!({ "isIncomplete": !complete, "items": items })
    }

    /// The operand of an `#include` on a line, and where it is in it.
    fn include_operand(text: &str) -> Option<(&str, bool, usize, usize)> {
        let t = text.trim_start();
        let rest = t.strip_prefix('#')?.trim_start().strip_prefix("include")?;
        let rest = rest.strip_prefix("_next").unwrap_or(rest);
        let at = text.len() - rest.len() + (rest.len() - rest.trim_start().len());
        let close = match text[at..].chars().next()? {
            '"' => '"',
            '<' => '>',
            _ => return None,
        };
        let end = text[at + 1..].find(close)? + at + 1;
        Some((&text[at + 1..end], close == '"', utf16_at(text, at + 1), utf16_at(text, end)))
    }

    /// `textDocument/documentLink`: each `#include` to the file it means,
    /// where the index has one.
    fn document_links(&mut self, params: &Value) -> Value {
        let path = uri_to_path(params["textDocument"]["uri"].as_str().unwrap_or(""));
        let Some(file) = self.relative(&path) else { return json!([]) };
        let text = match self.open.get(&path) {
            Some(t) => t.text.clone(),
            None => String::from_utf8_lossy(&std::fs::read(&path).unwrap_or_default()).into_owned(),
        };
        let mut found = Vec::new();
        for (i, line) in text.lines().enumerate() {
            if let Some((operand, quoted, a, e)) = Self::include_operand(line) {
                found.push((i, (operand, quoted), a, e));
            }
        }
        let operands: Vec<_> = found.iter().map(|f| f.1).collect();
        let targets = self.session.includes_meant(&file, &file, &operands);
        let mut links = Vec::new();
        for ((line, _, a, e), files) in found.iter().zip(targets) {
            // A link can name only one target. Definition can show all
            // candidates when several compilations read the header differently.
            if let [target] = files.as_slice() {
                links.push(json!({ "range": { "start": { "line": line, "character": a }, "end": { "line": line, "character": e } },
                                   "target": path_to_uri(&self.root.join(target)) }));
            }
        }
        json!(links)
    }

    fn definition(&mut self, params: &Value) -> Value {
        // On an `#include`: the file it means.
        if let (Some(path), Some(line)) = (params["textDocument"]["uri"].as_str().map(uri_to_path), params["position"]["line"].as_u64()) {
            if let Some(file) = self.relative(&path) {
                let text = self.line_text(&file, line as u32 + 1);
                if let Some((operand, quoted, _, _)) = Self::include_operand(&text) {
                    let files = self.session.includes_meant(&file, &file, &[(operand, quoted)]).pop().unwrap_or_default();
                    let start = json!({ "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 0 } });
                    return json!(files.iter().map(|f| json!({ "uri": path_to_uri(&self.root.join(f)), "range": start })).collect::<Vec<_>>());
                }
            }
        }
        if let Some(h) = self.local_at(params) {
            return json!([self.exact_location(&h.file, h.line, h.column, &h.name)]);
        }
        let found = self.targets(params);
        // On the definition itself go back to the corresponding declaration.
        let on_def = self.token(params).is_some_and(|(file, _, _, offset, _)| {
            let g = self.g();
            found.iter().any(|&d| {
                let y = g.syms[d as usize];
                y.flags & flag::DECL == 0 && y.offset == offset && g.file_path(y.file) == file
            })
        });
        let found = self.prefer_role(found, on_def);
        json!(found.into_iter().take(LIMIT).map(|s| self.sym_location(s)).collect::<Vec<_>>())
    }

    /// The prototypes and other declarations, when there are any; else
    /// the definition.
    fn declaration(&mut self, params: &Value) -> Value {
        if let Some(h) = self.local_at(params) {
            return json!([self.exact_location(&h.file, h.line, h.column, &h.name)]);
        }
        let found = self.targets(params);
        let found = self.prefer_role(self.same_thing(&found), true);
        json!(found.into_iter().take(LIMIT).map(|s| self.sym_location(s)).collect::<Vec<_>>())
    }

    /// Where the type of what is under the cursor is defined: of a variable,
    /// a parameter or a member, its type; of a function, what it returns;
    /// of a type, itself.
    fn type_definition(&mut self, params: &Value) -> Value {
        let mut types: Vec<String> = Vec::new();
        if let Some(h) = self.local_at(params) {
            types.extend(h.type_name);
        } else {
            for s in self.targets(params) {
                let g = self.g();
                let sym = g.syms[s as usize];
                let path = g.file_path(sym.file).to_string();
                let def = s - g.files[sym.file as usize].sym_start;
                match sym.kind {
                    kind::STRUCT | kind::UNION | kind::ENUM | kind::TYPEDEF | kind::CLASS => types.push(g.sym_name(s).to_string()),
                    _ => {
                        let Some(f) = self.session.facts_of(&path) else { continue };
                        let named = if sym.kind == kind::FIELD {
                            f.records.iter().find_map(|r| r.defs.iter().position(|&d| d == def).map(|i| r.types[i]))
                        } else {
                            f.typed.iter().find(|t| t.0 == def).map(|t| t.1)
                        };
                        types.extend(named.filter(|&t| t != si_core::model::NONE).map(|t| f.name(t as usize).to_string()));
                    }
                }
            }
        }
        types.sort();
        types.dedup();
        let g = self.g();
        let is_type = |s: u32| matches!(g.syms[s as usize].kind, kind::STRUCT | kind::UNION | kind::ENUM | kind::TYPEDEF | kind::CLASS);
        let mut found: Vec<u32> = types.iter().flat_map(|t| g.find(t).iter().copied().filter(|&s| is_type(s))).collect();
        if found.iter().any(|&s| g.syms[s as usize].flags & flag::DECL == 0) {
            found.retain(|&s| g.syms[s as usize].flags & flag::DECL == 0);
        }
        json!(found.into_iter().take(LIMIT).map(|s| self.sym_location(s)).collect::<Vec<_>>())
    }

    /// What carries out what is under the cursor: of a prototype or a
    /// function, its definitions (of a virtual method, those of every class
    /// that has one); of a member or variable that holds functions, the
    /// functions stored in it.
    fn implementation(&mut self, params: &Value) -> Value {
        let targets = self.targets(params);
        let g = self.g();
        let mut found: Vec<u32> = Vec::new();
        let slots: Vec<u32> = targets.iter().copied().filter(|&s| matches!(g.syms[s as usize].kind, kind::FIELD | kind::GLOBAL)).collect();
        for b in self.session.stats.bind_sites.iter().filter(|b| slots.contains(&b[2])) {
            found.push(b[3]);
        }
        for &t in targets.iter().filter(|&&t| g.syms[t as usize].kind == kind::FUNCTION) {
            found.extend(g.find(g.sym_name(t)).iter().copied().filter(|&s| g.syms[s as usize].kind == kind::FUNCTION && g.syms[s as usize].flags & flag::DECL == 0));
        }
        found.sort_unstable();
        found.dedup();
        json!(found.into_iter().take(LIMIT).map(|s| self.sym_location(s)).collect::<Vec<_>>())
    }

    fn references(&mut self, params: &Value) -> Value {
        if let Some(h) = self.local_hit(params, true) {
            let declared = params["context"]["includeDeclaration"].as_bool().unwrap_or(true).then_some((h.line,h.column));
            return json!(declared.into_iter().chain(h.uses.iter().copied()).map(|(l,c)|
                self.exact_location(&h.file, l, c, &h.name)).collect::<Vec<_>>());
        }
        self.global_references(params, None)
    }

    fn global_references(&mut self, params: &Value, restrict: Option<&str>) -> Value {
        let targets = self.targets(params);
        let mut places = Vec::new();
        let mut declarations = Vec::new();
        for t in self.same_thing(&targets) {
            let g = self.g();
            let s = g.syms[t as usize];
            if params["context"]["includeDeclaration"].as_bool().unwrap_or(true)
                && restrict.is_none_or(|f| f == g.file_path(s.file)) {
                declarations.push(t);
            }
            // Inferred calls and stores are relationships, not spellings
            // of the target. Do not project them onto another token.
            for (e, column) in g.sites_to(t) {
                if e.kind() == refkind::BIND || column == si_core::model::NONE { continue; }
                let f = g.syms[e.other as usize].file;
                if restrict.is_none_or(|path| path == g.file_path(f)) {
                    places.push((f, e.line(), column, s.name));
                }
            }
        }
        for t in declarations {
            let s = self.g().syms[t as usize];
            let path = self.g().file_path(s.file).to_owned();
            let name = self.g().sym_name(t).to_owned();
            let (line, column) = self.source(&path).token_position(s.offset, &name).unwrap_or((s.line, si_core::model::NONE));
            places.push((s.file, line, column, s.name));
        }
        places.sort_unstable();
        places.dedup();
        let graph = self.session.graph.clone();
        json!(places.into_iter().take(LIMIT).map(|(file, line, column, name)| {
            self.site_location(graph.file_path(file), line, column, graph.name(name))
        }).collect::<Vec<_>>())
    }

    /// `si/counterpart`: the header of a source file, or the source of a
    /// header: the files of the same name with the other kind of suffix,
    /// those in the same folder first, then the nearest.
    fn counterpart(&mut self, params: &Value) -> Value {
        let path = uri_to_path(params["textDocument"]["uri"].as_str().unwrap_or(""));
        let Some(file) = self.relative(&path) else { return json!([]) };
        let (dir, base) = file.rsplit_once('/').unwrap_or(("", &file));
        let Some((stem, suffix)) = base.rsplit_once('.') else { return json!([]) };
        let headers = ["h", "hpp", "hh", "hxx", "inl"];
        let sources = ["c", "cpp", "cc", "cxx", "c++"];
        let want: &[&str] = if headers.contains(&suffix.to_ascii_lowercase().as_str()) { &sources } else { &headers };
        let g = self.g();
        let mut found: Vec<(usize, String)> = (0..g.files.len() as u32)
            .map(|f| g.file_path(f))
            .filter(|p| {
                let b = p.rsplit('/').next().unwrap_or(p);
                b.rsplit_once('.').is_some_and(|(s, x)| s.eq_ignore_ascii_case(stem) && want.contains(&x.to_ascii_lowercase().as_str()))
            })
            .map(|p| {
                let d = p.rsplit_once('/').map_or("", |x| x.0);
                let shared = d.split('/').zip(dir.split('/')).take_while(|(a, b)| a == b).count();
                (usize::MAX - if d == dir { usize::MAX } else { shared }, p.to_string())
            })
            .collect();
        found.sort();
        json!(found.into_iter().map(|(_, p)| path_to_uri(&self.root.join(p))).collect::<Vec<_>>())
    }

    /// `textDocument/documentHighlight`: in this file, where the name under
    /// the cursor means what it means there: each of its spellings on the
    /// lines the index has it on (the definition, the uses).
    fn document_highlight(&mut self, params: &Value) -> Value {
        let Some((file, _, _)) = self.at(params) else { return Value::Null };
        if let Some(h) = self.local_hit(params, true) {
            return json!(std::iter::once((h.line,h.column)).chain(h.uses.iter().copied()).map(|(l,c)|
                json!({"range": self.exact_location(&h.file, l, c, &h.name)["range"], "kind": 1})).collect::<Vec<_>>());
        }
        let refs = self.global_references(params, Some(&file));
        json!(refs.as_array().into_iter().flatten().map(|r| json!({ "range": r["range"], "kind": 1 })).collect::<Vec<_>>())
    }

    /// `si/references`: the references of the name under the cursor, by
    /// file, each with the text of its line: what a view lists needs no
    /// file opened in the editor, and comes from the index alone.
    fn grouped_references(&mut self, params: &Value) -> Value {
        let found = self.references(params);
        let mut groups: Vec<Value> = Vec::new();
        let mut total = 0;
        for loc in found.as_array().into_iter().flatten() {
            let uri = loc["uri"].as_str().unwrap_or("").to_string();
            let Some(file) = self.relative(&uri_to_path(&uri)) else { continue };
            let (line, character) = (loc["range"]["start"]["line"].as_u64().unwrap_or(0) as u32, loc["range"]["start"]["character"].as_u64().unwrap_or(0));
            let text = self.line_text(&file, line + 1).trim().to_string();
            let item = json!({ "line": line, "character": character, "text": text });
            match groups.last_mut().filter(|g| g["uri"] == uri.as_str()) {
                Some(g) => g["items"].as_array_mut().unwrap().push(item),
                None => groups.push(json!({ "file": file, "uri": uri, "items": [item] })),
            }
            total += 1;
        }
        json!({ "groups": groups, "total": total })
    }

    fn symbol_info(&mut self, sym: u32) -> Value {
        let (name, k, container) = {
            let g = self.g();
            let s = &g.syms[sym as usize];
            (display_name(g, sym), s.kind, g.file_path(s.file).to_string())
        };
        json!({ "name": name, "kind": symbol_kind(k), "location": self.sym_location(sym), "containerName": container })
    }

    fn document_symbols(&mut self, params: &Value) -> Value {
        let path = uri_to_path(params["textDocument"]["uri"].as_str().unwrap_or(""));
        let Some(file) = self.relative(&path) else { return json!([]) };
        let g = self.g();
        let Some(f) = g.file_id(&file) else { return json!([]) };
        // (An editor refuses the whole list over one symbol without a name.)
        let syms: Vec<u32> = g.file_syms(f).skip(1).filter(|&s| !g.sym_name(s).trim().is_empty()).collect();
        Value::Array(syms.into_iter().map(|s| self.symbol_info(s)).collect())
    }

    fn workspace_symbols(&mut self, params: &Value) -> Value {
        let query = params["query"].as_str().unwrap_or("");
        // Fragments in any order, initials, letters in order.
        let hidden = self.hidden();
        let syms: Vec<u32> = si_core::search::visible(self.g(), query, 200, &hidden).into_iter().map(|h| h.1).collect();
        json!(syms.into_iter().map(|s| self.symbol_info(s)).collect::<Vec<_>>())
    }

    fn hierarchy_item(&mut self, sym: u32) -> Value {
        let loc = self.sym_location(sym);
        let g = self.g();
        let s = &g.syms[sym as usize];
        json!({ "name": display_name(g, sym), "kind": symbol_kind(s.kind), "detail": g.file_path(s.file),
                "uri": loc["uri"], "range": loc["range"], "selectionRange": loc["range"],
                "data": { "file": g.file_path(s.file), "line": s.line, "name": g.sym_name(sym), "symbolId": g.symbol_id(sym), "declaration": s.flags & flag::DECL != 0 } })
    }

    /// The symbol a call hierarchy item stands for, found again after updates.
    fn item_symbol(&self, item: &Value) -> Option<u32> {
        let g = self.g();
        let (file, line, name) = (item["data"]["file"].as_str()?, item["data"]["line"].as_u64()?, item["data"]["name"].as_str()?);
        let all = g.find(name);
        let key = item["data"]["symbolId"].as_str();
        let decl = item["data"]["declaration"].as_bool();
        let here = |&&s: &&u32| {
            let y = g.syms[s as usize];
            g.file_path(y.file) == file && key.is_none_or(|k| g.symbol_id(s) == k)
                && decl.is_none_or(|d| d == (y.flags & flag::DECL != 0))
        };
        let mut matches = all.iter().filter(here);
        let first = matches.next().copied()?;
        if g.syms[first as usize].line as u64 == line || matches.clone().next().is_none() {
            return Some(first);
        }
        matches.find(|&&s| g.syms[s as usize].line as u64 == line).copied()
    }

    fn prepare_hierarchy(&mut self, params: &Value) -> Value {
        let callable: Vec<u32> = self
            .targets(params)
            .into_iter()
            .filter(|&s| matches!(self.g().syms[s as usize].kind, kind::FUNCTION | kind::MACRO))
            .collect();
        let pick = self.prefer_role(callable, false);
        json!(pick.into_iter().take(16).map(|s| self.hierarchy_item(s)).collect::<Vec<_>>())
    }

    /// Callers (`incoming`) or callees of an item, each with the lines the
    /// calls are on in the calling function's file.
    fn calls(&mut self, params: &Value, incoming: bool) -> Value {
        let Some(sym) = self.item_symbol(&params["item"]) else { return json!([]) };
        let hidden = self.hidden();
        let g = self.g();
        let edges = if incoming { si_core::callers_through_macros(g, sym) } else { si_core::callees_through_slots(g, sym) };
        let away = |s: u32| hidden[g.syms[s as usize].file as usize];
        let edges: Vec<_> = edges.into_iter().filter(|c| !away(c.caller) && !c.via.is_some_and(away)).collect();
        // other end -> lines of the calls, the first LIMIT of them (`printk`
        // in Linux has half a million)
        let mut by_other: Vec<(u32, Vec<(u32, u32, u32)>)> = Vec::new();
        let mut at: HashMap<u32, usize> = HashMap::new();
        for c in edges {
            if !matches!(g.syms[c.caller as usize].kind, kind::FUNCTION | kind::MACRO) {
                continue;
            }
            let site = (c.line, c.column, c.via.or(c.slot).unwrap_or(if incoming { sym } else { c.caller }));
            match at.get(&c.caller) {
                Some(&i) => by_other[i].1.push(site),
                None if by_other.len() < LIMIT => {
                    at.insert(c.caller, by_other.len());
                    by_other.push((c.caller, vec![site]));
                }
                None => {}
            }
        }
        let mut out = Vec::new();
        for (other, mut lines) in by_other {
            lines.sort_unstable();
            lines.dedup();
            let file = self.g().file_path(self.g().syms[if incoming { other } else { sym } as usize].file).to_owned();
            let graph = self.session.graph.clone();
            let ranges: Vec<Value> = lines.into_iter().map(|(l, c, target)| {
                self.site_location(&file, l, c, graph.sym_name(target))["range"].take()
            }).collect();
            let item = self.hierarchy_item(other);
            out.push(if incoming { json!({ "from": item, "fromRanges": ranges }) } else { json!({ "to": item, "fromRanges": ranges }) });
        }
        json!(out)
    }

    /// `si/search`: fuzzy symbol search with scores, for the search view
    /// (an editor filters `workspace/symbol` results again by its own rules).
    fn search(&mut self, params: &Value) -> Value {
        let limit = params["limit"].as_u64().unwrap_or(100).min(LIMIT as u64) as usize;
        let hidden = self.hidden();
        let hits = si_core::search::visible(self.g(), params["query"].as_str().unwrap_or(""), limit, &hidden);
        Value::Array(hits.into_iter().map(|(score, s)| { let mut v = self.entry(s); v["score"] = json!(score); v }).collect())
    }

    /// A symbol for the extension's own views.
    fn entry(&mut self, sym: u32) -> Value {
        let loc = self.sym_location(sym);
        let g = self.g();
        let s = &g.syms[sym as usize];
        json!({ "name": display_name(g, sym), "kind": kind::name(s.kind), "file": g.file_path(s.file), "line": s.line,
                "endLine": s.end_line, "declaration": s.flags & flag::DECL != 0, "uri": loc["uri"], "range": loc["range"],
                "data": { "file": g.file_path(s.file), "line": s.line, "name": g.sym_name(sym), "symbolId": g.symbol_id(sym), "declaration": s.flags & flag::DECL != 0 } })
    }

    /// `si/context`: what the name under the cursor is defined as.
    fn context(&mut self, params: &Value) -> Value {
        if let Some(h) = self.local_at(params) {
            let mut v = self.local_entry(&h);
            v["candidates"] = json!(1);
            return v;
        }
        let found = self.targets(params);
        let found = self.prefer_role(found, false);
        let all = found.len();
        match found.first() {
            Some(&s) => {
                let mut v = self.entry(s);
                v["candidates"] = json!(all);
                v
            }
            None => Value::Null,
        }
    }

    /// The `#if`s that decide whether what is on `lines` of `file` is
    /// compiled at all, as {line, text}, when every one of those lines is
    /// in a branch the conditions in force cannot tell about; nothing when
    /// one of them is compiled for certain.
    fn undecided_by(&mut self, file: &str, lines: &[u32]) -> Vec<Value> {
        let Some(facts) = self.session.facts_of(file) else { return Vec::new() };
        let mut deciding = Vec::new();
        for &line in lines {
            // The innermost branch around the line: the last to start.
            match facts.undecided.iter().rev().find(|&&(a, b, _, _)| a <= line && line <= b) {
                Some(&(_, _, directive, _)) => deciding.push(directive),
                None => return Vec::new(),
            }
        }
        deciding.sort_unstable();
        deciding.dedup();
        deciding.into_iter().map(|line| json!({ "line": line, "text": self.line_text(file, line).trim().to_string() })).collect()
    }

    /// `si/relation`: the callers or callees of the function under the
    /// cursor (or the function the cursor is in, or `item`), each saying how
    /// the call comes about: by name, through a macro, through a member or
    /// variable holding the function, through a pointer; certain or not.
    fn relation(&mut self, params: &Value) -> Value {
        let incoming = params["direction"].as_str() != Some("callees");
        // On a parameter or local variable: it is used by its function, on
        // these lines; from the function the tree goes on as for any other.
        if let Some(h) = (!params["item"].is_object()).then(|| self.local_hit(params, true)).flatten() {
            let root = self.local_entry(&h);
            let function = self.item_symbol(&json!({ "data": { "file": h.file, "line": h.function_line, "name": h.function } }));
            let mut entries = Vec::new();
            if let Some(sym) = function.filter(|_| incoming) {
                let mut v = self.entry(sym);
                v["lines"] = json!(h.uses.iter().map(|u|u.0).collect::<Vec<_>>());
                v["viaMacro"] = Value::Null;
                v["through"] = Value::Null;
                v["pointer"] = json!(false);
                v["certain"] = json!(true);
                entries.push(v);
            }
            return json!({ "root": root, "entries": entries });
        }
        let root = if params["item"].is_object() {
            self.item_symbol(&json!({ "data": params["item"] }))
        } else {
            let callable = |s: &Server, x: u32| matches!(s.g().syms[x as usize].kind, kind::FUNCTION | kind::MACRO);
            let mut under: Vec<u32> = self.targets(params).into_iter().filter(|&x| callable(self, x)).collect();
            under.sort_by_key(|&x| self.g().syms[x as usize].flags & flag::DECL != 0);
            // On a variable, a type, a member or a constant: who uses it is
            // its "called by"; a member or variable that holds functions
            // "calls" those.
            let found = self.targets(params);
            let other = {
                let g = self.g();
                let wanted = |&x: &u32| g.syms[x as usize].kind != kind::FILE && (incoming || !si_core::stored_in(g, x).is_empty());
                found.into_iter().find(wanted)
            };
            under.first().copied().or(other).or_else(|| {
                // Not on a function's name: the function the cursor is in.
                let file = self.relative(&uri_to_path(params["textDocument"]["uri"].as_str()?))?;
                let line = params["position"]["line"].as_u64()? as u32 + 1;
                let g = self.g();
                let f = g.file_id(&file)?;
                g.symbol_at(f, line).filter(|&x| g.syms[x as usize].kind == kind::FUNCTION)
            })
        };
        let Some(root) = root else { return json!({ "root": null, "entries": [] }) };
        let g = self.g();
        let root_kind = g.syms[root as usize].kind;
        let edges = match (incoming, root_kind) {
            (true, kind::FUNCTION) => si_core::callers_through_macros(g, root),
            // A macro is called, and (as a constant, say) just used.
            (true, kind::MACRO) => {
                let mut all = si_core::callers_through_macros(g, root);
                let known: std::collections::HashSet<_> = all.iter().map(|c| (c.caller, c.line, c.column)).collect();
                all.extend(si_core::users(g, root).into_iter().filter(|c| !known.contains(&(c.caller, c.line, c.column))));
                all
            }
            (true, _) => si_core::users(g, root),
            (false, kind::FUNCTION | kind::MACRO) => si_core::callees_through_slots(g, root),
            (false, _) => si_core::stored_in(g, root),
        };
        let callable_root = matches!(root_kind, kind::FUNCTION | kind::MACRO);
        // (Nor what is in a file no compilation reads, or comes through one.)
        let hidden = self.hidden();
        let g = self.g();
        let away = |s: u32| hidden[g.syms[s as usize].file as usize];
        let max_sites = params["siteLimit"].as_u64().map(|n| n.clamp(1, (LIMIT + 1) as u64) as usize);
        let index = (incoming && params["compileContext"] == true && max_sites.is_some_and(|n| edges.len() >= n))
            .then(|| self.compilation());
        let edges = edges.into_iter().filter(|c| !away(c.caller) && !c.via.is_some_and(away) && !c.slot.is_some_and(away));
        let mut preferred = 0;
        let mut extra_start = usize::MAX;
        let mut unique = std::collections::HashSet::new();
        // (other end, macro, member or variable, pointer) -> (lines, certain),
        // the first LIMIT of them
        let mut groups: Vec<((u32, Option<u32>, Option<u32>, bool), Vec<(u32, u32)>, bool)> = Vec::new();
        let mut at: HashMap<(u32, Option<u32>, Option<u32>, bool), usize> = HashMap::new();
        for (i, c) in edges.enumerate() {
            // A function is called from code; anything else may also be
            // mentioned by a type, or at the top of a file.
            if callable_root && !matches!(g.syms[c.caller as usize].kind, kind::FUNCTION | kind::MACRO | kind::GLOBAL) {
                continue;
            }
            let key = (c.caller, c.via.filter(|v| Some(*v) != c.slot), c.slot, c.pointer);
            if let Some(limit) = max_sites {
                if unique.len() >= limit {
                    if index.is_none() || preferred >= limit || i >= limit + 32768 { break; }
                    // A group can straddle the cut. Keep the first page
                    // exactly as it was (including sort order and certainty).
                    if extra_start == usize::MAX { extra_start = groups.len(); at.clear(); }
                }
                // Compiling the caller proves nothing about a macro's
                // expansion or what a pointer will hold at this site.
                // Keep those edges on the original page, without promotion.
                let active = c.via.is_none() && !c.indirect() &&
                    index.as_ref().is_some_and(|idx| idx.preferred(g, root, c.caller, c.ambiguous));
                if extra_start != usize::MAX && !active { continue; }
                if c.line == 0 || (params["excludeMacros"] == true && key.1.is_some()) ||
                   source_onsight::excluded(g, c.caller, params) || !unique.insert((key, c.line, c.column)) { continue; }
                if active { preferred += 1; }
            }
            match at.get(&key) {
                Some(&i) => {
                    groups[i].1.push((c.line, c.column));
                    groups[i].2 &= !c.ambiguous;
                }
                None if max_sites.is_some() || groups.len() < LIMIT => {
                    at.insert(key, groups.len());
                    groups.push((key, vec![(c.line, c.column)], !c.ambiguous));
                }
                None => {}
            }
        }
        let mut entries = Vec::new();
        for (i, ((other, via, slot, pointer), mut sites, certain)) in groups.into_iter().enumerate() {
            sites.sort_unstable();
            sites.dedup();
            sites.retain(|&(l, _)| l != 0);
            let lines: Vec<u32> = sites.iter().map(|&(l, _)| l).collect();
            let names = { let g = self.g(); (via.map(|m| g.sym_name(m).to_string()), slot.map(|m| g.sym_name(m).to_string())) };
            // The lines are in the caller's file.
            let site_file = { let g = self.g(); g.file_path(g.syms[if incoming { other } else { root } as usize].file).to_string() };
            let mut v = self.entry(other);
            v["onlyIf"] = json!(self.undecided_by(&site_file, &lines));
            v["lines"] = json!(lines);
            if params["sites"] == true {
                let target = names.0.clone().or_else(|| names.1.clone()).unwrap_or_else(||
                    self.g().sym_name(if incoming { root } else { other }).to_owned());
                let active = via.is_none() && slot.is_none() && !pointer &&
                    index.as_ref().is_some_and(|idx| idx.preferred(self.g(), root, other, !certain));
                v["sites"] = Value::Array(sites.iter().map(|&(l, c)| {
                    let mut site = self.site_location(&site_file, l, c, &target);
                    if active { site["compileContext"] = json!(if i >= extra_start { "extra" } else { "listed" }); }
                    site
                }).collect());
            }
            v["viaMacro"] = json!(names.0);
            v["through"] = json!(names.1);
            v["pointer"] = json!(pointer);
            v["certain"] = json!(certain);
            entries.push(v);
        }
        let mut answer = json!({ "root": self.entry(root) });
        answer["entries"] = Value::Array(entries);
        // Asked for: the callers the conditions in force leave out, which
        // the graph does not have (a `static` function's in its own file).
        if incoming && callable_root && params["excluded"] == true {
            let (name, file, own) = {
                let g = self.g();
                let y = &g.syms[root as usize];
                (g.sym_name(root).to_string(), g.file_path(y.file).to_string(), y.flags & (flag::STATIC | flag::HEADER) == flag::STATIC)
            };
            let rows = self.session.excluded_calls(&name, own.then_some(file.as_str()), LIMIT);
            let excluded: Vec<Value> = rows
                .into_iter()
                .map(|e| {
                    let loc = self.location(&e.file, e.caller_line.max(1), &e.caller);
                    let by: Vec<Value> = e.deciding.iter().map(|&l| json!({ "line": l, "text": self.line_text(&e.file, l).trim().to_string() })).collect();
                    json!({ "name": e.caller, "file": e.file, "line": e.caller_line, "uri": loc["uri"], "range": loc["range"], "lines": e.lines, "excludedBy": by })
                })
                .collect();
            answer["excluded"] = json!(excluded);
        }
        answer
    }

    /// `si/assignments`: where functions are stored in the member or
    /// variable under the cursor, or, on a function, where it is stored.
    /// Each is a place in the source: a line of an initializer or an
    /// assignment.
    fn assignments(&mut self, params: &Value) -> Value {
        let targets = self.targets(params);
        let g = self.g();
        let slot_like = |s: u32| matches!(g.syms[s as usize].kind, kind::FIELD | kind::GLOBAL);
        // On a member or variable: what is stored in it. Else on a function: where it is stored.
        let slots: Vec<u32> = targets.iter().copied().filter(|&s| slot_like(s)).collect();
        let functions: Vec<u32> = targets.iter().copied().filter(|&s| g.syms[s as usize].kind == kind::FUNCTION).collect();
        let by_slot = !slots.is_empty() && self.session.stats.bind_sites.iter().any(|b| slots.contains(&b[2]));
        let wanted: &[u32] = if by_slot { &slots } else { &functions };
        let mut sites: Vec<[u32; 4]> =
            self.session.stats.bind_sites.iter().filter(|b| wanted.contains(&b[if by_slot { 2 } else { 3 }])).copied().collect();
        sites.sort_unstable();
        sites.dedup();
        sites.truncate(LIMIT);
        let target = wanted.first().or(targets.first()).copied();
        let mut rows = Vec::new();
        for [file, line, slot, func] in sites {
            let (path, inside) = {
                let g = self.g();
                let inside = g.symbol_at(file, line).map(|s| g.sym_name(s).to_string());
                (g.file_path(file).to_string(), inside)
            };
            let at = { let g = self.g(); g.sym_name(func).to_string() };
            let place = self.location(&path, line, &at);
            rows.push(json!({ "member": self.entry(slot), "function": self.entry(func), "file": path, "line": line,
                              "uri": place["uri"], "range": place["range"], "inside": inside }));
        }
        json!({ "target": target.map(|t| self.entry(t)), "by": if by_slot { "member" } else { "function" }, "rows": rows })
    }

    /// `si/conditions`: the sets of conditions the project has and which is
    /// in force, what that one comes to macro by macro (and what says so),
    /// and the build configurations found in the tree that a set could
    /// follow.
    fn conditions(&self) -> Value {
        use si_core::cond;
        let (project, automatic) = cond::Project::load_told(&self.root);
        let effective = cond::effective(&project.current(), &self.root);
        let available: Vec<Value> = cond::discover(&self.root).into_iter().map(|(name, source)| json!({ "name": name, "source": source })).collect();
        let all = self.session.source_defines();
        let from_sources: Vec<Value> = all.iter().take(2000).map(|(name, value, files)| json!({ "name": name, "value": value, "files": files })).collect();
        json!({ "configurations": project.configurations, "active": project.active, "automatic": automatic, "available": available,
                "fromSources": from_sources, "fromSourcesTotal": all.len(), "files": self.session.files(),
                "sourceDefines": project.current().source_defines != Some(false),
                "effective": effective, "includePaths": cond::include_paths(&project.current(), &self.root),
                "headerDirs": self.session.header_dirs().iter().take(4000).map(|d| d.to_string_lossy().into_owned()).collect::<Vec<_>>(),
                "known": self.session.conditions_known() })
    }

    /// `si/scope`: which folders are indexed, and where that is written.
    fn scope(&self) -> Value {
        let s = self.session.scope();
        json!({ "include": s.include, "exclude": s.exclude,
                "config": si_core::scope::Scope::config_path(&self.root).to_string_lossy() })
    }

    fn synced(&mut self, up: si_core::session::Update) -> Value {
        trace(|| format!("  synced: {} added, {} removed, {} changed, {} parsed, {:.0} ms", up.added, up.removed, up.changed, up.extracted, up.extract_ms + up.link_ms));
        self.lines.clear();
        self.listing = [None, None];
        self.hidden = None;
        let mut v = self.scope();
        v["files"] = json!(self.session.files());
        v["symbols"] = json!(self.g().syms.len());
        v["added"] = json!(up.added);
        v["removed"] = json!(up.removed);
        v["changed"] = json!(up.changed);
        v["parsed"] = json!(up.extracted);
        v["limited"] = json!(self.session.stats.limited_expansions);
        v["skipped"] = json!(si_core::skipped_files());
        v["ms"] = json!(up.extract_ms + up.link_ms);
        self.publish(v, true)
    }

    /// Include both ends of old and new edges. A new caller of an
    /// existing symbol can affect a tab that has never seen its file.
    fn affected(&self, paths: &[PathBuf], names: &mut std::collections::BTreeSet<String>) -> bool {
        let g = self.g();
        for path in paths {
            let Some(rel) = self.relative(path) else { return true };
            if si_core::is_header(&rel) { return true; }
            let Some(file) = g.file_id(&rel) else { continue };
            for id in g.file_syms(file) {
                if matches!(g.syms[id as usize].kind, kind::MACRO | kind::TYPEDEF) { return true; }
                names.insert(g.sym_name(id).to_owned());
                for edge in g.refs_from(id).iter().chain(g.refs_to(id)) {
                    names.insert(g.sym_name(edge.other).to_owned());
                    if names.len() > 8192 { return true; }
                }
            }
        }
        false
    }

    fn update(&mut self, paths: Vec<PathBuf>) {
        let mut paths: Vec<_> = paths.iter().filter_map(|p| self.relative(p))
            .filter(|rel| self.session.scope().contains(rel))
            .map(|rel| self.root.join(rel)).collect();
        paths.sort_unstable();
        paths.dedup();
        if paths.is_empty() { return; }
        self.begin_update(paths);
    }

    fn finish_update(&mut self, session: Session, up: si_core::session::Update) {
        let paths = self.schedule.paths.take().expect("an update was running");
        let mut names = std::collections::BTreeSet::new();
        let broad = paths.len() > 128 || self.affected(&paths, &mut names);
        let inputs = up.added != 0 || up.removed != 0 || paths.iter().filter_map(|p| self.relative(p)).any(|rel| {
            let names = |f: &si_core::model::FileFacts| f.include_operands()
                .filter(|(n,_)| !si_core::is_source(n)).map(|(n,_)| n.to_owned()).collect::<Vec<_>>();
            self.session.facts_of(&rel).map(names) != session.facts_of(&rel).map(names)
        });
        self.session = session;
        trace(|| format!("  updated {} files: {} parsed, {:.0} ms", paths.len(), up.extracted, up.extract_ms + up.link_ms));
        self.lines.clear();
        self.listing = [None, None];
        self.hidden = None;
        let broad = broad || up.settled || up.settled_again || up.extracted > paths.len() || self.affected(&paths, &mut names);
        let mut result = json!({"skipped":si_core::skipped_files(),"files":self.session.files(),"symbols":self.g().syms.len(),"parsed":up.extracted,
            "limited":self.session.stats.limited_expansions,"changed":up.changed,"added":up.added,"removed":up.removed,"ms":up.extract_ms+up.link_ms});
        if !broad {
            result["uris"] = json!(paths.iter().map(|p| path_to_uri(p)).collect::<Vec<_>>());
            result["names"] = json!(names);
        }
        let result = self.publish(result, inputs);
        self.schedule.progress.finish();
        write_message(&mut std::io::stdout(), &json!({"jsonrpc":"2.0","method":"source-onsight/changed","params":result}));
    }

    /// `si/symbols`: a stretch of the whole project's symbols in name order
    /// (`offset`, `limit`), with how many there are. Prototypes are left to
    /// their definitions; a list this long is fetched as it is scrolled.
    fn symbols(&mut self, params: &Value) -> Value {
        // `order`: "name", or "kind" (functions together, then their
        // prototypes, macros, and so on, each kind by name).
        let by_kind = params["order"].as_str() == Some("kind");
        self.make_listing(by_kind);
        let all = self.listing[by_kind as usize].as_ref().unwrap();
        let offset = (params["offset"].as_u64().unwrap_or(0) as usize).min(all.len());
        let limit = params["limit"].as_u64().unwrap_or(200).min(2000) as usize;
        let g = self.g();
        let q = g.qualifier();
        let items: Vec<Value> = all[offset..(offset + limit).min(all.len())]
            .iter()
            .map(|&s| {
                let sym = &g.syms[s as usize];
                json!({ "name": q.name(g, s), "kind": kind::name(sym.kind), "declaration": sym.flags & flag::DECL != 0, "file": g.file_path(sym.file), "line": sym.line,
                    "data": { "file": g.file_path(sym.file), "line": sym.line, "name": g.sym_name(s), "symbolId": g.symbol_id(s), "declaration": sym.flags & flag::DECL != 0 } })
            })
            .collect();
        json!({ "total": all.len(), "offset": offset, "items": items })
    }

    /// Every symbol in name order, without regard to case (`by_kind`: each
    /// kind by name); made when first asked for.
    fn make_listing(&mut self, by_kind: bool) {
        if self.listing[by_kind as usize].is_none() {
            let hidden = self.hidden();
            let g = self.g();
            let mut all: Vec<u32> = (0..g.syms.len() as u32)
                .filter(|&s| g.syms[s as usize].kind != kind::FILE && !hidden[g.syms[s as usize].file as usize])
                .collect();
            let rank = |k: u8, flags: u8| match (k, flags & flag::DECL != 0) {
                (kind::FUNCTION, false) => 0,
                (kind::FUNCTION, true) => 1,
                (kind::MACRO, _) => 2,
                (kind::STRUCT, _) => 3,
                (kind::UNION, _) => 4,
                (kind::ENUM, _) => 5,
                (kind::ENUM_CONST, _) => 6,
                (kind::TYPEDEF, _) => 7,
                (kind::GLOBAL, false) => 8,
                (kind::GLOBAL, true) => 9,
                _ => 10,
            };
            // Without regard to case, as a person looks a name up; then by
            // the name itself and by place, so the order is always the same.
            all.sort_by_cached_key(|&s| {
                let sym = &g.syms[s as usize];
                (if by_kind { rank(sym.kind, sym.flags) } else { 0 }, g.sym_name(s).to_ascii_lowercase(), g.sym_name(s).to_string(), sym.flags & flag::DECL, sym.file, sym.line)
            });
            self.listing[by_kind as usize] = Some(all);
        }
    }

    /// `si/place`: where exactly the name of the symbol defined on `line`
    /// of `file` is written (a listing does not carry columns).
    fn place(&mut self, params: &Value) -> Value {
        if params["data"]["symbolId"].is_string() {
            return self.item_symbol(params).map_or(Value::Null, |id| self.sym_location(id));
        }
        let (file, line, name) =
            (params["file"].as_str().unwrap_or(""), params["line"].as_u64().unwrap_or(1) as u32, params["name"].as_str().unwrap_or(""));
        self.location(file, line, name)
    }

    /// The lines switched off by the conditions in force that a
    /// `textDocument` position is on, if it is on such a line: nothing
    /// there is compiled, so nothing is to be found from it.
    /// `si/inactive`: the lines of a file these conditions do not compile,
    /// as (first, last) from 1.
    fn inactive(&mut self, params: &Value) -> Value {
        let path = uri_to_path(params["textDocument"]["uri"].as_str().unwrap_or(""));
        let Some(file) = self.relative(&path) else { return json!([]) };
        json!(self.session.facts_of(&file).map_or(Vec::new(), |f| f.inactive.clone()))
    }

    fn inactive_at(&mut self, params: &Value) -> Option<(u32, u32)> {
        let file = self.relative(&uri_to_path(params["textDocument"]["uri"].as_str()?))?;
        let line = params["position"]["line"].as_u64()? as u32 + 1;
        self.session.facts_of(&file)?.inactive.iter().copied().find(|&(a, b)| a <= line && line <= b)
    }

    fn request(&mut self, method: &str, params: &Value) -> Option<Value> {
        // Do not answer a query in an excluded file with a same-named symbol
        // from the project, even when the client synchronizes the whole folder.
        if let Some(uri) = params["textDocument"]["uri"].as_str() {
            let rel = self.relative(&uri_to_path(uri));
            if !rel.is_some_and(|f| self.session.scope().contains(&f)) ||
                params["position"]["line"].as_u64().is_some_and(|n| n >= (u32::MAX - 4) as u64) {
                return Some(match method {
                    "source-onsight/resolve" | "source-onsight/related" | "source-onsight/localUses" | "source-onsight/fileSymbols" | "textDocument/references" | "si/locals" => json!([]),
                    _ => Value::Null,
                });
            }
            if matches!(method, "textDocument/rename" | "textDocument/prepareRename") &&
               (self.loading || !self.rename_ready(params)) {
                return Some(Value::Null);
            }
        }
        // Asked from a line the conditions switch off: what a name there
        // means is not what the same name means where it is compiled.
        let from_position = matches!(
            method,
            "textDocument/definition"
                | "textDocument/hover"
                | "textDocument/documentHighlight"
                | "textDocument/declaration"
                | "textDocument/typeDefinition"
                | "textDocument/implementation"
                | "textDocument/references"
                | "textDocument/prepareRename"
                | "textDocument/rename"
                | "textDocument/prepareCallHierarchy"
                | "source-onsight/resolve"
                | "si/context"
                | "si/relation"
                | "si/assignments"
                | "si/references"
        );
        if let Some((first, last)) = from_position.then(|| self.inactive_at(params)).flatten() {
            return Some(match method {
                "textDocument/references" => json!([]),
                "si/context" | "si/relation" | "si/assignments" | "si/references" => json!({ "inactive": [first, last] }),
                _ => Value::Null,
            });
        }
        Some(match method {
            "textDocument/definition" => self.definition(params),
            "textDocument/hover" => self.hover(params),
            "textDocument/signatureHelp" => self.signature_help(params),
            "textDocument/completion" => self.completion(params),
            "textDocument/declaration" => self.declaration(params),
            "textDocument/typeDefinition" => self.type_definition(params),
            "textDocument/implementation" => self.implementation(params),
            "textDocument/references" => self.references(params),
            "textDocument/documentSymbol" => self.document_symbols(params),
            "workspace/symbol" => self.workspace_symbols(params),
            "textDocument/prepareCallHierarchy" => self.prepare_hierarchy(params),
            "callHierarchy/incomingCalls" => self.calls(params, true),
            "callHierarchy/outgoingCalls" => self.calls(params, false),
            "source-onsight/resolve" => self.resolve_all(params),
            "source-onsight/contextSites" => self.context_sites(params),
            "source-onsight/related" => self.related(params),
            "source-onsight/referenceRoles" => {
                let sites = params["sites"].as_array()?;
                if sites.len() > LIMIT + 1 { return None; }
                Value::Array(sites.iter().map(|site| json!(self.reference_role(site))).collect())
            }
            "source-onsight/relatedBatch" | "source-onsight/relationBatch" => {
                let one = if method == "source-onsight/relatedBatch" { "source-onsight/related" } else { "si/relation" };
                let rows = params["requests"].as_array()?;
                if rows.len() > LIMIT { return None; }
                Value::Array(rows.iter().map(|p| self.request(one, p).unwrap_or(Value::Null)).collect())
            }
            "si/search" => self.search(params),
            "si/context" => self.context(params),
            "si/relation" => self.relation(params),
            "si/references" => self.grouped_references(params),
            "si/assignments" => self.assignments(params),
            "si/symbols" => self.symbols(params),
            "si/place" => self.place(params),
            "si/locals" => self.locals(params),
            "source-onsight/fileSymbols" => {
                let path = uri_to_path(params["textDocument"]["uri"].as_str().unwrap_or(""));
                let ids: Vec<_> = self.relative(&path).and_then(|p| self.g().file_id(&p))
                    .map(|f| self.g().file_syms(f).filter(|&i| self.g().syms[i as usize].kind != kind::FILE).collect())
                    .unwrap_or_default();
                Value::Array(ids.into_iter().map(|i| self.entry(i)).collect())
            }
            "source-onsight/localUses" => {
                let mut uses = Vec::new();
                if let Some(h) = self.local_hit(params, true) {
                    for (l, c) in h.uses {
                        if let Some(row) = self.reference_row(&h.file, l, c, &h.name, false) {
                            uses.push(row);
                        }
                    }
                }
                Value::Array(uses)
            }
            "si/inactive" => self.inactive(params),
            "si/counterpart" => self.counterpart(params),
            "textDocument/documentLink" => self.document_links(params),
            "textDocument/foldingRange" => self.folding_ranges(params),
            "textDocument/semanticTokens/full" => self.semantic_tokens(params),
            "textDocument/prepareRename" => self.prepare_rename(params),
            "textDocument/rename" => self.rename(params),
            "textDocument/inlayHint" => self.inlay_hints(params),
            "textDocument/codeAction" => self.code_actions(params),
            "textDocument/documentHighlight" => self.document_highlight(params),
            "si/conditions" => self.conditions(),
            "si/setConditions" => {
                // Not what it should be: say so, and keep what is saved.
                let project: si_core::cond::Project = match serde_json::from_value(params.clone()) {
                    Ok(p) => p,
                    Err(e) => return Some(json!({ "error": format!("the conditions are not as they should be: {e}") })),
                };
                match self.session.set_condition_project(&project) {
                    Ok(up) => {
                        let mut v = self.synced(up);
                        v["conditions"] = self.conditions();
                        v
                    }
                    Err(e) => json!({ "error": format!("could not save the conditions in {}: {e}", si_core::scope::Scope::config_path(&self.root).display()) }),
                }
            }
            "si/scope" => self.scope(),
            // A message of the Model Context Protocol, which the editor
            // serves to agents: answered from this index (see `crate::mcp`).
            "si/mcp" => {
                let answer = crate::mcp::message(params, Some(&self.root), |tool, args| crate::mcp::Tools::new(&self.root, &mut self.session).call(tool, args))
                    .unwrap_or(Value::Null);
                // Another configuration: what was worked out of the old one goes.
                if params["params"]["name"] == "switch_configuration" {
                    self.config_changed();
                }
                answer
            }
            "si/setScope" => {
                let list = |key: &str| -> Vec<String> {
                    params[key].as_array().into_iter().flatten().filter_map(|v| v.as_str()).map(str::to_string).collect()
                };
                let scope = si_core::scope::Scope { include: list("include"), exclude: list("exclude") };
                match self.session.set_scope(scope) {
                    Ok(up) => self.synced(up),
                    Err(e) => json!({ "error": format!("could not save {}: {e}", si_core::scope::Scope::config_path(&self.root).display()) }),
                }
            }
            "si/sync" => {
                if params.get("navigationDatabase").is_some() {
                    self.contexts = compilation::Contexts::new(&self.root, params);
                }
                if let Some(limit) = params["maxIndexFileSize"].as_u64() { si_core::set_file_limit(limit); }
                si_core::scope::configure_exclusions(params);
                let up = self.session.sync();
                self.synced(up)
            }
            "si/status" => self.tag(json!({ "skipped":si_core::skipped_files(), "files": self.session.files(), "symbols": self.g().syms.len(), "edges": self.g().edge_count(),
                                   "loaded": self.opened.0, "parsed": self.opened.1, "loading": self.loading, "limited": self.session.stats.limited_expansions,
                                   "cache": self.session.cache_dir().map(|d| d.to_string_lossy().into_owned()) }), true),
            "shutdown" => {
                // The graph as it is now, for the next start to begin with.
                // And whatever of a first index is not saved yet.
                if !self.loading {
                    while self.session.save_some(4096) {}
                    self.session.save_graph();
                }
                Value::Null
            }
            _ => return None,
        })
    }

    fn notification(&mut self, method: &str, params: &Value) {
        let document = params["textDocument"]["uri"].as_str().map(uri_to_path)
            .and_then(|p| self.relative(&p)).map(|rel| self.root.join(rel));
        let doc = || document.clone();
        if let Some(path) = doc() {
            if let Some(version) = params["textDocument"]["version"].as_i64() {
                if method == "textDocument/didChange" && self.schedule.docs.get(&path).is_some_and(|&v| v >= version) {
                    return;
                }
                self.schedule.docs.insert(path.clone(), version);
            }
            if method == "textDocument/didClose" {
                self.schedule.pending.remove(&path);
                self.schedule.dirty.remove(&path);
                self.schedule.docs.remove(&path);
                self.schedule.indexed.remove(&path);
            }
        }
        match method {
            "textDocument/didOpen" => {
                if let (Some(path), Some(text)) = (doc(), params["textDocument"]["text"].as_str()) {
                    let source = SourceText::new(text.to_owned());
                    if self.relative(&path).and_then(|r| self.session.facts_of(&r)).is_some_and(|f| source.matches(f)) {
                        self.schedule.record(&path);
                    } else {
                        self.schedule.indexed.remove(&path);
                        self.schedule.pending.insert(path.clone());
                    }
                    self.open.insert(path, source);
                }
            }
            "textDocument/didChange" => {
                // The editor batches index updates through source-onsight/buffers.
                if let (Some(path), Some(text)) = (doc(), params["contentChanges"].as_array().and_then(|c| c.last()).and_then(|c| c["text"].as_str())) {
                    self.schedule.pending.insert(path.clone());
                    self.schedule.dirty.insert(path.clone());
                    self.open.insert(path, SourceText::new(text.to_owned()));
                }
            }
            "textDocument/didClose" => {
                if let Some(path) = doc() {
                    self.open.remove(&path);
                    if self.session.buffer(path.clone(), None) && !self.loading {
                        self.update(vec![path]);
                    }
                }
            }
            "textDocument/didSave" => {
                if let Some(path) = doc() {
                    // On disk a BOM or another encoding can change the byte
                    // offsets of a saved buffer. Recheck the editor version
                    // against the new facts at the next read barrier.
                    if self.open.contains_key(&path) { self.schedule.pending.insert(path.clone()); }
                    self.schedule.dirty.remove(&path);
                    self.session.buffer(path.clone(), None);
                    self.update(vec![path]);
                }
            }
            "source-onsight/buffers" => {
                let mut paths = Vec::new();
                for item in params["changes"].as_array().into_iter().flatten() {
                    let Some(rel) = item["uri"].as_str().map(uri_to_path).and_then(|p| self.relative(&p)) else { continue };
                    let path = self.root.join(&rel);
                    if let Some(&version) = self.schedule.docs.get(&path) {
                        if item["version"].as_i64().is_some_and(|v| v < version) { continue; }
                    }
                    let text = if item["dirty"] == true && self.session.scope().contains(&rel) {
                        self.open.get(&path).map(|s| s.text.clone())
                    } else { None };
                    self.schedule.pending.remove(&path);
                    if text.is_some() { self.schedule.dirty.insert(path.clone()); }
                    else {
                        self.schedule.dirty.remove(&path);
                        if self.open.contains_key(&path) { self.schedule.pending.insert(path.clone()); }
                    }
                    if self.session.buffer(path.clone(), text) { paths.push(path); }
                    else if self.open.get(&path).is_some_and(|doc| self.session.facts_of(&rel).is_some_and(|f| doc.matches(f))) {
                        self.schedule.record(&path);
                    }
                }
                self.update(paths);
            }
            "workspace/didChangeWatchedFiles" => {
                let changes = params["changes"].as_array().into_iter().flatten();
                trace(|| format!("  {}", changes.clone().take(5).map(|c| format!("{} {}", c["type"], c["uri"].as_str().unwrap_or(""))).collect::<Vec<_>>().join(", ")));
                let paths = changes.filter_map(|c| c["uri"].as_str()).map(uri_to_path).collect();
                self.update(paths);
            }
            _ => {}
        }
    }
}

/// What the main loop waits for.
enum Event {
    Updated(Box<(Session, si_core::session::Update)>),
    WriterFailed(Box<dyn std::any::Any + Send>),
    Message(Value),
    /// The index, read or made.
    Preview(Box<Session>),
    Opened(Box<(Session, si_core::session::Update)>, Option<Value>),
    /// The editor is gone.
    Closed,
    /// An agent's message, from a `norn mcp` of this project, and where its
    /// answer goes (see `crate::share`).
    Agent(Value, std::sync::mpsc::Sender<Value>),
    /// The project is this server's to answer for: kept while it runs.
    Held(crate::share::Held),
}

/// Hold the project, for the agents' `norn mcp`s to be answered from this
/// index rather than make their own: one that holds it is asked to give
/// it up. Given up after a while if it does not (another editor's server).
fn hold(root: &Path, events: std::sync::mpsc::Sender<Event>) {
    use crate::share::{claim, Asked, Claim};
    let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while std::time::Instant::now() < end {
        match claim(root) {
            Ok(Claim::Held(held, listener, word)) => {
                let agents = events.clone();
                crate::share::serve(listener, word, move |asked| match asked {
                    Asked::Message(msg, tx) => agents.send(Event::Agent(msg, tx)).is_ok(),
                    // (Another editor's server: this one keeps it.)
                    Asked::Yield => true,
                });
                trace(|| "  holds the project for agents".into());
                let _ = events.send(Event::Held(held));
                return;
            }
            Ok(Claim::Taken(at)) => crate::share::ask_to_yield(&at),
            Ok(Claim::Busy) => {}
            Err(e) => {
                trace(|| format!("  cannot hold the project for agents: {e}"));
                return;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(300));
    }
}

/// `early` gives what the last session left to answer with at once (see
/// `Session::early`), `open` the index itself, which is read or made on a
/// thread of its own while requests are already answered.
pub fn run(
    root: Option<&Path>,
    early: impl Fn(&Path) -> Option<Session>,
    open: impl Fn(&Path, Option<u64>, bool, Option<&mut dyn FnMut(Session)>) -> (Session, si_core::session::Update) + Send + Sync + 'static,
) {
    let open = std::sync::Arc::new(open);
    let mut out = std::io::stdout();
    // A panic goes to the trace too, where it is looked for with the rest
    // (an editor keeps the server's stderr to itself).
    if std::env::var_os("NORN_TRACE").is_some() {
        let before = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let bt = std::backtrace::Backtrace::force_capture();
            trace(|| format!("PANIC {info}\n{bt}"));
            before(info);
        }));
    }
    let (events, inbox) = std::sync::mpsc::channel::<Event>();
    {
        let events = events.clone();
        std::thread::spawn(move || {
            let stdin = std::io::stdin();
            let mut input = stdin.lock();
            while let Some(msg) = read_message(&mut input) {
                if events.send(Event::Message(msg)).is_err() {
                    return;
                }
            }
            let _ = events.send(Event::Closed);
        });
    }
    let mut server: Option<Server> = None;
    // Agents' tool calls that wait for the index, and the project held for them.
    let mut agents_waiting: Vec<(Value, std::sync::mpsc::Sender<Value>)> = Vec::new();
    let mut _held: Option<crate::share::Held> = None;
    trace(|| format!("started at {} ms since 1970", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis())));
    let start_index = |at: PathBuf, have, allow_preview: bool, request: Option<Value>| {
        let (open, events) = (open.clone(), events.clone());
        std::thread::spawn(move || {
            let mut publish = |first| { let _ = events.send(Event::Preview(Box::new(first))); };
            let callback: Option<&mut dyn FnMut(Session)> = if allow_preview { Some(&mut publish) } else { None };
            let result = open(&at, have, request.is_some(), callback);
            let _ = events.send(Event::Opened(Box::new(result), request));
        });
    };
    let handle = |server: &mut Option<Server>, msg: Value, out: &mut std::io::Stdout| -> bool {
        let method = msg["method"].as_str().unwrap_or("").to_string();
        trace(|| format!("{method}{}", if server.as_ref().is_some_and(|s| s.loading && changes(&method)) { " (waits for the index)" } else { "" }));
        let (id, params) = (msg.get("id").cloned(), &msg["params"]);
        if method == "initialize" {
            let from_client = params["rootUri"].as_str().map(uri_to_path).or(params["rootPath"].as_str().map(PathBuf::from));
            let dir = root.map(Path::to_path_buf).or(from_client).unwrap_or_else(|| PathBuf::from("."));
            // The editor's word on a project with no configuration of its
            // own: follow the build's (the default), or none.
            if params["initializationOptions"]["followBuildConfig"].as_bool() == Some(false) {
                si_core::cond::follow_found(false);
            }
            si_core::set_file_limit(params["initializationOptions"]["maxIndexFileSize"].as_u64().unwrap_or(0));
            si_core::scope::configure_exclusions(&params["initializationOptions"]);
            // What was saved answers at once; the index follows.
            let session = early(&dir).unwrap_or_else(|| Session::empty(&dir));
            let have = session.early_digest();
            if params["initializationOptions"]["shareWithAgents"] == true {
                let (events, at) = (events.clone(), dir.clone());
                std::thread::spawn(move || hold(&at, events));
            }
            let schedule = scheduler::Schedule::new(events.clone());
            schedule.progress.build();
            start_index(dir.clone(), have, params["initializationOptions"]["fastPreview"] == true, None);
            let contexts = compilation::Contexts::new(&dir, &params["initializationOptions"]);
            *server = Some(Server { session, opened: (0, 0), root: dir, open: HashMap::new(), lines: HashMap::new(), listing: [None, None], hidden: None, contexts, alongside: params["initializationOptions"]["alongside"].as_bool().unwrap_or(false), loading: true, waiting: Vec::new(), schedule });
            let mut capabilities = json!({
                "textDocumentSync": { "openClose": true, "change": 1, "save": true },
                "definitionProvider": true, "declarationProvider": true, "typeDefinitionProvider": true, "implementationProvider": true, "referencesProvider": true,
                "documentSymbolProvider": true, "workspaceSymbolProvider": true, "callHierarchyProvider": true,
                "hoverProvider": true, "completionProvider": { "resolveProvider": false, "triggerCharacters": [".", ">", "\"", "<", "/"] },
                "signatureHelpProvider": { "triggerCharacters": ["(", ","], "retriggerCharacters": [")"] },
                "documentLinkProvider": { "resolveProvider": false }, "documentHighlightProvider": true,
                "codeActionProvider": { "codeActionKinds": ["quickfix"] },
            });
            // What the C/C++ extension gives itself, where it is: not twice.
            if !params["initializationOptions"]["alongside"].as_bool().unwrap_or(false) {
                capabilities["foldingRangeProvider"] = json!(true);
                capabilities["semanticTokensProvider"] = json!({ "legend": { "tokenTypes": more::TOKEN_TYPES, "tokenModifiers": more::TOKEN_MODIFIERS }, "full": true });
                capabilities["renameProvider"] = json!({ "prepareProvider": true });
                capabilities["inlayHintProvider"] = json!(true);
            }
            let result = json!({ "capabilities": capabilities, "serverInfo": { "name": "norn", "version": env!("CARGO_PKG_VERSION") } });
            write_message(out, &json!({ "jsonrpc": "2.0", "id": id, "result": result }));
            return true;
        }
        if method == "exit" {
            return false;
        }
        if let Some(s) = server {
            if method == "$/cancelRequest" {
                if let Some(at) = s.waiting.iter().position(|r| r.get("id").is_some_and(|id| id == &params["id"])) {
                    s.waiting.remove(at);
                    write_message(out, &json!({"jsonrpc":"2.0","id":params["id"],"error":{"code":-32800,"message":"Request cancelled"}}));
                }
                return true;
            }
            if s.defer(&method, params) {
                s.enqueue(msg);
                return true;
            }
        }
        match (server, id) {
            // (An agent's tool waits for the index, as with `norn mcp`.)
            (Some(s), _) if s.loading && (changes(&method) || method == "si/mcp" && params["method"] == "tools/call") => s.waiting.push(msg.clone()),
            (Some(s), Some(id)) if method == "source-onsight/rebuild" => {
                if s.loading {
                    write_message(out, &json!({ "jsonrpc":"2.0", "id":id, "error":{"code":-32002,"message":"Index already running"} }));
                } else {
                    s.loading = true;
                    s.schedule.progress.build();
                    start_index(s.root.clone(), None, false, Some(id));
                }
            }
            (Some(s), Some(id)) => {
                let incremental = !s.loading && (matches!(method.as_str(), "si/sync" | "si/setScope" | "si/setConditions")
                    || method == "si/mcp" && params["params"]["name"] == "switch_configuration");
                if incremental { s.schedule.progress.update(None); }
                let reply = match s.request(&method, params) {
                    Some(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                    None => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("{method} is not supported") } }),
                };
                if incremental { s.schedule.progress.finish(); }
                write_message(out, &reply);
            }
            (Some(s), None) => s.notification(&method, params),
            (None, Some(id)) => {
                let error = json!({ "code": -32002, "message": "not initialized" });
                write_message(out, &json!({ "jsonrpc": "2.0", "id": id, "error": error }));
            }
            (None, None) => {}
        }
        true
    };
    loop {
        // With nothing asked, what is not saved yet is, a little at a time.
        let saving = server.as_ref().is_some_and(|s| !s.loading && !s.schedule.busy() && s.session.unsaved());
        let event = if saving {
            match inbox.try_recv() {
                Ok(event) => event,
                Err(std::sync::mpsc::TryRecvError::Empty) => {
                    if let Some(s) = &mut server {
                        s.session.save_some(256);
                    }
                    continue;
                }
                Err(_) => break,
            }
        } else {
            match inbox.recv() {
                Ok(event) => event,
                Err(_) => break,
            }
        };
        // An agent's message, answered from this index.
        let answer = |s: &mut Server, msg: &Value| {
            let switching = !s.loading && msg["params"]["name"] == "switch_configuration";
            if switching { s.schedule.progress.update(None); }
            let answer = crate::mcp::message(msg, Some(&s.root), |tool, args| crate::mcp::Tools::new(&s.root, &mut s.session).call(tool, args)).unwrap_or(Value::Null);
            if msg["params"]["name"] == "switch_configuration" {
                s.config_changed();
            }
            if switching { s.schedule.progress.finish(); }
            answer
        };
        match event {
            Event::WriterFailed(panic) => std::panic::resume_unwind(panic),
            Event::Closed => break,
            Event::Held(held) => _held = Some(held),
            Event::Agent(msg, tx) => match &mut server {
                Some(s) if !(s.schedule.busy() || s.loading && msg["method"] == "tools/call") => {
                    let _ = tx.send(answer(s, &msg));
                }
                _ => agents_waiting.push((msg, tx)),
            },
            Event::Message(msg) => {
                if !handle(&mut server, msg, &mut out) {
                    break;
                }
            }
            Event::Updated(done) => {
                let Some(s) = &mut server else { continue };
                let (session, up) = *done;
                s.finish_update(session, up);
                for msg in std::mem::take(&mut s.waiting) {
                    handle(&mut server, msg, &mut out);
                }
                if let Some(s) = server.as_mut().filter(|s| !s.schedule.busy() && !s.loading) {
                    for (msg, tx) in agents_waiting.drain(..) {
                        let _ = tx.send(answer(s, &msg));
                    }
                }
            }
            Event::Preview(first) => {
                let Some(s) = &mut server else { continue };
                s.session = *first;
                s.lines.clear();
                s.listing = [None, None];
                s.hidden = None;
                let data = json!({"files":s.session.files(),"symbols":s.g().syms.len(),
                    "limited":s.session.stats.limited_expansions,"loading":true});
                let data = s.publish(data, true);
                write_message(&mut out, &json!({"jsonrpc":"2.0","method":"source-onsight/preview","params":data}));
            }
            Event::Opened(opened, request) => {
                let (mut session, up) = *opened;
                trace(|| format!("index ready: {} read from the save, {} parsed, graph {}", up.loaded, up.extracted, if up.graph_kept { "kept" } else { "read or linked" }));
                let Some(s) = &mut server else { continue };
                if up.graph_kept {
                    session.adopt(&mut s.session);
                }
                s.session = session;
                // (What stood in for it is gone: give its memory back.)
                si_core::trim_memory();
                s.opened = (up.loaded, up.extracted);
                s.loading = false;
                s.lines.clear();
                s.listing = [None, None];
                // (Made of the stand-in's files, if asked for while it stood.)
                s.hidden = None;
                s.schedule.indexed.clear();
                // Rebuild starts from disk. Reapply dirty buffers even for
                // clients that do not resubmit them on si/ready.
                s.schedule.pending.extend(s.schedule.dirty.iter().cloned());
                let paths = s.flush_pending();
                // Stop sampling the full build before restoring overlays.
                // A one-file draft must not replace the project's denominator.
                // si/ready below still waits for all drafts to be restored.
                s.schedule.progress.finish();
                if !paths.is_empty() { s.session.update(&paths); }
                let ready = json!({ "skipped":si_core::skipped_files(), "files": s.session.files(), "symbols": s.g().syms.len(), "edges": s.g().edge_count(), "loaded": up.loaded, "parsed": up.extracted,
                    "limited":s.session.stats.limited_expansions, "ms":up.extract_ms + up.link_ms });
                let ready = s.publish(ready, true);
                if let Some(id) = request {
                    write_message(&mut out, &json!({"jsonrpc":"2.0","id":id,"result":ready}));
                }
                write_message(&mut out, &json!({ "jsonrpc": "2.0", "method": "si/ready", "params": ready }));
                // What was asked of the index while there was none.
                for msg in std::mem::take(&mut s.waiting) {
                    handle(&mut server, msg, &mut out);
                }
                if let Some(s) = server.as_mut().filter(|s| !s.schedule.busy() && !s.loading) {
                    for (msg, tx) in agents_waiting.drain(..) {
                        let _ = tx.send(answer(s, &msg));
                    }
                }
            }
        }
    }
}
