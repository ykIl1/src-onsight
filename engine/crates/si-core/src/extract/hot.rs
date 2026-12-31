//! Reusable parse state for a small number of recently edited source files.
//! Tree edits are in bytes of the *masked* input. A cached function also
//! requires identical original bytes, including its complete declarator.

use super::*;
use std::collections::VecDeque;
use tree_sitter::{InputEdit, Tree};

const HOT_BYTES: usize = 10 << 20;
const HOT_FILES: usize = 3;

// Cap both the number of live trees and the sum of their input sizes. This
// cache is never cloned into reader snapshots or serialized to disk.
#[derive(Default)]
pub(crate) struct HotFiles {
    recent: VecDeque<Document>,
}

impl HotFiles {
    pub fn extract(&mut self, src: &[u8], sets: &MacroSets, previous: &FileFacts) -> FileFacts {
        let mut reader = Extractor::new();
        let path = &previous.path;
        let last = self.recent.iter().position(|d| d.path == *path).and_then(|i| self.recent.remove(i));
        if !(16 * 1024..=HOT_BYTES).contains(&src.len()) || crate::assembly::supports(path) {
            return reader.extract(path, src, sets);
        }
        while self.recent.len() >= HOT_FILES || self.recent.iter().map(|d| d.src.len()).sum::<usize>() + src.len() > HOT_BYTES {
            self.recent.pop_front();
        }
        let mut edit = Edit {
            previous,
            last: last.filter(|d| d.hash == previous.hash),
            next: None, changes: None,
        };
        let facts = reader.read(path, src, sets, &|_| None, Some(&mut edit)).0;
        if let Some(doc) = edit.next {
            self.recent.push_back(doc);
        }
        facts
    }
}

pub(super) struct Edit<'a> {
    previous: &'a FileFacts,
    last: Option<Document>,
    next: Option<Document>,
    changes: Option<Changes>,
}

struct Document {
    path: String,
    hash: u64,
    src: Vec<u8>,
    masked: Vec<u8>,
    tree: Tree,
    bodies: Bodies,
    #[cfg(test)]
    reused: usize,
    #[cfg(test)]
    comment: bool,
}

#[derive(Default)]
struct Bodies {
    functions: Vec<Function>,
    names: Vec<u32>,
    // These lists are sorted or compressed when extraction finishes.
    // Keep their original order for function-wise replay.
    refs: Vec<Ref>,
    uses: Vec<(u32, u32, u32)>,
    discards: Vec<(u32, u64, u64)>,
}

#[derive(Clone, Copy)]
struct Changes {
    start: usize,
    old_end: usize,
    new_end: usize,
}

impl Changes {
    fn between(old: &Document, new: &[u8], masked: &[u8]) -> Self {
        let common = old.src.len().min(new.len());
        let mut start = 0;
        while start < common && old.src[start] == new[start] && old.masked[start] == masked[start] {
            start += 1;
        }
        let (mut old_end, mut new_end) = (old.src.len(), new.len());
        while old_end > start && new_end > start
            && old.src[old_end - 1] == new[new_end - 1] && old.masked[old_end - 1] == masked[new_end - 1] {
            old_end -= 1;
            new_end -= 1;
        }
        Self { start, old_end, new_end }
    }

    fn input(self, old: &[u8], new: &[u8]) -> InputEdit {
        let point = |s: &[u8]| Point {
            row: s.iter().filter(|&&b| b == b'\n').count(),
            column: s.iter().rev().take_while(|&&b| b != b'\n').count(),
        };
        InputEdit {
            start_byte: self.start, old_end_byte: self.old_end, new_end_byte: self.new_end,
            start_position: point(&old[..self.start]), old_end_position: point(&old[..self.old_end]),
            new_end_position: point(&new[..self.new_end]),
        }
    }

