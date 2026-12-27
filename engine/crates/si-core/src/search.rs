// Modified for Source Onsight. See NOTICE for upstream attribution and changes.
//! Symbol search the way one types it: fragments, in any order, anywhere in
//! the name, or just initials.
//!
//! `cache init` finds `bfd_cache_init` and `init_cache`; `bci` finds
//! `bfd_cache_init` by the first letters of its parts; `Sect` finds
//! `bfd_map_over_sections`. Every word of the query has to match the name,
//! case-insensitively, as a substring, as initials of consecutive parts, or
//! failing both as letters in order. Names are ranked by how well they
//! match: whole name over prefix over start of a part over the middle, and
//! shorter names first.
//!
//! The first search builds an inverted character index in blocks of 32
//! names. Bucket collisions only cost an extra score, never a missed match.

use crate::graph::Graph;
use crate::model::{flag, kind};
use rayon::prelude::*;

/// Does a part of the name start at `i`? After `_`, at a capital after a
/// small letter, at a digit after a letter (`elf32` has two parts).
fn part_start(name: &[u8], i: usize) -> bool {
    if i == 0 {
        return true;
    }
    let (p, c) = (name[i - 1], name[i]);
    !p.is_ascii_alphanumeric() || p.is_ascii_lowercase() && c.is_ascii_uppercase() || p.is_ascii_alphabetic() && c.is_ascii_digit()
}

/// How well one word (lowercase) matches the name, or `None`.
fn word_score(name: &[u8], lower: &[u8], word: &[u8]) -> Option<i32> {
    if word.is_empty() {
        return Some(0);
    }
    if word.len() > lower.len() {
        return None;
    }
    // As a substring: the best of its occurrences.
    let mut best: Option<i32> = None;
    for i in 0..=lower.len() - word.len() {
        if lower[i] == word[0] && &lower[i..i + word.len()] == word {
            // In the middle of a part it is the weakest way to match:
            // initials (`bci` for `bfd_cache_init`) say more than `bbci`.
            let mut s = if i == 0 {
                140
            } else if part_start(name, i) {
                125
            } else {
                55
            };
            // Ends where a part ends: a whole part, not a piece of one.
            if i + word.len() == name.len() || part_start(name, i + word.len()) {
                s += 10;
            }
            best = best.max(Some(s));
            if i == 0 {
                break;
            }
        }
    }
    if best.is_some_and(|s| s >= 100) || word.len() < 2 {
        return best;
    }
    // As initials: each letter starts a part, in order (`bci`).
    let mut k = 0;
    let mut skipped = 0;
    for i in (0..lower.len()).filter(|&i| part_start(name, i)) {
        if k < word.len() && lower[i] == word[k] {
            k += 1;
        } else if k > 0 && k < word.len() {
            skipped += 1;
        }
    }
    if k == word.len() {
        return best.max(Some(70 - 5 * skipped));
    }
    // As letters in order, not too far apart.
    let (mut k, mut first, mut last) = (0, 0, 0);
    for (i, &b) in lower.iter().enumerate() {
        if k < word.len() && b == word[k] {
            if k == 0 {
                first = i;
            }
            last = i;
            k += 1;
        }
    }
    let span = last + 1 - first;
    best.max((k == word.len() && span <= word.len() * 3).then(|| 30 - (span - word.len()) as i32))
}

/// How well the query's words match the name, or `None` if one does not.
pub fn score(name: &str, words: &[Vec<u8>]) -> Option<i32> {
    let name = name.as_bytes();
    let mut short = [0u8; 128];
    let mut long;
    let lower: &mut [u8] = if name.len() <= short.len() {
        let buf = &mut short[..name.len()];
        buf.copy_from_slice(name);
        buf
    } else {
        long = name.to_vec();
        &mut long
    };
    lower.make_ascii_lowercase();
    let mut total = 0;
    for w in words {
        total += word_score(name, lower, w)?;
    }
    // The whole name typed out comes first; then shorter names.
    if words.len() == 1 && words[0].as_slice() == lower {
        total += 200;
    }
    Some(total - (name.len() / 4) as i32)
}

