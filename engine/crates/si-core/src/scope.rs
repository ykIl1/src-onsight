// Modified for Source Onsight. See NOTICE for upstream attribution and changes.
//! Which part of a tree is indexed: the project's own setting, kept in the
//! tree at `.source-onsight/config.json` so that it is there the next time, whoever
//! opens it (an editor, the command line, another tool).
//!
//! ```json
//! { "include": ["bfd", "include"], "exclude": ["bfd/doc"] }
//! ```
//!
//! Both are folders relative to the root, `.` being the root itself. For a
//! file, the rule on its longest enclosing folder decides; with no rule
//! above it, it is in when nothing is listed under `include` (the whole tree
//! is the project) and out when something is (only those folders are).
//! `"exclude": ["."]` therefore leaves everything out but what `include`
//! brings back: the way to start from nothing.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, RwLock};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Scope {
    #[serde(default)]
    pub include: Vec<String>,
    #[serde(default)]
    pub exclude: Vec<String>,
}

/// Write these settings into `.source-onsight/config.json`, leaving the others in the
/// file as they are: the scope and the compile conditions share it.
pub fn write_settings(root: &Path, settings: serde_json::Value) -> std::io::Result<()> {
    let path = Scope::config_path(root);
    std::fs::create_dir_all(path.parent().unwrap())?;
    let mut all = match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
        Err(e) => return Err(e),
    };
    if !all.is_object() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "Expected a JSON object in .source-onsight/config.json"));
    }
    for (key, value) in settings.as_object().into_iter().flatten() {
        // (A null takes the setting out of the file.)
        if value.is_null() {
            all.as_object_mut().unwrap().remove(key);
        } else {
            all[key] = value.clone();
        }
    }
    write_over(&path, (serde_json::to_string_pretty(&all).unwrap() + "\n").as_bytes())
}

/// Never truncate an existing configuration before the replacement is complete.
/// Distinct names also keep concurrent VS Code windows from sharing a temp file.
fn write_over(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::{Error, ErrorKind, Write};
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if !meta.is_file() || meta.permissions().readonly() {
            return Err(Error::new(ErrorKind::PermissionDenied, "Refusing to replace read-only or linked project settings"));
        }
    }
    let tmp = crate::store::temporary(path);
    let mut file = std::fs::OpenOptions::new().create_new(true).write(true).open(&tmp)?;
    let result = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() { let _ = std::fs::remove_file(&tmp); }
    result
}

// The editor passes literal names/paths and suffixes, not regular expressions.
// Each language server owns exactly one folder; CLI processes keep the defaults.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Exclusions {
    directories: HashSet<String>,
    #[serde(default)]
    paths: HashSet<String>,
    file_suffixes: Vec<String>,
    generated_fonts: bool,
}

const DEFAULTS: &str = include_str!("exclusions.json");
static FONT_SOURCE: LazyLock<regex::Regex> = LazyLock::new(|| {
    let rules: serde_json::Value = serde_json::from_str(DEFAULTS).expect("built-in ignore rules");
    regex::RegexBuilder::new(rules["generatedFontPattern"].as_str().unwrap())
        .case_insensitive(true).build().expect("built-in font regex")
});

impl Exclusions {
    fn normalized(mut self) -> Self {
        self.directories = self.directories.into_iter().map(|s| s.to_lowercase()).collect();
        self.paths = self.paths.into_iter().map(|s| s.to_lowercase()).collect();
        self.file_suffixes = self.file_suffixes.into_iter().filter(|s| !s.is_empty()).map(|s| s.to_lowercase()).collect();
        self
    }

    fn ignores(&self, rel: &str, directory: bool) -> bool {
        let rel = rel.to_lowercase();
        let (parent, name) = if directory {
            (rel.as_str(), "")
        } else {
            rel.rsplit_once('/').unwrap_or(("", rel.as_str()))
        };
        if !directory && (self.file_suffixes.iter().any(|s| name.ends_with(s.as_str()))
            || self.generated_fonts && FONT_SOURCE.is_match(name)) {
            return true;
        }
        if parent.split('/').any(|part| self.directories.contains(part)) {
            return true;
        }
        !self.paths.is_empty() && (self.paths.contains(parent)
            || parent.match_indices('/').any(|(end, _)| self.paths.contains(&parent[..end])))
    }
}