    // Exclude both the raw edit (a renamed identifier can leave the tree
    // shape unchanged) and all syntax changes extending beyond it.
    fn before(self, node: Node<'_>, changed: &[Range]) -> Option<usize> {
        let range = node.byte_range();
        let at = changed.partition_point(|r| r.end_byte < range.start);
        if changed.get(at).is_some_and(|r| r.start_byte <= range.end) {
            return None;
        }
        if range.end <= self.start { Some(range.start) }
        else if range.start >= self.new_end { Some(range.start - self.new_end + self.old_end) }
        else { None }
    }
}

impl<'a> Edit<'a> {
    fn previous_tree(&mut self, src: &[u8], masked: &[u8], cpp: bool) -> Option<Changes> {
        let old = self.last.as_mut().filter(|_| cpp == self.previous.cpp())?;
        let changes = Changes::between(old, src, masked);
        old.tree.edit(&changes.input(&old.masked, masked));
        Some(changes)
    }

    pub(super) fn parse(&mut self, parser: &mut Parser, src: &[u8], masked: &[u8], cpp: bool) -> Option<Tree> {
        self.changes = self.previous_tree(src, masked, cpp);
        parser.parse(masked, self.last.as_ref().filter(|_| self.changes.is_some()).map(|d| &d.tree))
    }

    pub(super) fn walk<'w>(&mut self, w: &mut Walk<'w>, tree: Tree) where 'a: 'w {
        let root = tree.root_node();
        let old = self.last.take().filter(|_| self.previous.cpp() == w.cpp);
        let mut next = Bodies::default();
        let changes = self.changes;
        let changed: Vec<Range> = old.as_ref().map_or_else(Vec::new, |d| d.tree.changed_ranges(&tree).collect());
        let can_reuse = self.previous.discards_asked.iter().all(|&(n, d, p)| {
            let name = self.previous.name(n as usize).as_bytes();
            w.sets.discards(name) == d && w.sets.pasted(name) == p
        });
        let mut hits = 0;
        let comment = !w.cpp && can_reuse && self.previous.has_error == root.has_error()
            && old.as_ref().zip(changes).is_some_and(|(d, change)| trailing_comment(&d.src, w.orig, change.start, root, &changed));
        if comment {
            let mut saved = self.previous.clone();
            saved.lex_key = w.out.lex_key;
            saved.hash = w.out.hash;
            saved.bytes = w.out.bytes;
            saved.mask_ns = w.out.mask_ns;
            w.out = saved;
            w.next_event = None;
            next = old.unwrap().bodies;
        } else if !root.has_error() && w.namespaces.is_empty() && w.suites.is_empty()
            && std::str::from_utf8(w.src).is_ok() {
            let mut ids = vec![NONE; self.previous.n_names()];
            if w.visit(root) {
                let mut cursor = root.walk();
                for n in root.children(&mut cursor) {
                    if n.kind_id() != w.ids.function_definition {
                        w.subtree(n);
                        continue;
                    }
                    w.flush_events(n.start_byte());
                    w.leave_scope(n.start_byte());
                    // Masked-out calls and inline directives are walked
                    // in source order. Do not splice their contexts.
                    let body = n.child_by_field_id(w.ids.f_body);
                    if w.scope.is_some() || w.next_event.is_some_and(|e| e.pos() < n.end_byte())
                        || body.is_none_or(|b| b.kind() != "compound_statement" || b.end_byte() != n.end_byte())
                        || w.src[n.byte_range()] != w.orig[n.byte_range()] || w.src[n.byte_range()].contains(&b'#')
                        || w.out.cxx().dependent_body || !w.classes.is_empty() {
                        w.subtree(n);
                        continue;
                    }
                    let start = Mark::at(&w.out, next.names.len());
                    let extras = unsupported(&w.out);
                    w.tracing = true;
                    w.uses_file_binding = false;
                    let reused = old.as_ref().zip(changes).filter(|_| can_reuse).is_some_and(|(d, change)| {
                        let Some(pos) = change.before(n, &changed) else { return false };
                        let index = &d.bodies.functions;
                        let Ok(i) = index.binary_search_by_key(&pos, |f| f.pos) else { return false };
                        let f = &index[i];
                        if f.len != n.end_byte() - n.start_byte() || f.column != n.start_position().column {
                            return false;
                        }
                        f.replay(w, self.previous, &d.bodies, &mut ids, n);
                        true
                    });
                    if reused {
                        hits += 1;
                    } else {
                        w.subtree(n);
                        w.leave_scope(n.end_byte());
                    }
                    w.tracing = false;
                    if !w.uses_file_binding && w.scope.is_none() && unsupported(&w.out) == extras && w.out.defs.len() == start.def + 1
                        && w.out.defs[start.def].kind == kind::FUNCTION && w.out.defs[start.def].offset != NONE
                        && !w.out.cxx().dependent_body {
                        next.names.append(&mut w.trace);
                        let end = Mark::at(&w.out, next.names.len());
                        next.functions.push(Function { pos: n.start_byte(), len: n.end_byte() - n.start_byte(),
                            column: n.start_position().column, start, end });
                    }
                    w.trace.clear();
                }
            }
            if !next.functions.is_empty() {
                next.discards.clone_from(&w.out.discards_asked);
                next.refs.extend(w.out.refs.iter());
                next.uses.clone_from(&w.out.local_uses);
            }
        } else {
            w.subtree(root);
        }
        if std::env::var_os("SI_UPDATE_PROFILE").is_some() {
            eprintln!("incremental  {}: previous tree {}, trailing comment {comment}, {hits}/{} functions reused",
                self.previous.path, changes.is_some(), next.functions.len());
        }
        self.next = Some(Document {
            path: w.out.path.clone(), hash: w.out.hash, src: w.orig.to_vec(), masked: w.src.to_vec(), tree, bodies: next,
            #[cfg(test)]
            reused: hits,
            #[cfg(test)]
            comment,
        });
    }
}

