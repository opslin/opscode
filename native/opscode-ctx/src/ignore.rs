//! A small `.gitignore` reader: plain names, `dir/`, `*.ext`, leading `/`, paths with `/`, `**/`, and `!` (the last
//! matching line wins, and a folder that is ignored is not entered, as in git). Not read: `.git/info/exclude`, the
//! user's global ignore file, and ignore files above the project folder.

use crate::glob;
use std::sync::Arc;

#[derive(Debug)]
struct Rule {
    pattern: String,
    negated: bool,
    dir_only: bool,
    /// Matched against the path from the ignore file's folder; otherwise against the name alone.
    anchored: bool,
    /// Written with a leading `**/`: the path may start at any folder.
    any_depth: bool,
}

/// The rules of one folder's `.gitignore`, on top of the folders above it.
pub struct Layer {
    /// The folder, from the project root, with a trailing `/` ("" for the root).
    base: String,
    rules: Vec<Rule>,
    parent: Rules,
}

pub type Rules = Option<Arc<Layer>>;

fn parse(line: &str) -> Option<Rule> {
    let mut p = line.trim_end_matches(['\r', ' ', '\t']);
    if p.is_empty() || p.starts_with('#') {
        return None;
    }
    let negated = p.starts_with('!');
    if negated {
        p = &p[1..];
    }
    let dir_only = p.ends_with('/');
    p = p.trim_end_matches('/');
    let mut anchored = false;
    let mut any_depth = false;
    if let Some(rest) = p.strip_prefix("**/") {
        p = rest;
        any_depth = true;
    } else if let Some(rest) = p.strip_prefix('/') {
        p = rest;
        anchored = true;
    }
    if p.contains('/') {
        anchored = true;
    }
    if p.is_empty() {
        return None;
    }
    Some(Rule { pattern: p.to_string(), negated, dir_only, anchored, any_depth })
}

/// The rules for a folder whose `.gitignore` holds `text`.
pub fn add(parent: &Rules, base: &str, text: &str) -> Rules {
    let rules: Vec<Rule> = text.lines().filter_map(parse).take(2000).collect();
    if rules.is_empty() {
        return parent.clone();
    }
    Some(Arc::new(Layer { base: base.to_string(), rules, parent: parent.clone() }))
}

/// Whether a path (from the project root) is ignored. The deepest file's last matching line decides.
pub fn ignored(rules: &Rules, rel: &str, is_dir: bool) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    let mut at = rules;
    while let Some(layer) = at {
        let local = rel.strip_prefix(layer.base.as_str()).unwrap_or(rel);
        for r in layer.rules.iter().rev() {
            if r.dir_only && !is_dir {
                continue;
            }
            let p = r.pattern.as_bytes();
            let hit = if !r.anchored {
                glob::matches(p, name.as_bytes())
            } else if r.any_depth {
                glob::matches(p, local.as_bytes()) || local.match_indices('/').any(|(i, _)| glob::matches(p, local[i + 1..].as_bytes()))
            } else {
                glob::matches(p, local.as_bytes())
            };
            if hit {
                return !r.negated;
            }
        }
        at = &layer.parent;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn common_forms() {
        let r = add(&None, "", "# note\nsecret.txt\nlogs/\n*.snap\n/only-root.md\nsrc/gen\n**/tmp/cache\n");
        assert!(ignored(&r, "secret.txt", false));
        assert!(ignored(&r, "a/b/secret.txt", false));
        assert!(ignored(&r, "logs", true));
        assert!(!ignored(&r, "logs", false));
        assert!(ignored(&r, "x/y.snap", false));
        assert!(ignored(&r, "only-root.md", false));
        assert!(!ignored(&r, "a/only-root.md", false));
        assert!(ignored(&r, "src/gen", true));
        assert!(!ignored(&r, "lib/src/gen", true));
        assert!(ignored(&r, "a/b/tmp/cache", true));
        assert!(!ignored(&r, "src/main.ts", false));
    }

    #[test]
    fn negation_and_nested_files() {
        let top = add(&None, "", "*\n!*/\n!*.ts\n");
        assert!(!ignored(&top, "src", true));
        assert!(!ignored(&top, "src/a.ts", false));
        assert!(ignored(&top, "src/a.js", false));
        let sub = add(&add(&None, "", "*.log\n"), "app/", "!keep.log\n/local\n");
        assert!(!ignored(&sub, "app/keep.log", false));
        assert!(ignored(&sub, "app/other.log", false));
        assert!(ignored(&sub, "app/local", false));
        assert!(!ignored(&sub, "app/x/local", false));
    }
}
