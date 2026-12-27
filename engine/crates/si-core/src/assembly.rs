//! Source Onsight assembly reader, adapted from prvlI's parseAssemblyFile (MIT).
//! Emit native Norn facts so both directions of every edge share the graph.
use crate::model::{flag, kind, refkind, Def, FileFacts, Ref, NONE};
use std::collections::HashSet;

pub fn supports(path: &str) -> bool {
    path.rsplit_once('.')
        .is_some_and(|(_, ext)| matches!(ext.to_ascii_lowercase().as_str(), "asm" | "s"))
}

fn ident(word: &str) -> bool {
    !word.is_empty()
        && !word.as_bytes()[0].is_ascii_digit()
        && word
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.$".contains(&b))
}

fn register(word: &str) -> bool {
    let reg = word.to_ascii_lowercase();
    matches!(
        reg.as_str(),
        "lr" | "pc"
            | "sp"
            | "ip"
            | "ra"
            | "zero"
            | "xzr"
            | "wzr"
            | "fp"
            | "eax"
            | "ebx"
            | "ecx"
            | "edx"
            | "esi"
            | "edi"
            | "esp"
            | "ebp"
            | "rax"
            | "rbx"
            | "rcx"
            | "rdx"
            | "rsi"
            | "rdi"
            | "rsp"
            | "rbp"
    ) || (reg.starts_with(['r', 'x', 'w', 'a', 's', 't'])
        && reg[1..].parse::<u8>().is_ok_and(|n| n < 32))
}

fn target<'a>(op: &str, args: &'a str) -> Option<(u8, &'a str)> {
    let op = op.trim_end_matches(".w").trim_end_matches(".n");
    let kind = match op {
        "bl" | "blx" | "call" | "callq" | "jal" | "jalr" | "jsr" | "rcall" | "icall" => {
            refkind::CALL
        }
        "b" | "bx" | "br" | "bra" | "beq" | "bne" | "bgt" | "blt" | "bge" | "ble" | "bhi"
        | "bls" | "bcc" | "bcs" | "bgeu" | "bltu" | "beqz" | "bnez" | "cbz" | "cbnz" | "tbz"
        | "tbnz" | "j" | "je" | "jne" | "jz" | "jnz" | "jmp" | "loop" => refkind::USE,
        _ if op.starts_with("b.") => refkind::USE,
        _ => return None,
    };
    let operand = args.rsplit(',').next()?.split_whitespace().next()?;
    let name = operand.split('@').next()?;
    if !ident(name) || register(name) {
        return None;
    }
    let jump = op == "jal"
        && args
            .split_once(',')
            .is_some_and(|(r, _)| matches!(r.trim(), "zero" | "x0"));
    Some((if jump { refkind::USE } else { kind }, name))
}

/// Entry-point macros used in preprocessed assembly. Only recognize forms
/// whose symbol argument is known. GTEXT and extern declarations are not bodies.
fn entry(code: &str) -> Option<&str> {
    let (op, args) = code.split_once('(')?;
    let mut parts = args.trim_end().strip_suffix(')')?.split(',').map(str::trim);
    let symbol = match op.trim() {
        "SECTION_SUBSEC_FUNC" => parts.nth(2)?,
        "SECTION_FUNC" => parts.nth(1)?,
        "ENTRY" | "GLOBAL_FUNC" | "SYM_FUNC_START" | "SYM_FUNC_START_LOCAL" => parts.next()?,
        _ => return None,
    };
    (parts.next().is_none() && ident(symbol)).then_some(symbol)
}