// Reuse even an error-tolerant tree's facts for a change wholly inside an
// existing standalone final comment. Nothing can follow the comment and
// neither line numbers nor preprocessing events can have moved.
fn trailing_comment(old: &[u8], src: &[u8], common: usize, root: Node<'_>, changed: &[Range]) -> bool {
    fn line(s: &[u8]) -> Option<usize> {
        let tail = s.strip_suffix(b"\n")?;
        let row = tail.rsplit(|&b| b == b'\n').next()?;
        let text = row.strip_prefix(b"/*")?.strip_suffix(b"*/")?;
        text.iter().all(|&b| b.is_ascii_alphanumeric() || b == b' ').then_some(tail.len() - row.len())
    }
    let Some(start) = line(src) else { return false };
    if line(old) != Some(start) || common < start || changed.iter().any(|r| r.start_byte < start) {
        return false;
    }
    root.named_child_count().checked_sub(1).and_then(|i| root.named_child(i))
        .is_some_and(|last| last.kind() == "comment" && last.start_byte() == start)
}

// Capturing only these independent tables avoids copying records,
// complex C++ ownership or conditional references without context.
// All of these collections only grow during extraction.
fn unsupported(f: &FileFacts) -> usize {
    let c = f.cxx();
    f.records.len() + f.aliases.len() + f.macros.len() + f.sites.len() + f.inits.len()
        + f.field_types.len() + c.owners.len() + c.bases.len() + c.ref_quals.len() + c.operator_params.len()
        + c.constructs.len() + c.nested.len() + c.explicit.len() + c.copies.len() + c.forwards.len()
        + c.elems.len() + c.keys.len() + c.targs.len() + c.param_bases.len()
}

struct Function {
    pos: usize,
    len: usize,
    column: usize,
    start: Mark,
    end: Mark,
}

struct Mark {
    def: usize, locals: usize, uses: usize, names: usize, refs: usize, discards: usize, passes: usize, typed: usize,
    hints: usize, path: usize, ref_hints: usize, operators: usize, binds: usize, param_calls: usize, indirect: u32,
    arity: usize, signatures: usize, args: usize, params: usize, builtin_params: usize, builtin_args: usize, arg_types: usize,
}