static IGNORED: LazyLock<RwLock<Exclusions>> = LazyLock::new(|| {
    RwLock::new(serde_json::from_str::<Exclusions>(DEFAULTS).expect("built-in ignore rules").normalized())
});

/// Set before opening saved graphs, or on the LSP event loop just before a
/// full sync. An omitted option (e.g. a CLI sync) preserves the current rules.
pub fn configure_exclusions(options: &serde_json::Value) {
    if let Some(value) = options.get("indexExclusions") {
        if let Ok(rules) = serde_json::from_value::<Exclusions>(value.clone()) {
            *IGNORED.write().unwrap() = rules.normalized();
        }
    }
}

pub(crate) fn ignored_directory(rel: &str) -> bool {
    ignored(rel, true)
}

fn ignored(rel: &str, directory: bool) -> bool {
    let rules = IGNORED.read().unwrap();
    if rel.contains('\\') { rules.ignores(&rel.replace('\\', "/"), directory) }
    else { rules.ignores(rel, directory) }
}

/// Keep upstream caches intact. Source Onsight has different per-file facts.
pub fn home(root: &Path) -> PathBuf {
    root.join(".source-onsight")
}

fn clean(folder: &str) -> String {
    let f = folder.replace('\\', "/");
    let f = f.trim_matches('/');
    if f == "." { String::new() } else { f.to_string() }
}

/// Is `path` the folder `rule` or inside it?
fn under(path: &str, rule: &str) -> bool {
    rule.is_empty() || path == rule || path.len() > rule.len() && path.starts_with(rule) && path.as_bytes()[rule.len()] == b'/'
}

impl Scope {
    pub fn config_path(root: &Path) -> PathBuf {
        home(root).join("config.json")
    }

    /// The scope saved in the tree, or the whole tree if there is none (or
    /// it cannot be read: a broken setting must not hide the project).
    pub fn load(root: &Path) -> Scope {
        let saved = std::fs::read(Scope::config_path(root)).ok().and_then(|b| serde_json::from_slice::<Scope>(&b).ok());
        saved.unwrap_or_default().normalized()
    }

    pub fn save(&self, root: &Path) -> std::io::Result<()> {
        // The root is written as `.`, which reads better than an empty name.
        let mut written = self.clone().normalized();
        for list in [&mut written.include, &mut written.exclude] {
            list.iter_mut().filter(|f| f.is_empty()).for_each(|f| *f = ".".into());
        }
        write_settings(root, serde_json::to_value(&written).unwrap())
    }

    pub fn normalized(mut self) -> Scope {
        for list in [&mut self.include, &mut self.exclude] {
            *list = list.iter().map(|f| clean(f)).collect();
            list.sort();
            list.dedup();
        }
        self
    }

    /// Is the file at `rel` (relative to the root, `/` between
    /// parts) part of the project?
    pub fn contains(&self, rel: &str) -> bool {
        !ignored(rel, false) && self.included(rel)
    }

    fn included(&self, rel: &str) -> bool {
        let longest = |rules: &[String]| rules.iter().filter(|r| under(rel, r)).map(|r| r.len() as i64).max().unwrap_or(-1);
        let (inc, exc) = (longest(&self.include), longest(&self.exclude));
        if inc < 0 && exc < 0 {
            return self.include.is_empty();
        }
        inc > exc
    }

