//! Native graph queries for the Source Onsight panes. Requests carry source coordinates
//! or Norn's persistent symbol identity, never a graph ID across rebuilds.
use super::*;
use si_core::model::{Accesses, Shared, NONE};

// Filter in the engine, before the extra row used to signal truncation.
pub(super) fn excluded(g: &Graph, id: u32, p: &Value) -> bool {
    let s = g.syms[id as usize];
    if p["excludeMacros"] == true && s.kind == kind::MACRO { return true; }
    let Some(names) = p["excludedSymbols"].as_array().filter(|a| !a.is_empty()) else { return false };
    let name = if s.kind == kind::FILE {
        g.file_path(s.file).rsplit('/').next().unwrap_or("").to_owned()
    } else { display_name(g, id) };
    names.iter().any(|n| n.as_str() == Some(&name))
}

fn identifier(text: &str) -> &str {
    text.split(|ch: char| !ch.is_alphanumeric() && ch != '_' && ch != '$').next().unwrap_or("")
}

impl Server {
    // Never combine positions from the index with a newer editor buffer.
    // Both the source hash and the line index are cached per text version.
    fn accesses(&mut self, file: &str) -> Option<(&SourceText, Shared<Accesses>)> {
        let facts = self.session.facts_of(file)?;
        let (hash, accesses) = (facts.hash, facts.accesses.clone());
        let source = self.source(file);
        (source.hash() == hash).then_some((source, accesses))
    }