impl Mark {
    fn at(f: &FileFacts, names: usize) -> Self {
        let c = f.cxx();
        Self {
            def: f.defs.len(), locals: f.locals.len(), uses: f.local_uses.len(), names, refs: f.refs.len(),
            discards: f.discards_asked.len(), passes: f.arg_passes.len(), typed: f.typed.len(),
            hints: f.hints.len(), path: f.hint_path.len(), ref_hints: f.ref_hints.len(), operators: c.operators.len(),
            binds: f.binds.len(), param_calls: f.param_calls.len(), indirect: f.indirect_calls,
            arity: c.arity.len(), signatures: c.signatures.len(), args: c.args.len(), params: c.params.len(),
            builtin_params: c.builtin_params.len(), builtin_args: c.builtin_args.len(), arg_types: c.arg_types.len(),
        }
    }
}

// An identifier emitted by intern_str lives in a separate namespace from
// source tokens. Replay interning in encounter order so a changed earlier
// function can add, remove or rename any symbols without shifting meaning.
pub(super) const MADE: u32 = 1 << 31;

impl Function {
    fn replay<'a>(&self, w: &mut Walk<'a>, old: &'a FileFacts, bodies: &Bodies, ids: &mut [u32], n: Node<'_>) {
        let (a, b) = (&self.start, &self.end);
        for &key in &bodies.names[a.names..b.names] {
            let id = (key & !MADE) as usize;
            let text = old.name(id);
            ids[id] = if key & MADE != 0 { w.intern_str(text) } else { w.intern(text.as_bytes()) };
        }
        let name = |id: u32| if id == NONE { NONE } else { ids[id as usize] };
        let previous = old.defs[a.def];
        let line = |l: u32| l - previous.line + n.start_position().row as u32 + 1;
        let local = w.out.locals.len() as u32;
        let def = w.out.defs.len() as u32;
        let first = w.out.refs.len() as u32;
        let reference = |r: u32| first + (r - a.refs as u32);
        let start = w.out.hints.len() as u32;
        let hint = |h: u32| if h == NONE { NONE } else { start + (h - a.hints as u32) };
        let path = w.out.hint_path.len() as u32;
        w.out.defs.push(Def {
            offset: n.start_byte() as u32 + (previous.offset - self.pos as u32),
            name: name(previous.name),
            line: line(previous.line),
            end_line: line(previous.end_line),
            flags: previous.flags & !flag::CONDITIONAL,
            ..previous
        });
        w.out.locals.extend(old.locals[a.locals..b.locals].iter().map(|p| crate::model::Local {
            name: name(p.name), scope: def, type_name: name(p.type_name), line: line(p.line), end_line: line(p.end_line), ..*p
        }));
        w.out.local_uses.extend(bodies.uses[a.uses..b.uses].iter().map(|&(id, l, col)| (local + (id - a.locals as u32), line(l), col)));
        // Accesses are keyed by byte offset in the original source. A reused
        // function has identical bytes but may have moved across the file.
        let from = self.pos as u32;
        let to = (self.pos + self.len) as u32;
        let shift = |pos: u32| n.start_byte() as u32 + (pos - from);
        let append = |src: &[u32], out: &mut Vec<u32>| {
            let start = src.partition_point(|&pos| pos < from);
            out.extend(src[start..].iter().copied().take_while(|&pos| pos < to).map(shift));
        };
        let accesses = &mut *w.out.accesses;
        append(&old.accesses.reads, &mut accesses.reads);
        append(&old.accesses.writes, &mut accesses.writes);
        append(&old.accesses.addresses, &mut accesses.addresses);
        let members = &old.accesses.members;
        let i = members.partition_point(|m| m.0 < from);
        accesses.members.extend(members[i..].iter().take_while(|m| m.0 < to)
            .map(|&(receiver, field, arrow)| (shift(receiver), shift(field), arrow)));
        for r in &bodies.refs[a.refs..b.refs] {
            w.out.refs.push(Ref { name: name(r.name), line: line(r.line), scope: def, ..*r });
        }
        w.out.discards_asked.extend(bodies.discards[a.discards..b.discards].iter().map(|&(id, d, p)| (name(id), d, p)));
        w.out.arg_passes.extend(old.arg_passes[a.passes..b.passes].iter().map(|p| ArgPass {
            callee: name(p.callee), index: p.index, func: name(p.func),
        }));
        w.out.typed.extend(old.typed[a.typed..b.typed].iter().map(|&(_, ty)| (def, name(ty))));
        w.out.hints.extend(old.hints[a.hints..b.hints].iter().map(|h| MemberHint {
            root: name(h.root), path: path + (h.path - a.path as u32), ..*h
        }));
        w.out.hint_path.extend(old.hint_path[a.path..b.path].iter().map(|&id| name(id)));
        w.out.ref_hints.extend(old.ref_hints[a.ref_hints..b.ref_hints].iter().map(|&(r, h)| (reference(r), hint(h))));
        w.out.binds.extend(old.binds[a.binds..b.binds].iter().map(|v| Bind {
            scope: def, object: name(v.object), slot: name(v.slot), func: name(v.func), line: line(v.line), hint: hint(v.hint), ..*v
        }));
        w.out.param_calls.extend(old.param_calls[a.param_calls..b.param_calls].iter().map(|v| ParamCall {
            scope: def, line: line(v.line), ..*v
        }));
        w.out.indirect_calls += b.indirect - a.indirect;
        if w.cpp {
            let (src, dst) = (old.cxx(), w.out.cxx_mut());
            dst.operators.extend(src.operators[a.operators..b.operators].iter().map(|&(r, l, h, binary)| (reference(r), hint(l), hint(h), binary)));
            dst.arity.extend(src.arity[a.arity..b.arity].iter().map(|&(_, l, h)| (def, l, h)));
            dst.signatures.extend(src.signatures[a.signatures..b.signatures].iter().map(|&(_, sig)| (def, name(sig))));
            dst.params.extend(src.params[a.params..b.params].iter().map(|&(_, i, t)| (def, i, name(t))));
            dst.builtin_params.extend(src.builtin_params[a.builtin_params..b.builtin_params].iter().map(|&(_, i, t)| (def, i, t)));
            dst.args.extend(src.args[a.args..b.args].iter().map(|&(r, i)| (reference(r), i)));
            dst.builtin_args.extend(src.builtin_args[a.builtin_args..b.builtin_args].iter().map(|&(r, i, t)| (reference(r), i, t)));
            dst.arg_types.extend(src.arg_types[a.arg_types..b.arg_types].iter().map(|&(r, i, t)| (reference(r), i, name(t))));
            w.method_class = NONE;
            w.returns_object = NONE;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn same(mut incremental: FileFacts, mut full: FileFacts) {
        for facts in [&mut incremental, &mut full] {
            facts.mask_ns = 0;
            facts.parse_ns = 0;
            facts.walk_ns = 0;
        }
        let a = bincode::serialize(&incremental).unwrap();
        let b = bincode::serialize(&full).unwrap();
        assert!(a == b, "first different byte {:?} of {} and {}", a.iter().zip(&b).position(|(a, b)| a != b), a.len(), b.len());
    }

    #[test]
    fn comparisons_follow_edits_to_file_scope_bindings() {
        let mut ex = Extractor::new();
        let mut hot = HotFiles::default();
        let sets = MacroSets::default();
        let src = "int i, j, x, y;\nvoid f(){ if(i<j && x>(y)++){} if(i < j && x > (y)++){} }";
        let mut prev = ex.extract("compare.cpp", src.as_bytes(), &sets);
        for text in [src.to_string(), src.replace("int i,", "int k,"), src.to_string()] {
            let got = hot.extract(text.as_bytes(), &sets, &prev);
            let expected = if text == src { "write" } else { "read" };
            for (pos, _) in text.match_indices("y)") {
                assert_eq!(got.accesses.role(pos as u32), Some(expected));
            }
            same(got.clone(), ex.extract("compare.cpp", text.as_bytes(), &sets));
            prev = got;
        }
    }

    #[test]
    fn incremental_replay_preserves_offsets_names_and_binding_ids() {
        for path in ["edit.c", "edit.cpp"] {
            let sets = MacroSets::default();
            let mut ex = Extractor::new();
            let mut hot = HotFiles::default();
            let src: String = (0..420).map(|i| format!(
                "int fn{i}(int x) {{\n int y = calc(x) + x;\n return x + y + name{i};\n}}\n"
            )).collect();
            let mut previous = ex.extract(path, src.as_bytes(), &sets);
            for (i, text) in [
                src.replacen("calc", "next", 1),
                // Same shape, different identifier.
                src.replacen("calc", "last", 1),
                // Shift all following bytes, lines, references and scope IDs.
                format!("int first(int p) {{ int q = p; return q; }}\n\n{src}"),
                src.replacen("int fn3", "\n\nint fn3", 1),
                src.replace("name399", "replacement_name"),
                src.replace("int fn415", "void bad( { int fn415"),
                src.clone(),
                src.replacen("name0", "0", 1),
            ].into_iter().enumerate() {
                let fresh = ex.extract(path, text.as_bytes(), &sets);
                let got = hot.extract(text.as_bytes(), &sets, &previous);
                same(got.clone(), fresh);
                if matches!(i, 1..=4 | 7) {
                    // Edit 4 simultaneously removes two lines by fn3 and
                    // changes fn399. The entire range must be revisited.
                    let minimum = if i == 4 { 20 } else { 400 };
                    let reused = hot.recent.back().unwrap().reused;
                    assert!(reused >= minimum, "{path} edit {i} reused only {reused} functions");
                }
                previous = got;
            }
        }
    }

    #[test]
    fn shifted_callbacks_scopes_and_overloads_remain_identical_to_fresh_extraction() {
        let sets = MacroSets::default();
        let mut ex = Extractor::new();
        for path in ["dispatch.c", "dispatch.cpp"] {
            let mut hot = HotFiles::default();
            let bodies: String = (0..108).map(|i| format!(
                "static int\ncall{i}(struct Ops *obj, int x, int (*callback)(int)) {{\n\
                  int (*indirect)(int) = obj->nested.run;\n\
                  obj->nested.run = other;\n\
                  {{ double x = 1.25; select_type(x); }}\n\
                  select_type(x); notify(callback); notify(other);\n\
                  return callback(x) + indirect(x);\n}}\n"
            )).collect();
            let mut previous = ex.extract(path, bodies.as_bytes(), &sets);
            for prefix in [
                "int start(int x) { return x; }\n",
                "int start(int x) { return x + 1; }\n",
                "int a(void) { return first(); }\nint b(void) { return second(); }\n",
                "#define ENABLED 1\n#if ENABLED\nint a(void) { return first(); }\n#endif\n",
                "#define ENABLED 1\n#if ENABLED\nint a(void) { return second(); }\n#endif\n",
                "",
            ] {
                let text = format!("{prefix}{bodies}");
                let full = ex.extract(path, text.as_bytes(), &sets);
                let incremental = hot.extract(text.as_bytes(), &sets, &previous);
                same(incremental.clone(), full);
                if prefix.is_empty() {
                    assert!(hot.recent.back().unwrap().reused >= 100, "{path}");
                }
                previous = incremental;
            }
        }
    }

    #[test]
    fn trailing_comment_reuse_is_limited_to_an_existing_final_comment() {
        let mut ex = Extractor::new();
        let mut hot = HotFiles::default();
        let sets = MacroSets::default();
        let path = "generated.c";
        let src = "int f(void) { return 1; }\n".repeat(680);
        let mut previous = ex.extract(path, src.as_bytes(), &sets);
        for (suffix, comment) in [
            ("/* v1 */\n", false),
            ("/* v2 updated */\n", true),
            ("/* v2 */ int changed; /* trailing */\n", false),
            ("/* v3 */\n", false),
            ("/* v4 */\n", true),
        ] {
            let text = format!("{src}{suffix}");
            let fresh = ex.extract(path, text.as_bytes(), &sets);
            let got = hot.extract(text.as_bytes(), &sets, &previous);
            same(got.clone(), fresh);
            assert_eq!(hot.recent.back().unwrap().comment, comment, "{suffix}");
            previous = got;
        }
    }
}
