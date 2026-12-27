//! A small, conservative subset of C++ standard conversion sequences.
//! The coarser class/constructor hints are kept independently. Do not use
//! them to break ties when a parameter, expression or conversion is unknown.

use serde::{Deserialize, Serialize};
use tree_sitter::Node;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
enum Scalar {
    Bool, Char, SChar, UChar, Short, UShort, Int, UInt, Long, ULong, LongLong, ULongLong, Float, Double, LongDouble, Void, String,
}

use Scalar::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
enum Kind {
    Value, Pointer, ConstPointer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Type(Scalar, Kind);

impl Type {
    pub const STRING: Self = Self(String, Kind::Value);

    pub fn code(self) -> u32 {
        self.0 as u32 | (self.1 as u32) << 8
    }

    pub fn declared(declaration: Node<'_>, declarator: Option<Node<'_>>, src: &[u8]) -> Option<Self> {
        let ty = declaration.child_by_field_name("type")?;
        if !matches!(ty.kind(), "primitive_type" | "sized_type_specifier") {
            return None;
        }
        let mut sign = None;
        let mut short = false;
        let mut longs = 0;
        let mut base = None;
        for word in ty.utf8_text(src).ok()?.split_ascii_whitespace() {
            match word {
                "unsigned" => sign = Some(false),
                "signed" => sign = Some(true),
                "short" => short = true,
                "long" => longs += 1,
                w if base.is_none() => base = Some(w),
                _ => return None,
            }
        }
        let scalar = match (base.unwrap_or("int"), sign, short, longs) {
            ("void", None, false, 0) => Void,
            ("bool", None, false, 0) => Bool,
            ("char", None, false, 0) => Char,
            ("char", Some(true), false, 0) => SChar,
            ("char", Some(false), false, 0) => UChar,
            ("int", s, true, 0) => if s == Some(false) { UShort } else { Short },
            ("int", s, false, 0) => if s == Some(false) { UInt } else { Int },
            ("int", s, false, 1) => if s == Some(false) { ULong } else { Long },
            ("int", s, false, 2) => if s == Some(false) { ULongLong } else { LongLong },
            ("float", None, false, 0) => Float,
            ("double", None, false, 0) => Double,
            ("double", None, false, 1) => LongDouble,
            _ => return None,
        };
        let d = match declarator {
            Some(d) if d.kind() == "init_declarator" => Some(d.child_by_field_name("declarator")?),
            d => d,
        };
        let shape = match d.map(|d| d.kind()) {
            None | Some("identifier") if scalar != Void => Kind::Value,
            Some("pointer_declarator" | "abstract_pointer_declarator") => {
                if d?.child_by_field_name("declarator").is_some_and(|p| p.kind() != "identifier") {
                    return None;
                }
                let mut is_const = false;
                let mut cursor = declaration.walk();
                for qualifier in declaration.named_children(&mut cursor).filter(|q| q.kind() == "type_qualifier") {
                    if qualifier.utf8_text(src).ok()? != "const" {
                        return None;
                    }
                    is_const = true;
                }
                if is_const { Kind::ConstPointer } else { Kind::Pointer }
            }
            _ => return None,
        };
        Some(Self(scalar, shape))
    }

    pub fn literal(kind: &str, text: &[u8]) -> Option<Self> {
        let scalar = match kind {
            "true" | "false" => Bool,
            "char_literal" if text.first() == Some(&b'\'') && text.len() == 3 => Char,
            "number_literal" => number(text)?,
            "string_literal" if text.first() == Some(&b'"') => return Some(Self(Char, Kind::ConstPointer)),
            _ => return None,
        };
        Some(Self(scalar, Kind::Value))
    }

    fn rank(self, target: Self) -> Option<u8> {
        if self == target {
            return Some(0);
        }
        if target == Self::STRING {
            return (self.0 == Char && self.1 != Kind::Value).then_some(3);
        }
        if self.1 != Kind::Value || target.1 != Kind::Value {
            return match (self.1, target.1) {
                (Kind::Pointer, Kind::ConstPointer) if self.0 == target.0 => Some(1),
                (Kind::Pointer, Kind::Pointer | Kind::ConstPointer) | (Kind::ConstPointer, Kind::ConstPointer)
                    if target.0 == Void => Some(2),
                // Pointer/integer conversions depend on the actual null
                // constant and some pointer conversions are not viable.
                _ => None,
            };
        }
        match (self.0, target.0) {
            (Float, Double) | (Bool | Char | SChar | UChar | Short, Int) => Some(1),
            // The promotion of unsigned short depends on the target ABI.
            (UShort, Int | UInt) => None,
            _ => Some(2),
        }
    }
}

fn number(bytes: &[u8]) -> Option<Scalar> {
    let text = std::str::from_utf8(bytes).ok()?.trim_start_matches(['-', '+']);
    let hex = text.starts_with("0x") || text.starts_with("0X");
    let fp = text.contains('.') || if hex { text.contains(['p', 'P']) } else { text.contains(['e', 'E']) };
    if fp {
        return match bytes.last()? {
            b'f' | b'F' => Some(Float),
            b'l' | b'L' => Some(LongDouble),
            b'0'..=b'9' | b'.' => Some(Double),
            _ => None,
        };
    }
    let body = text.trim_end_matches(['U', 'L', 'u', 'l']);
    let suffix = &text[body.len()..];
    let binary = text.starts_with("0b") || text.starts_with("0B");
    let (digits, radix) = if hex { (&body[2..], 16) }
        else if binary { (&body[2..], 2) }
        else if body.starts_with('0') { (body, 8) }
        else { (body, 10) };
    let value = u64::from_str_radix(digits, radix).ok()?;
    let unsigned = suffix.contains(['u', 'U']);
    match suffix.len().checked_sub(usize::from(unsigned))? {
        0 if unsigned && value <= u16::MAX as u64 => Some(UInt),
        0 if !unsigned && value <= i16::MAX as u64 => Some(Int),
        1 if unsigned && value <= u32::MAX as u64 => Some(ULong),
        1 if !unsigned && value <= i32::MAX as u64 => Some(Long),
        2 if unsigned => Some(ULongLong),
        2 if value <= i64::MAX as u64 => Some(LongLong),
        _ => None,
    }
}

/// Keep the unique best overload, if it beats each alternative on at
/// least one argument and loses on none. Equal minima may be matching
/// declarations and definitions. Leave all candidates if no one dominates.
pub fn narrow(
    candidates: &mut Vec<u32>,
    argc: u8,
    argument: impl Fn(u8) -> Option<Type>,
    parameter: impl Fn(u32, u8) -> Option<Type>,
) {
    if candidates.len() <= 1 || candidates.len() > 128 || !(1..=32).contains(&argc) {
        return;
    }
    let mut best = [u8::MAX; 32];
    let mut scores = Vec::with_capacity(candidates.len());
    for &symbol in candidates.iter() {
        let mut row = [u8::MAX; 32];
        for i in 0..argc {
            let Some(score) = argument(i).and_then(|a| a.rank(parameter(symbol, i)?)) else { return };
            row[i as usize] = score;
            best[i as usize] = best[i as usize].min(score);
        }
        scores.push(row);
    }
    if scores.contains(&best) {
        let mut scores = scores.into_iter();
        candidates.retain(|_| scores.next() == Some(best));
    }
}