fn letters(text: &[u8]) -> u32 {
    // ASCII letters in either case map to the same bit.
    text.iter().fold(0, |mask, b| mask | (1 << (b & 31)))
}

/// The symbols whose names match `query`, best first, each with its
/// score: of one name, definitions before prototypes and declarations.
pub fn search(g: &Graph, query: &str, limit: usize) -> Vec<(i32, u32)> {
    visible(g, query, limit, &[])
}

/// A block has one posting bitmap per character bucket, covering 32 names.
/// Collisions admit extra candidates but never exclude matches. Filter hidden
/// files before *both* cuts (ranked names, then symbols in each name).
pub fn visible(g: &Graph, query: &str, limit: usize, hidden: &[bool]) -> Vec<(i32, u32)> {
    let words: Vec<Vec<u8>> = query.split_whitespace().map(|w| w.to_ascii_lowercase().into_bytes()).collect();
    if words.is_empty() || limit == 0 {
        return Vec::new();
    }
    let required = words.iter().fold(0, |mask, w| mask | letters(w));
    let postings = g.search_masks.get_or_init(|| {
        let mut index = vec![0u32; g.n_names().div_ceil(32) * 32];
        index.par_chunks_mut(32).enumerate().for_each(|(block, bits)| {
            for i in block*32..g.n_names().min(block*32+32) {
                let mut chars = letters(g.name(i as u32).as_bytes());
                while chars != 0 {
                    bits[chars.trailing_zeros() as usize] |= 1 << (i % 32);
                    chars &= chars - 1;
                }
            }
        });
        index
    });
    let visible = |s: u32| {
        let sym = &g.syms[s as usize];
        sym.kind != kind::FILE && !hidden.get(sym.file as usize).copied().unwrap_or(false)
    };
    let words = &words;
    let mut names: Vec<(i32, u32)> = postings.par_chunks(32).enumerate().flat_map_iter(|(block, bits)| {
        let (mut chars, mut candidates) = (required, u32::MAX);
        while chars != 0 && candidates != 0 {
            candidates &= bits[chars.trailing_zeros() as usize];
            chars &= chars - 1;
        }
        std::iter::from_fn(move || {
            while candidates != 0 {
                let i = (block * 32) as u32 + candidates.trailing_zeros();
                candidates &= candidates - 1;
                if let Some(s) = score(g.name(i), words) {
                    if g.syms_named(i).iter().copied().any(visible) { return Some((s, i)); }
                }
            }
            None
        })
    }).collect();
    // Every surviving name contributes at least one non-file symbol.
    // Keep the same total ordering even for ties at the cut.
    let rank = |a: &(i32,u32), b: &(i32,u32)| b.0.cmp(&a.0).then(a.1.cmp(&b.1));
    if names.len() > limit {
        names.select_nth_unstable_by(limit, rank);
        names.truncate(limit);
    }
    names.sort_unstable_by(rank);
    let mut out = Vec::new();
    for (s, n) in names {
        let syms = g.syms_named(n);
        let wanted = |&&x: &&u32| visible(x);
        let declared = |x: &&u32| g.syms[**x as usize].flags & flag::DECL != 0;
        out.extend(syms.iter().filter(wanted).filter(|x| !declared(x)).map(|&x| (s, x)));
        out.extend(syms.iter().filter(wanted).filter(declared).map(|&x| (s, x)));
        if out.len() >= limit {
            out.truncate(limit);
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rank(query: &str, names: &[&str]) -> Vec<String> {
        let words: Vec<Vec<u8>> = query.split_whitespace().map(|w| w.to_ascii_lowercase().into_bytes()).collect();
        let mut hits: Vec<(i32, &str)> = names.iter().filter_map(|n| Some((score(n, &words)?, *n))).collect();
        hits.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(b.1)));
        hits.into_iter().map(|h| h.1.to_string()).collect()
    }

    const NAMES: [&str; 9] = [
        "bfd_cache_init",
        "init_cache",
        "bfd_cache_close",
        "cache",
        "bfd_check_init",
        "BfdCacheInit",
        "bfd_map_over_sections",
        "elf32_arm_final_link",
        "precache_initial",
    ];

    #[test]
    fn filter_and_limit_preserve_full_search_order() {
        let mut g = Graph::default();
        let mut names = NAMES.to_vec();
        names.extend(["debug.c", "dma2_start", "cache", "Δcache"]);
        names.sort();
        names.dedup();
        for (i, name) in names.iter().enumerate() {
            g.str_off.push(g.str_bytes.len() as u32);
            g.str_bytes.push_str(name);
            g.by_name_off.push(i as u32);
            g.by_name.push(i as u32);
            g.syms.push(crate::model::Sym {
                name: i as u32, file: 0, offset: 0, line: 1, end_line: 1,
                kind: if *name == "debug.c" {kind::FILE} else {kind::FUNCTION}, flags: 0, _pad: 0,
            });
        }
        g.str_off.push(g.str_bytes.len() as u32);
        g.by_name_off.push(names.len() as u32);
        for query in ["c", "bci", "cache", "init cache", "DMA2", "Δ", "debug.c", "not_found"] {
            let words: Vec<_> = query.split_whitespace().map(|s| s.to_ascii_lowercase().into_bytes()).collect();
            let mut expected: Vec<_> = names.iter().enumerate().filter(|(_, n)| **n != "debug.c")
                .filter_map(|(i,n)| Some((score(n,&words)?, i as u32))).collect();
            expected.sort_by(|a,b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
            for limit in 0..=names.len() {
                assert_eq!(search(&g,query,limit),expected[..limit.min(expected.len())]);
            }
        }
    }

    #[test]
    fn hidden_matches_do_not_consume_the_name_or_symbol_limit() {
        let mut g = Graph::default();
        for n in 0..431 {
            g.str_off.push(g.str_bytes.len() as u32);
            g.str_bytes.push_str(&if n == 430 { "dormant_visible_identifier".to_owned() } else { format!("dormant{n:04}") });
            g.by_name_off.push(n);
            g.by_name.push(n);
            g.syms.push(crate::model::Sym { name: n, file: 0, offset: 0, line: 1, end_line: 1,
                kind: kind::FUNCTION, flags: 0, _pad: 0 });
        }
        g.syms.push(crate::model::Sym { file: 1, ..g.syms[430] });
        g.by_name.push(431);
        g.str_off.push(g.str_bytes.len() as u32);
        g.by_name_off.push(432);
        for k in [1,120,201,300] {
            let rows = visible(&g, "dormant", k, &[true, false]);
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].1, 431);
        }
    }

    #[test]
    fn fragments_match_in_any_order_and_whole_parts_first() {
        assert_eq!(rank("cache init", &NAMES), ["init_cache", "BfdCacheInit", "bfd_cache_init", "precache_initial"]);
        assert_eq!(rank("init cache", &NAMES)[..3], ["init_cache", "BfdCacheInit", "bfd_cache_init"]);
        assert_eq!(rank("cache", &NAMES)[0], "cache");
    }

    #[test]
    fn initials_and_letters_in_order_match_too() {
        assert_eq!(rank("bci", &NAMES), ["BfdCacheInit", "bfd_cache_init", "bfd_check_init"]);
        assert_eq!(rank("eafl", &NAMES), ["elf32_arm_final_link"]);
        assert_eq!(rank("Sect", &NAMES), ["bfd_map_over_sections"]);
        // Letters in order, close together, are enough.
        assert_eq!(rank("mapsec", &NAMES), ["bfd_map_over_sections"]);
        assert!(rank("bfdlink", &NAMES).is_empty(), "too far apart");
        assert_eq!(rank("map sec", &NAMES), ["bfd_map_over_sections"]);
    }

    #[test]
    fn what_does_not_match_is_left_out() {
        assert!(rank("cache zzz", &NAMES).is_empty());
        assert!(rank("x", &NAMES).is_empty());
    }
}