    /// Can anything under the folder `rel` be part of the project? (It may
    /// be out itself and still hold a folder that is in.)
    pub fn reaches(&self, rel: &str) -> bool {
        !ignored_directory(rel) && (self.included(rel) || self.include.iter().any(|r| under(r, rel)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope(include: &[&str], exclude: &[&str]) -> Scope {
        Scope { include: include.iter().map(|s| s.to_string()).collect(), exclude: exclude.iter().map(|s| s.to_string()).collect() }.normalized()
    }

    #[test]
    fn defaults_cover_generated_files_without_excluding_real_helpers() {
        let all = Scope::default();
        let defaults: Exclusions = serde_json::from_str(DEFAULTS).unwrap();
        for d in &defaults.directories {
            assert!(!all.reaches(&format!("src/{d}")));
            assert!(!all.contains(&format!("src/{d}/inner/a.S")));
            assert!(all.contains(&format!("src/{d}_extra/lib.c")));
        }
        for file in ["src/FONT/a/b.c","lv_font_helvetica_bold_72.c","font16.inc","foo_font.h",
                     "UI.XML","a.ttc","a.TTF","a.otf","a.WOFF2","a.bdf","a.fnt","a_font-10a.ASM"] {
            assert!(!all.contains(file), "{file}");
        }
        for file in ["src/CHECK.c","ui.xml.c","src/fontawesome_helpers.c","src/front.c",
                     "src/mod_gui_font_universal.c","src/release_notes.h"] {
            assert!(all.contains(file), "{file}");
        }
    }

    #[test]
    fn editor_replaces_defaults_and_distinguishes_files_from_folders() {
        let custom = serde_json::from_value::<Exclusions>(serde_json::json!({
            "directories": ["Generated", "src.c"], "paths": ["SDK/Test"],
            "fileSuffixes": [".INC", "_generated.c"], "generatedFonts": false
        })).unwrap().normalized();
        for file in ["a/GENERATED/b.c", "sdk/test/x/y.h", "test.inc", "foo_GENERATED.C", "src.c/a.h"] {
            assert!(custom.ignores(file, false), "{file}");
        }
        for file in ["src.c", "build/a.c", "src/sdk/test/a.h", "sdk/tests/a.h", "lv_font_24.c", "test.xml"] {
            assert!(!custom.ignores(file, false), "{file}");
        }
        assert!(custom.ignores("sdk/test", true));
        assert!(!custom.ignores("folder.inc", true));
    }

    #[test]
    fn legacy_projects_are_left_intact() {
        let dir = std::env::temp_dir().join(format!("si-scope-home-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".si")).unwrap();
        std::fs::write(dir.join(".si/config.json"), r#"{"include":["src"],"exclude":[]}"#).unwrap();
        assert!(Scope::load(&dir).include.is_empty());
        assert!(dir.join(".si/config.json").is_file() && !dir.join(".source-onsight").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_longest_enclosing_rule_decides() {
        let all = scope(&[], &[]);
        assert!(all.contains("bfd/elf.c") && all.contains("x.c") && !all.contains(".git/x.c") && !all.contains("a/.si/b.c"));

        let some = scope(&["bfd", "include/elf"], &["bfd/doc", "ld"]);
        assert!(some.contains("bfd/elf.c") && some.contains("include/elf/arm.h"));
        assert!(!some.contains("bfd/doc/chew.c") && !some.contains("ld/ld.c") && !some.contains("gas/as.c") && !some.contains("include/ansidecl.h"));
        assert!(!some.contains("bfdx/a.c"), "a name that merely starts the same");

        let carve = scope(&["bfd/doc/keep"], &["bfd"]);
        assert!(carve.contains("bfd/doc/keep/a.c") && !carve.contains("bfd/elf.c") && !carve.contains("gas/as.c"));
        // The walk has to go through excluded `bfd` to reach `bfd/doc/keep`.
        assert!(carve.reaches("bfd") && carve.reaches("bfd/doc") && !carve.reaches("gas"));

        // Start from nothing, then bring folders back.
        let none = scope(&[], &["."]);
        assert!(!none.contains("x.c") && !none.contains("bfd/elf.c") && !none.reaches("bfd"));
        let one = scope(&["bfd"], &["."]);
        assert!(one.contains("bfd/elf.c") && !one.contains("x.c") && !one.contains("gas/as.c") && one.reaches("bfd"));

        let without = scope(&[], &["testsuite"]);
        assert!(without.contains("gas/as.c") && !without.contains("testsuite/a.c") && without.reaches("gas"));
    }

    #[test]
    fn it_is_kept_in_the_tree() {
        let dir = std::env::temp_dir().join(format!("si-scope-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(Scope::load(&dir), Scope::default());
        scope(&["b\\", "/a/"], &["a/x"]).save(&dir).unwrap();
        assert_eq!(Scope::load(&dir), scope(&["a", "b"], &["a/x"]));
        std::fs::write(Scope::config_path(&dir), "not json").unwrap();
        assert_eq!(Scope::load(&dir), Scope::default());
        assert!(Scope::default().save(&dir).is_err());
        assert_eq!(std::fs::read_to_string(Scope::config_path(&dir)).unwrap(), "not json");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