    // clangd can resolve a use that is not linked in this configuration.
    // Only accept an exact UTF-16 range of a parsed identifier.
    pub(super) fn reference_role(&mut self, site: &Value) -> Option<&'static str> {
        let file = self.relative(&uri_to_path(site["uri"].as_str()?))?;
        let range = &site["range"];
        let (start, end) = (&range["start"], &range["end"]);
        if start["line"] != end["line"] { return None; }
        let line = usize::try_from(start["line"].as_u64()?).ok()?;
        let col = usize::try_from(start["character"].as_u64()?).ok()?;
        let (source, accesses) = self.accesses(&file)?;
        let base = *source.starts().get(line)?;
        let text = source.line(line);
        let byte = source.byte_column(line, col);
        let role = accesses.role(u32::try_from(base + byte).ok()?)?;
        let word = identifier(text.get(byte..)?);
        if word.is_empty() || source.utf16_column(line, byte) != col
            || col + word.encode_utf16().count() != end["character"].as_u64()? as usize { return None; }
        Some(role)
    }

    pub(super) fn reference_row(&mut self, file: &str, line: u32, col: u32, name: &str, members: bool) -> Option<Value> {
        let access = if col == NONE || line == 0 { None } else {
            self.accesses(file).and_then(|(source, accesses)| {
                let base = *source.starts().get(line as usize - 1)?;
                let pos = u32::try_from(base + col as usize).ok()?;
                if identifier(source.line(line as usize - 1).get(col as usize..)?) != name { return None; }
                Some((pos, accesses))
            })
        };
        let member = if members {
            let (pos, accesses) = access.as_ref()?;
            let (field, operator) = accesses.member(*pos)?;
            let source = self.source(file);
            let word = identifier(source.text.get(field as usize..)?).to_owned();
            if word.is_empty() { return None; }
            let (l, c) = source.token_position(field, &word)?;
            Some(json!({"name":word,"operator":operator,"site":self.exact_location(file,l,c,&word),
                        "role":accesses.role(field)}))
        } else { None };
        let mut row = json!({"site":self.site_location(file,line,col,name),"text":self.line_text(file,line)});
        if let Some(role) = access.and_then(|(pos, a)| a.role(pos)) { row["role"] = json!(role); }
        if let Some(member) = member { row["member"] = member; }
        Some(row)
    }

    pub(super) fn resolve_all(&mut self, p: &Value) -> Value {
        if p["enclosing"] == true {
            let path = uri_to_path(p["textDocument"]["uri"].as_str().unwrap_or(""));
            let Some(file) = self.relative(&path) else {
                return json!([]);
            };
            let line = p["position"]["line"].as_u64().unwrap_or(0) as u32 + 1;
            let g = self.g();
            let id = g.file_id(&file)
                .and_then(|i| g.symbol_at(i, line))
                .filter(|&i| g.syms[i as usize].kind != kind::FILE);
            return json!(id.into_iter().map(|i| self.entry(i)).collect::<Vec<_>>());
        }
        if let Some(h) = self.local_at(p) {
            return json!([self.local_entry(&h)]);
        }
        let mut ids = self.targets(p);
        let extra = self.same_thing(&ids);
        for id in extra {
            if self.g().syms[id as usize].flags & flag::DECL != 0
                && !ids.contains(&id)
                && self.shown(id)
            {
                ids.push(id);
            }
        }
        // Rank within the original page. Never evict an existing binding.
        ids.truncate(100);
        self.rank_bindings(p, &mut ids);
        json!(ids
            .into_iter()
            .map(|i| self.entry(i))
            .collect::<Vec<_>>())
    }

    /// Follow type references in the reverse direction through chains
    /// such as typedef struct Port A; typedef A B; B active_port.
    /// The C extractor assigns these references to the containing file.
    fn instance_types(&mut self, root: u32) -> std::collections::HashSet<String> {
        let hidden = self.hidden();
        let mut names = std::collections::HashSet::new();
        let mut seen = std::collections::HashSet::new();
        let mut pending = vec![root];
        while let Some(id) = pending.pop() {
            if !seen.insert(id) { continue; }
            let g = self.g();
            let name = g.sym_name(id).to_owned();
            names.insert(name.clone());
            // A widely used type can have many references in one file.
            // Scan its declarations once per file, preserving symbol order.
            let mut uses = std::collections::BTreeMap::<u32, Vec<u32>>::new();
            for edge in g.refs_to(id) {
                let from = g.syms[edge.other as usize];
                if hidden[from.file as usize] || edge.kind() != refkind::USE ||
                   !matches!(from.kind, kind::FILE | kind::TYPEDEF) { continue; }
                uses.entry(from.file).or_default().push(edge.line());
            }
            let mut candidates = Vec::new();
            for (file, mut lines) in uses {
                lines.sort_unstable();
                for alias in g.file_syms(file) {
                    let def = g.syms[alias as usize];
                    if def.kind != kind::TYPEDEF || def.flags & flag::CALLABLE != 0 { continue; }
                    let first = lines.partition_point(|&line| line < def.line);
                    if lines.get(first).is_some_and(|&line| line <= def.end_line.max(def.line)) {
                        candidates.push(alias);
                    }
                }
            }
            for alias in candidates {
                if seen.contains(&alias) { continue; }
                let (text, _) = self.written(alias);
                if type_word(&text, self.g().sym_name(alias)).as_deref() == Some(&name) {
                    pending.push(alias);
                }
            }
        }
        names
    }

    pub(super) fn related(&mut self, p: &Value) -> Value {
        let mode = p["mode"].as_str().unwrap_or("");
        let limit = (p["limit"].as_u64().unwrap_or(300) as usize).clamp(1, LIMIT + 1);
        if mode == "references" {
            if let Some(h) = self.local_hit(p, true) {
                let id = self.item_symbol(&json!({"data":{"file":h.file,"line":h.function_line,"name":h.function}}));
                if id.is_some_and(|i| excluded(self.g(), i, p)) { return json!([]); }
                let owner = id.map(|i| self.entry(i));
                let mut sites = Vec::new();
                for &(l, c) in &h.uses {
                    let Some(mut row) = self.reference_row(&h.file, l, c, &h.name, p["membersOnly"] == true) else { continue };
                    row["owner"] = json!(owner);
                    sites.push(row);
                    if sites.len() == limit { break; }
                }
                return Value::Array(sites);
            }
        }
        let Some(id) = self.item_symbol(&json!({"data":p["item"]})) else {
            return json!([]);
        };
        let name = self.g().sym_name(id).to_owned();
        let aliases = (mode == "instances").then(|| self.instance_types(id));
        let hidden = self.hidden();
        let g = self.g();
        let root = g.syms[id as usize];
        let mut ids = Vec::new();
        match mode {
            "references" => {
                let mut seen = std::collections::HashSet::new();
                let mut refs = Vec::new();
                let index = (p["compileContext"] == true && p["membersOnly"] != true &&
                    g.refs_to(id).len() >= limit).then(|| self.compilation());
                let mut preferred = 0;
                for i in 0..g.refs_to(id).len() {
                    let (&e, column) = self.g().site_to(id, i);
                    let y = self.g().syms[e.other as usize];
                    if e.kind() == refkind::BIND || e.line() == 0 || hidden[y.file as usize] { continue; }
                    let extra = refs.len() >= limit;
                    if extra && (preferred >= limit || i >= limit + 32768) { break; }
                    let active = index.as_ref().is_some_and(|idx| idx.preferred(self.g(), id, e.other, e.ambiguous()));
                    if (extra && !active) || excluded(self.g(), e.other, p) || !seen.insert((e.other, e.line(), column)) { continue; }
                    let file = self.g().file_path(y.file).to_owned();
                    let Some(mut row) = self.reference_row(&file, e.line(), column, &name, p["membersOnly"] == true) else { continue };
                    if active {
                        preferred += 1;
                        row["site"]["compileContext"] = json!(if extra { "extra" } else { "listed" });
                    }
                    row["owner"] = if y.kind != kind::FILE { self.entry(e.other) } else { Value::Null };
                    row["call"] = json!(e.kind()==refkind::CALL);
                    refs.push(row);
                    if refs.len() == limit && index.is_none() { break; }
                }
                return Value::Array(refs);
            }
            "members" => {
                ids.extend(g.file_syms(root.file).filter(|&i| {
                    let y = g.syms[i as usize];
                    matches!(y.kind, kind::FIELD | kind::ENUM_CONST | kind::FUNCTION)
                        && y.line >= root.line
                        && y.line <= root.end_line
                        && i != id
                }));
                ids.extend(self.members(&name, 0));
            }
            "derived" | "instances" => {
                for file in 0..g.files.len() as u32 {
                    if ids.len() >= limit {
                        break;
                    }
                    if hidden[file as usize] {
                        continue;
                    }
                    let Some(f) = self.session.facts_of(g.file_path(file)) else {
                        continue;
                    };
                    if mode == "derived" {
                        for &(class, base) in &f.cxx().bases {
                            if f.name(base as usize) == name {
                                ids.extend(g.find(f.name(class as usize)).iter().copied().filter(
                                    |&i| {
                                        let y = g.syms[i as usize];
                                        matches!(y.kind, kind::STRUCT | kind::CLASS)
                                            && y.file == file
                                    },
                                ));
                            }
                        }
                    } else {
                        for &(def, ty) in f.typed.iter() {
                            if ty == si_core::model::NONE || !aliases.as_ref().is_some_and(|a| a.contains(f.name(ty as usize))) {
                                continue;
                            }
                            let Some(d) = f.defs.get(def as usize) else {
                                continue;
                            };
                            if d.kind == kind::GLOBAL {
                                ids.extend(g.find(f.name(d.name as usize)).iter().copied().filter(
                                    |&i| {
                                        let y = g.syms[i as usize];
                                        y.file == file && y.line == d.line && y.kind == kind::GLOBAL
                                    },
                                ));
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        ids.sort_unstable();
        ids.dedup();
        Value::Array(ids
            .into_iter()
            .take(limit)
            .map(|i| self.entry(i))
            .collect())
    }
}