pub fn extract(path: &str, src: &[u8]) -> FileFacts {
    let mut facts = FileFacts::new(path.to_owned());
    facts.hash = xxhash_rust::xxh3::xxh3_64(src);
    facts.lex_key = xxhash_rust::xxh3::xxh3_64_with_seed(src, 0x41534d);
    facts.bytes = src.len() as u32;
    let file = facts.push_name(path);
    facts.defs.push(Def {
        offset: NONE,
        name: file,
        line: 1,
        end_line: 0,
        kind: kind::FILE,
        flags: 0,
    });
    let mut owner = 0;
    let mut in_entry = false;
    let mut exports: Vec<(String, u32, u32)> = Vec::new();
    let mut labels = HashSet::new();
    let mut block = false;
    let text = String::from_utf8_lossy(src);
    for (idx, raw) in text.trim_start_matches('\u{feff}').lines().enumerate() {
        let line = idx as u32 + 1;
        let origin = raw.as_ptr() as usize - text.as_ptr() as usize;
        let mut raw = raw;
        let mut cleaned = String::new();
        while !raw.is_empty() {
            if block {
                let Some((_, rest)) = raw.split_once("*/") else {
                    break;
                };
                cleaned.extend(std::iter::repeat_n(' ', raw.len() - rest.len()));
                raw = rest;
                block = false;
            } else {
                let end = [";", "//", " @", "\t@", " # "]
                    .iter()
                    .filter_map(|s| raw.find(s))
                    .min()
                    .unwrap_or(raw.len());
                if let Some((code, _)) = raw[..end].split_once("/*") {
                    cleaned.push_str(code);
                    cleaned.push_str("  ");
                    raw = &raw[code.len() + 2..];
                    block = true;
                } else {
                    cleaned.push_str(&raw[..end]);
                    break;
                }
            }
        }
        let column = |label: &str| (label.as_ptr() as usize - cleaned.as_ptr() as usize) as u32;
        let offset = |label: &str| origin as u32 + column(label);
        let mut code = cleaned.trim();
        if code.starts_with(['#', '@']) {
            continue;
        }
        if let Some(label) = entry(code) {
            if owner != 0 {
                facts.defs[owner as usize].end_line = line - 1;
            }
            let name = facts.push_name(label);
            let flags = if code.starts_with("SYM_FUNC_START_LOCAL") { flag::STATIC } else { 0 };
            labels.insert(label.to_owned());
            owner = facts.defs.len() as u32;
            in_entry = true;
            facts.defs.push(Def {
                offset: offset(label), name, line, end_line: line, kind: kind::FUNCTION, flags,
            });
            continue;
        }
        if in_entry && (code.starts_with("ENDPROC(") || code.starts_with("SYM_FUNC_END(") ||
                        code.split_whitespace().next() == Some(".size")) {
            facts.defs[owner as usize].end_line = line;
            in_entry = false;
            owner = 0;
            continue;
        }
        if let Some((word, rest)) = code.split_once(':') {
            let label = word.trim();
            if ident(label) {
                // An internal jump label remains a definition, but calls below
                // it still belong to the explicit function entry.
                if !in_entry || exports.iter().any(|(name, ..)| name == label) {
                    if owner != 0 {
                        facts.defs[owner as usize].end_line = line - 1;
                    }
                    owner = facts.defs.len() as u32;
                    in_entry = false;
                }
                let name = facts.push_name(label);
                labels.insert(label.to_owned());
                let flags = if label.starts_with('.') || label.starts_with('$') {
                    flag::STATIC
                } else {
                    0
                };
                facts.defs.push(Def {
                    offset: offset(label),
                    name,
                    line,
                    end_line: line,
                    kind: kind::FUNCTION,
                    flags,
                });
                code = rest.trim();
            }
        }
        if owner != 0 {
            facts.defs[owner as usize].end_line = line;
        }
        let Some((op, args)) = code.split_once(char::is_whitespace) else {
            continue;
        };
        let op = op.to_ascii_lowercase();
        if matches!(
            op.as_str(),
            ".global" | ".globl" | ".export" | ".public" | "global" | "public" | "export"
        ) {
            for label in args.split(',').map(str::trim).filter(|l| ident(l)) {
                exports.push((label.to_owned(), line, offset(label)));
            }
        } else if let Some((kind, target)) = target(&op, args) {
            let name = facts.push_name(target);
            facts.refs.push(Ref {
                column: column(target),
                name,
                line,
                scope: owner,
                kind,
            });
        }
    }
    for (label, line, offset) in exports {
        if labels.insert(label.clone()) {
            let name = facts.push_name(&label);
            facts.defs.push(Def {
                offset,
                name,
                line,
                end_line: line,
                kind: kind::FUNCTION,
                flags: flag::DECL,
            });
        }
    }
    facts.shrink();
    facts
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn macro_entries_keep_calls_after_branch_labels() {
        let f = extract("vectors.S", b"GTEXT(external)\nSECTION_FUNC(TEXT, irq)\n.Lgo:\n bl report\nSECTION_SUBSEC_FUNC(TEXT, reset, start)\ncall init\nENDPROC(start)\n");
        let refs: Vec<_> = f.refs.iter().collect();
        assert_eq!(refs.len(), 2);
        assert_eq!(f.name(f.defs[refs[0].scope as usize].name as usize), "irq");
        assert_eq!(f.name(f.defs[refs[1].scope as usize].name as usize), "start");
        assert_eq!(f.defs[1].end_line, 4);
        assert_eq!(refs[0].line, 4);
        assert!(entry("SECTION_FUNC(only_one)").is_none());
        assert!(entry("SECTION_FUNC(A, B, C)").is_none());
    }
    #[test]
    fn separate_data_flow_from_calls() {
        let f = extract("reset.S", b".global reset\nreset: bl init // start\ncbz r0, .Ldone\nblx r3\nbx lr\n.Ldone: b reset\njal ra, worker\n/* call fake */\n");
        assert_eq!(f.defs.len(), 3);
        let edges: Vec<_> = f
            .refs
            .iter()
            .map(|r| (f.name(r.name as usize), r.kind, r.scope))
            .collect();
        assert_eq!(
            edges,
            [
                ("init", refkind::CALL, 1),
                (".Ldone", refkind::USE, 1),
                ("reset", refkind::USE, 2),
                ("worker", refkind::CALL, 2)
            ]
        );
    }
}
