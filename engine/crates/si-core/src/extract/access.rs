//! Accesses are collected while walking the same tree as the references.
//! In preorder an operator can mark its target before we reach that token.
//! The other identifiers (receiver, indices, arguments, RHS) keep their own
//! roles, even when the expression spans several lines.
use super::*;

#[derive(Clone, Copy)]
pub(super) enum Role { Read, Write, Address }

fn first(n: Node<'_>) -> Option<Node<'_>> {
    let mut cursor = n.walk();
    let value = n.named_children(&mut cursor).find(|n| !n.is_extra() && !n.is_missing());
    value
}

impl<'a, 't> Walk<'a> {
    // Last pass, after all bindings and graph references have been collected.
    // Macro replacement lists do not participate in the main C/C++ grammar.
    // Parse each nonempty fragment in isolation so an unmatched delimiter in
    // one macro cannot swallow the next. The tree keeps original byte offsets.
    pub(super) fn masked_accesses(&mut self, parser: &mut Parser, lexed: &mask::Lexed) {
        // A trailing-comment edit reuses all of the original access tables.
        if lexed.expressions.is_empty() || self.out.accesses.unique_mut().is_none() { return; }
        let mut allowed = FxHashSet::default();
        for e in &lexed.events {
            match e {
                Event::Macro(m) => allowed.extend(m.refs.iter().map(|t| t.start)),
                Event::Ref(t) => { allowed.insert(t.start); }
                Event::Site(_) => {}
            }
        }
        self.src = self.orig;
        self.locals.clear();
        self.skip.clear();
        self.scope = None;
        let first_member = self.out.accesses.members.len();
        for span in &lexed.expressions {
            let start = span.start as usize;
            let bytes = &self.orig[start..span.end as usize];
            let now = std::time::Instant::now();
            let tree = parser.parse(bytes, None);
            self.out.parse_ns += now.elapsed().as_nanos() as u64;
            let Some(tree) = tree else { continue };
            let root = tree.root_node_with_offset(start, Point::default());
            self.pending_access.clear();
            self.unevaluated_end = if span.erased { span.end as usize } else { 0 };
            Self::preorder(root, |n| {
                // Respect the lexer's exclusions for parameters, pasted and
                // stringified tokens, even when error recovery finds a name.
                if (n.kind_id() == self.ids.identifier || n.kind_id() == self.ids.field_identifier)
                    && !allowed.contains(&(n.start_byte() as u32)) { return false; }
                self.note_access(n);
                true
            });
        }
        let a = &mut *self.out.accesses;
        let mut i = 0;
        a.members.retain(|&(base, field, _)| {
            i += 1;
            i <= first_member || (allowed.contains(&base) && allowed.contains(&field))
        });
        for positions in [&mut a.reads, &mut a.writes, &mut a.addresses] {
            positions.sort_unstable();
            positions.dedup();
        }
    }

    fn unparen(&self, mut n: Node<'t>) -> Option<Node<'t>> {
        while n.kind_id() == self.ids.parenthesized_expression {
            n = first(n)?;
        }
        Some(n)
    }

    // Attribute a store to the indexed buffer or final member. Assigning
    // through *p, or to a reference returned by f(x), does not update p or x.
    fn target(&self, mut n: Node<'t>) -> Option<usize> {
        let ids = self.ids;
        loop {
            n = self.unparen(n)?;
            let k = n.kind_id();
            if k == ids.identifier || k == ids.field_identifier {
                return (!n.is_missing()).then(|| n.start_byte());
            }
            n = if k == ids.subscript_expression { n.child_by_field_id(ids.f_argument)? }
                else if k == ids.field_expression { n.child_by_field_id(ids.f_field)? }
                else if k == ids.qualified_identifier { n.child_by_field_id(ids.f_name)? }
                else { return None };
        }
    }

    fn operator(&self, n: Node<'t>) -> Option<&'a [u8]> {
        n.child_by_field_id(self.ids.f_operator).map(|op| self.text(op))
    }

    fn receiver(&self, n: Node<'t>) -> Option<usize> {
        let n = self.unparen(n)?;
        if n.kind_id() == self.ids.pointer_expression && self.operator(n) == Some(b"*") {
            return self.target(n.child_by_field_id(self.ids.f_argument)?);
        }
        self.target(n)
    }

    fn variable_binding(&mut self, name: Node<'t>) -> bool {
        let key = self.text(name);
        if self.in_fn() && self.locals.contains(key) { return true; }
        self.uses_file_binding = true;
        let Some(&id) = self.names.get(key) else { return false };
        // A similarly named field or variable in an unrelated scope cannot
        // change a template call into a comparison. Prefer the nearest owner.
        let owner = |def: u32| self.out.cxx().owners.iter().rev().find(|o| o.0 == def)
            .map(|o| self.out.name(o.1 as usize)).unwrap_or("");
        let scope = self.scope.map(|s| owner(s.def)).unwrap_or("");
        self.out.defs.iter().enumerate().filter(|(_, d)| d.name == id)
            .filter_map(|(i, d)| {
                let parent = owner(i as u32);
                if parent.is_empty() && d.kind == kind::FIELD { return None; }
                let visible = parent.is_empty() || parent == scope
                    || scope.strip_prefix(parent).is_some_and(|suffix| suffix.starts_with("::"));
                visible.then_some((parent.len(), d.kind))
            })
            .max_by_key(|&(depth, _)| depth)
            .is_some_and(|(_, kind)| matches!(kind, kind::GLOBAL | kind::FIELD))
    }

    // C++ can parse i < j && x > (y)++ as a template call followed by ++.
    // Only reinterpret it when a variable binding rules out a template.
    // Whitespace is legal in slot <A && B> (y)++, which updates slot's result.
    pub(super) fn comparison_operand(&mut self, n: Node<'t>) -> Option<Node<'t>> {
        let ids = self.ids;
        if !self.cpp || n.kind_id() != ids.call_expression { return None; }
        let f = n.child_by_field_id(ids.f_function).filter(|f| f.kind_id() == ids.template_function)?;
        let name = f.child_by_field_id(ids.f_name)?;
        let template = f.child_by_field_id(ids.f_arguments)?;
        let args = n.child_by_field_id(ids.f_arguments)?;
        if template.named_child_count() != 1 || args.named_child_count() != 1 { return None; }
        let condition = first(template)?.child_by_field_id(ids.f_operator)?;
        if !matches!(self.text(condition), b"&&" | b"||") || !self.variable_binding(name) { return None; }
        first(args)
    }

    // A conditional glvalue may select either branch at runtime. A comma
    // expression yields only its right operand. Do not mark the selector.
    fn mark_target(&mut self, target: Node<'t>, role: Role) {
        let ids = self.ids;
        let mut more = Vec::new();
        let mut next = Some(target);
        while let Some(n) = next.take().or_else(|| more.pop()) {
            let Some(n) = self.unparen(n) else { continue };
            if self.cpp && n.kind_id() == ids.conditional_expression {
                more.extend(n.child_by_field_id(ids.f_consequence));
                next = n.child_by_field_id(ids.f_alternative);
            } else if self.cpp && n.kind_id() == ids.comma_expression {
                next = n.child_by_field_id(ids.f_right);
            } else if let Some(pos) = self.target(n) {
                // The destination of e.g. memcpy(&x,...) was marked first.
                self.pending_access.entry(pos).or_insert(role);
            }
        }
    }

    fn buffer_destination(&self, mut n: Node<'t>) -> Option<usize> {
        let ids = self.ids;
        loop {
            n = self.unparen(n)?;
            if n.kind_id() == ids.pointer_expression && self.operator(n) == Some(b"&") {
                return self.target(n.child_by_field_id(ids.f_argument)?);
            }
            if n.kind_id() == ids.cast_expression {
                let ty = n.child_by_field_id(ids.f_type)?;
                if ty.child_by_field_id(ids.f_declarator.get())?.kind() != "abstract_pointer_declarator" {
                    return None;
                }
                n = n.child_by_field_id(ids.f_value)?;
            } else if n.kind_id() == ids.binary_expression && self.operator(n) == Some(b"+") {
                // In x+y either operand can be the offset. Require a literal
                // offset or evidence that the left side is a pointer.
                let base = self.unparen(n.child_by_field_id(ids.f_left)?)?;
                let offset = self.unparen(n.child_by_field_id(ids.f_right)?)?;
                if offset.kind() != "number_literal" && base.kind_id() != ids.cast_expression
                    && base.kind_id() != ids.pointer_expression { return None; }
                n = base;
            } else {
                return self.target(n);
            }
        }
    }

    fn library_call(&self, mut f: Node<'t>) -> bool {
        let ids = self.ids;
        // Accept the unqualified, global and std forms, not a method or
        // another namespace's identically spelled function.
        if f.kind_id() == ids.qualified_identifier && f.child_by_field_id(ids.f_scope).is_none() {
            f = match f.child_by_field_id(ids.f_name) { Some(n) => n, None => return false };
        }
        if f.kind_id() == ids.qualified_identifier {
            if f.child_by_field_id(ids.f_scope).is_none_or(|s| self.text(s) != b"std") { return false; }
            f = match f.child_by_field_id(ids.f_name) { Some(n) => n, None => return false };
        }
        f.kind_id() == ids.identifier && matches!(self.text(f), b"memset" | b"memcpy" | b"memmove"
            | b"strcpy" | b"strncpy" | b"strcat" | b"strncat" | b"sprintf" | b"snprintf")
    }

    // With no typedef information tree-sitter reads (u64)&x as binary AND.
    // Limit this ambiguity to a parenthesized integer type spelling. A
    // visible variable of the same name or an ordinary (mask) stays an AND.
    fn integer_cast(&mut self, expr: Node<'t>) -> bool {
        let Some(left) = expr.child_by_field_id(self.ids.f_left)
            .filter(|l| l.kind_id() == self.ids.parenthesized_expression).and_then(first)
            .filter(|n| n.kind_id() == self.ids.identifier) else { return false };
        static INTEGER: std::sync::LazyLock<regex::bytes::Regex> = std::sync::LazyLock::new(||
            regex::bytes::Regex::new(r"^(?:\w+_t|(?:[usUS]|u?int|U?INT|__int)(?:8|16|32|64|128)|(?:DWORD|WORD|QWORD|U?INT|U?LONG)(?:_PTR)?)$").unwrap());
        INTEGER.is_match(self.text(left)) && !self.variable_binding(left)
    }

    pub(super) fn note_access(&mut self, n: Node<'t>) {
        let ids = self.ids;
        let k = n.kind_id();
        if k == ids.identifier || k == ids.field_identifier {
            let pos = n.start_byte();
            let role = self.pending_access.remove(&pos);
            if n.is_missing() || (role.is_none() && self.skip.contains(&pos)) { return; }
            let a = &mut *self.out.accesses;
            match role.unwrap_or(Role::Read) {
                Role::Write => a.writes.push(pos as u32),
                Role::Address => a.addresses.push(pos as u32),
                Role::Read => a.reads.push(pos as u32),
            }
            return;
        }
        if k == ids.field_expression {
            if let (Some(receiver), Some(field), Some(op @ (b"." | b"->"))) = (
                n.child_by_field_id(ids.f_argument).and_then(|n| self.receiver(n)),
                n.child_by_field_id(ids.f_field).filter(|f| f.kind_id() == ids.field_identifier && !f.is_missing()),
                self.operator(n),
            ) {
                self.out.accesses.members.push((receiver as u32, field.start_byte() as u32, op == b"->"));
                // A call through a member also reads it; call targets are
                // otherwise skipped when we visit their identifier.
                self.pending_access.entry(field.start_byte()).or_insert(Role::Read);
            }
            return;
        }
        if k == ids.call_expression {
            if let Some(f) = n.child_by_field_id(ids.f_function).filter(|f| f.kind_id() == ids.identifier
                && self.in_fn() && self.locals.contains(self.text(*f))) {
                // Direct calls consume a local callback or callable object
                // before visiting its identifier, even under sizeof.
                self.pending_access.insert(f.start_byte(), Role::Read);
                return;
            }
        }
        if n.start_byte() < self.unevaluated_end { return; }
        let write = if k == ids.sizeof_expression || k == ids.alignof_expression
                || (self.cpp && (k == ids.decltype || k == ids.noexcept || k == ids.requires_expression)) {
            self.unevaluated_end = n.end_byte();
            return;
        } else if k == ids.assignment_expression {
            n.child_by_field_id(ids.f_left)
        } else if k == ids.update_expression {
            n.child_by_field_id(ids.f_argument).map(|n| self.comparison_operand(n).unwrap_or(n))
        } else if k == ids.initializer_pair {
            // .outer.inner[i] = value initializes inner, not outer or i.
            let mut cursor = n.walk();
            let field = n.children_by_field_id(ids.f_designator, &mut cursor)
                .filter(|d| d.kind_id() == ids.field_designator).last();
            field.and_then(first)
        } else if self.cpp && k == ids.field_initializer {
            first(n).filter(|n| n.kind_id() == ids.field_identifier)
        } else if k == ids.call_expression {
            let Some(f) = n.child_by_field_id(ids.f_function) else { return };
            if self.cpp && self.text(f) == b"noexcept" {
                self.unevaluated_end = n.end_byte();
                return;
            }
            if !self.library_call(f) { return; }
            if let Some(pos) = n.child_by_field_id(ids.f_arguments).and_then(first).and_then(|n| self.buffer_destination(n)) {
                self.pending_access.insert(pos, Role::Write);
            }
            return;
        } else {
            if (k == ids.pointer_expression || k == ids.binary_expression) && self.operator(n) == Some(b"&")
                && (k == ids.pointer_expression || self.integer_cast(n)) {
                let arg = if k == ids.pointer_expression { ids.f_argument } else { ids.f_right };
                if let Some(target) = n.child_by_field_id(arg) {
                    self.mark_target(target, Role::Address);
                }
            }
            return;
        };
        if let Some(target) = write { self.mark_target(target, Role::Write); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_roles_and_member_offsets_survive_the_file_cache() {
        let src = r#"void f(struct Row *p, int *out, int i) {
            *out = (*p).inner
                .buffer[i];
            p->inner.buffer[i++] += *out;
            take(&p->inner.buffer[i]);
            sizeof(p->inner.buffer[i++] = 0);
            // p->inner.buffer[0] = 0;
        }"#;
        for path in ["roles.c", "roles.cpp"] {
            let file = Extractor::new().extract(path, src.as_bytes(), &MacroSets::default());
            let saved = bincode::serialize(&file).unwrap();
            let cached: FileFacts = bincode::deserialize(&saved).unwrap();
            let access = &cached.accesses;
            let at = |s: &str| src.find(s).unwrap() as u32;
            assert_eq!(access.role(at("out,")), None);
            assert_eq!(access.role(at("out =")), Some("read"));
            assert_eq!(access.role(at("i++")), Some("write"));
            assert_eq!(access.role(src.rfind("i++").unwrap() as u32), Some("read"));
            let fields: Vec<_> = src.match_indices("buffer").map(|(i, _)| access.role(i as u32)).collect();
            assert_eq!(fields, [Some("read"), Some("write"), Some("address"), Some("read"), None]);
            assert_eq!(access.member(at("p).inner")), Some((at("inner"), ".")));
            assert_eq!(access.member(at("inner")), Some((at("buffer"), ".")));
            assert_eq!(access.member(at("p->")), Some((at("inner.buffer"), "->")));
        }
    }

    #[test]
    fn initializer_designators_do_not_modify_their_values() {
        let src = "struct S { int x; }; int n; struct S s = { .x = n };";
        let file = Extractor::new().extract("roles.c", src.as_bytes(), &MacroSets::default());
        assert_eq!(file.accesses.role(src.rfind('x').unwrap() as u32), Some("write"));
        assert_eq!(file.accesses.role(src.rfind('n').unwrap() as u32), Some("read"));

        let src = "struct S { int x; S(int n): x(n) {} };";
        let file = Extractor::new().extract("roles.cpp", src.as_bytes(), &MacroSets::default());
        assert_eq!(file.accesses.role(src.rfind('x').unwrap() as u32), Some("write"));
        assert_eq!(file.accesses.role(src.rfind('n').unwrap() as u32), Some("read"));
    }

    #[test]
    fn callable_reads_unevaluated_requirements_and_cpp_lvalues() {
        let src = r#"int count;
        void test(int i, int j, int value, void (*cb)(int)) {
            cb(1); (*cb)(2);
            if (requires { ++count; }) count++;
            (i < j ? i : j) = 3; (i, j) = 4;
            int k = (i < j && j > (value)++);
        }"#;
        let file = Extractor::new().extract("roles.cpp", src.as_bytes(), &MacroSets::default());
        let roles = |name: &str| {
            let ident = regex::Regex::new(&format!(r"\b{name}\b")).unwrap();
            ident.find_iter(src).filter_map(|m| file.accesses.role(m.start() as u32)).collect::<Vec<_>>()
        };
        assert_eq!(roles("cb"), ["read", "read"]);
        assert_eq!(roles("count"), ["read", "write"]);
        assert_eq!(roles("i"), ["read", "write", "read", "read"]);
        assert_eq!(roles("j"), ["read", "write", "write", "read", "read"]);
        assert_eq!(roles("value"), ["write"]);
        let last_i = src.rfind("i <").unwrap();
        let line = src[..last_i].lines().count() as u32;
        let col = src[..last_i].rsplit('\n').next().unwrap().len() as u32;
        assert_eq!(file.binding_at(line, col), Some(0));
    }

    #[test]
    fn unrelated_owners_cannot_change_template_calls_or_comparisons() {
        let src = r#"template<bool B> int& slot(int x) { static int k; return k; }
            constexpr bool A=true, B=true;
            int i,j,z,y;
            namespace Other { int slot; }
            struct T { int i; };
            void test(int x) { slot<A && B>(x)++; if (i < j && z > (y)++) {} }
        "#;
        let file = Extractor::new().extract("scope.cpp", src.as_bytes(), &MacroSets::default());
        assert_eq!(file.accesses.role(src.rfind("x)").unwrap() as u32), Some("read"));
        assert_eq!(file.accesses.role(src.rfind("y)").unwrap() as u32), Some("write"));
        assert!(file.refs.iter().any(|r| r.kind == refkind::CALL && file.name(r.name as usize) == "slot"));
    }

    #[test]
    fn masked_macro_bodies_and_arguments_keep_exact_accesses() {
        let src = r#"struct Packet {int value;}; struct Packet pkt;
            #define RESET() do { pkt.value = 0; } while (0)
            #define READ() (pkt.value)
            #define EMPTY(x)
            #define ADD(x) pkt \
                .value += (x)
            int f(void){ RESET(); EMPTY(++pkt.value); return READ(); }
        "#;
        for path in ["macros.c", "macros.cpp"] {
            let file = Extractor::new().extract(path, src.as_bytes(), &MacroSets::default());
            let access = &file.accesses;
            let members: Vec<_> = src.match_indices("pkt").skip(1)
                .map(|(pos, _)| access.member(pos as u32)).collect();
            let fields: Vec<_> = src.match_indices("value").skip(1)
                .map(|(pos, _)| Some((pos as u32, "."))).collect();
            assert_eq!(members, fields, "{path}");
            let roles: Vec<_> = fields.iter().map(|m| access.role(m.unwrap().0)).collect();
            assert_eq!(roles, [Some("write"), Some("read"), Some("write"), Some("read")]);
        }
    }
}
