//! `search`: lines holding the query (or all the words), case-insensitive, grouped by file and by the enclosing
//! function or class, with a little context, without what the chat was already shown, inside a character budget.
//!
//! The selection rules match `pickLines` in codeTools.ts (the Node fallback): change both together.

use crate::glob::Filter;
use crate::json::{n, obj, s, Json};
use crate::outline::{self, Sym};
use crate::walk::walk;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;

/// Bigger files are skipped by a search (a file asked for by name may be up to `MAX_NAMED`).
const MAX_FILE: usize = 1024 * 1024;
pub const MAX_NAMED: usize = 2 * 1024 * 1024;
const MAX_MATCH_LINES: usize = 2000;
const SEEN_LISTED: usize = 8;
const TEXT_CLIP: usize = 300;

pub enum Content {
    /// Empty, too big or unreadable.
    Skip,
    Binary,
    Text(Vec<u8>),
}

pub fn read(path: &Path, limit: usize) -> Content {
    let Ok(mut f) = File::open(path) else { return Content::Skip };
    let mut buf = Vec::with_capacity(16 * 1024);
    if Read::by_ref(&mut f).take(16 * 1024).read_to_end(&mut buf).is_err() || buf.is_empty() {
        return Content::Skip;
    }
    if buf[..buf.len().min(1024)].contains(&0) {
        return Content::Binary;
    }
    if buf.len() == 16 * 1024 && f.take((limit + 1 - buf.len()) as u64).read_to_end(&mut buf).is_err() {
        return Content::Skip;
    }
    if buf.len() > limit {
        return Content::Skip;
    }
    Content::Text(buf)
}

fn utf8(buf: Vec<u8>) -> String {
    String::from_utf8(buf).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

struct Needles {
    words: Vec<String>,
    ascii: bool,
}

impl Needles {
    fn new(words: Vec<String>) -> Needles {
        let ascii = words.iter().all(|w| w.is_ascii());
        let words = words.into_iter().map(|w| if ascii { w.to_ascii_lowercase() } else { w.to_lowercase() }).collect();
        Needles { words, ascii }
    }
    fn lower(&self, mut text: String) -> String {
        if self.ascii {
            text.make_ascii_lowercase();
            text
        } else {
            text.to_lowercase()
        }
    }
    /// The 1-based lines that hold every word.
    fn lines(&self, text: String) -> Vec<usize> {
        let low = self.lower(text);
        if !self.words.iter().all(|w| low.contains(w.as_str())) {
            return Vec::new();
        }
        low.split('\n').enumerate().filter(|(_, l)| self.words.iter().all(|w| l.contains(w.as_str()))).map(|(i, _)| i + 1).collect()
    }
}

enum Found {
    Looked,
    Hit { rel: String, path: std::path::PathBuf, total: usize },
}

struct Line {
    n: usize,
    text: String,
    is_match: bool,
    symbol: Option<usize>,
}

fn enclosing(syms: &[Sym], line: usize) -> Option<usize> {
    let mut best: Option<usize> = None;
    for (i, sym) in syms.iter().enumerate() {
        if sym.start < line && sym.end + 1 >= line && best.is_none_or(|b| sym.depth > syms[b].depth) {
            best = Some(i);
        }
    }
    best
}

fn clip(t: &str) -> String {
    match t.char_indices().nth(TEXT_CLIP) {
        Some((i, _)) => t[..i].to_string(),
        None => t.to_string(),
    }
}

pub fn search(input: &Json) -> Result<Json, String> {
    let root = Path::new(input.get("root").and_then(Json::str).ok_or("root is missing")?);
    let start = input.get("start").and_then(Json::str).map_or(root, Path::new);
    let mut words = input.get("words").map(Json::strings).unwrap_or_default();
    if let Some(q) = input.get("query").and_then(Json::str) {
        words.push(q.to_string()); // a literal: the whole text on one line
    }
    words.retain(|w| !w.trim().is_empty());
    words.truncate(12);
    if words.is_empty() {
        return Err("query or words is missing".into());
    }
    let number = |key: &str, d: usize, lo: usize, hi: usize| input.get(key).and_then(Json::num).map_or(d, |v| (v.max(0.0) as usize).clamp(lo, hi));
    let max_files = number("max_files", 8, 1, 100);
    let per_file = number("per_file", 4, 1, 50);
    let context = number("context", 1, 0, 2);
    let max_chars = number("max_chars", 12_000, 200, 200_000);
    let filter = Filter::new(&input.get("include").map(Json::strings).unwrap_or_default(), &input.get("exclude").map(Json::strings).unwrap_or_default());
    // Line ranges this chat was already shown, per file.
    let seen: Vec<(String, Vec<(usize, usize)>)> = match input.get("seen") {
        Some(Json::Obj(items)) => items
            .iter()
            .map(|(rel, v)| {
                let ranges = v.arr().unwrap_or(&[]).iter().filter_map(|r| match r.arr() {
                    Some([a, b]) => Some((a.num()?.max(0.0) as usize, b.num()?.max(0.0) as usize)),
                    _ => None,
                });
                (rel.clone(), ranges.collect())
            })
            .collect(),
        _ => Vec::new(),
    };

    let needles = Needles::new(words);
    let named = start.is_file();
    let limit = if named { MAX_NAMED } else { MAX_FILE };
    let found = walk(root, start, &filter, |path, rel, out| match read(path, limit) {
        Content::Skip => {}
        Content::Binary => out.push(Found::Looked),
        Content::Text(buf) => {
            let total = needles.lines(utf8(buf)).len();
            out.push(Found::Looked);
            if total > 0 {
                out.push(Found::Hit { rel: rel.to_string(), path: path.to_path_buf(), total });
            }
        }
    })?;
    let searched = found.iter().filter(|f| matches!(f, Found::Looked)).count();
    let mut hits: Vec<(String, std::path::PathBuf, usize)> = found
        .into_iter()
        .filter_map(|f| match f {
            Found::Hit { rel, path, total } => Some((rel, path, total)),
            Found::Looked => None,
        })
        .collect();
    hits.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));

    let mut files = Vec::new();
    let mut used = 0usize;
    let mut cut = false;
    for (rel, path, _) in hits.iter().take(max_files) {
        let Content::Text(buf) = read(path, limit) else { continue };
        let size = buf.len();
        let text = utf8(buf);
        let mut matched = needles.lines(text.clone());
        let total = matched.len();
        matched.truncate(MAX_MATCH_LINES);
        let all: Vec<&str> = text.split('\n').collect();
        let syms = outline::outline(rel, &text);
        let ranges = seen.iter().find(|(r, _)| r == rel).map(|(_, v)| v.as_slice()).unwrap_or(&[]);
        let is_seen = |line: usize| ranges.iter().any(|&(a, b)| a <= line && line <= b);
        let shown: Vec<usize> = matched.iter().copied().filter(|&m| !is_seen(m)).take(per_file).collect();
        let listed: Vec<usize> = matched.iter().copied().filter(|&m| is_seen(m)).take(SEEN_LISTED).collect();
        let mut picked: BTreeMap<usize, Line> = BTreeMap::new();
        for &m in &shown {
            picked.insert(m, Line { n: m, text: clip(outline::trim(all[m - 1])), is_match: true, symbol: enclosing(&syms, m) });
        }
        for &m in &shown {
            let symbol = enclosing(&syms, m);
            for k in m.saturating_sub(context).max(1)..=(m + context).min(all.len()) {
                let t = outline::trim(all[k - 1]);
                if !t.is_empty() && !is_seen(k) {
                    picked.entry(k).or_insert_with(|| Line { n: k, text: clip(t), is_match: false, symbol });
                }
            }
        }
        // The budget: a rough count of what this file adds to the answer.
        let cost = |l: &Line| l.text.chars().count().min(150) + 8 + l.symbol.filter(|_| l.is_match).map_or(0, |i| syms[i].name.chars().count() + 30);
        let head = rel.chars().count() + 30 + if listed.is_empty() { 0 } else { 30 + listed.len() * 7 };
        let whole = head + picked.values().map(&cost).sum::<usize>();
        let mut lines: Vec<Line> = picked.into_values().collect();
        if used + whole > max_chars {
            cut = true;
            if !files.is_empty() {
                break;
            }
            // Even the first file is too much: keep the lines that fit.
            let mut sum = head;
            let fit = lines.iter().take_while(|l| {
                sum += cost(l);
                sum <= max_chars
            });
            let fit = fit.count();
            lines.truncate(fit);
        }
        used += whole.min(max_chars);
        // Consecutive lines of the same function or class form a group.
        let mut groups: Vec<(Option<usize>, Vec<Json>)> = Vec::new();
        for l in lines {
            let json = obj(vec![("n", n(l.n)), ("text", s(l.text)), ("match", Json::Bool(l.is_match))]);
            match groups.last_mut() {
                Some((sym, items)) if *sym == l.symbol => items.push(json),
                _ => groups.push((l.symbol, vec![json])),
            }
        }
        let groups = groups
            .into_iter()
            .map(|(sym, items)| {
                let symbol = sym.map_or(Json::Null, |i| obj(vec![("kind", s(syms[i].kind.clone())), ("name", s(syms[i].name.clone())), ("start", n(syms[i].start + 1)), ("end", n(syms[i].end + 1))]));
                obj(vec![("symbol", symbol), ("lines", Json::Arr(items))])
            })
            .collect();
        files.push(obj(vec![("path", s(rel.clone())), ("total", n(total)), ("size", n(size)), ("groups", Json::Arr(groups)), ("seen", Json::Arr(listed.into_iter().map(n).collect()))]));
    }
    Ok(obj(vec![("ok", Json::Bool(true)), ("searched", n(searched)), ("matched", n(hits.len())), ("cut", Json::Bool(cut)), ("files", Json::Arr(files))]))
}

/// `outline`: the symbols of one file (the caller has already checked the path is inside the project).
pub fn file_outline(input: &Json) -> Result<Json, String> {
    let path = Path::new(input.get("path").and_then(Json::str).ok_or("path is missing")?);
    let buf = match read(path, MAX_NAMED) {
        Content::Text(buf) => buf,
        Content::Binary => return Err("binary".into()),
        Content::Skip if std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() == 0) => Vec::new(),
        Content::Skip => return Err("the file cannot be read here (missing or too big)".into()),
    };
    let text = utf8(buf);
    let shown = path.to_string_lossy();
    let symbols = outline::outline(&shown, &text)
        .into_iter()
        .map(|m| obj(vec![("start", n(m.start)), ("end", n(m.end)), ("depth", n(m.depth)), ("kind", s(m.kind)), ("name", s(m.name))]))
        .collect();
    // `chars` counts as JavaScript does, so the size line reads the same from both implementations.
    Ok(obj(vec![("ok", Json::Bool(true)), ("lines", n(text.split('\n').count())), ("chars", n(text.encode_utf16().count())), ("symbols", Json::Arr(symbols))]))
}

/// `files`: files matching a glob, the most recently changed first.
pub fn files(input: &Json) -> Result<Json, String> {
    let root = Path::new(input.get("root").and_then(Json::str).ok_or("root is missing")?);
    let start = input.get("start").and_then(Json::str).map_or(root, Path::new);
    let filter = Filter::new(&input.get("glob").map(Json::strings).unwrap_or_default(), &input.get("exclude").map(Json::strings).unwrap_or_default());
    let max = input.get("max").and_then(Json::num).map_or(50, |v| (v.max(1.0) as usize).min(2000));
    let mut found = walk(root, start, &filter, |path, rel, out| {
        if let Ok(m) = std::fs::metadata(path) {
            let changed = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
            out.push((changed, rel.to_string(), m.len()));
        }
    })?;
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let total = found.len();
    let list = found.into_iter().take(max).map(|(t, rel, size)| obj(vec![("path", s(rel)), ("mtime_ms", Json::Num(t as f64)), ("size", Json::Num(size as f64))])).collect();
    Ok(obj(vec![("ok", Json::Bool(true)), ("total", n(total)), ("files", Json::Arr(list))]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::parse;
    use std::fs;
    use std::path::PathBuf;

    /// A throwaway project, removed when the test ends.
    struct Tree(PathBuf);
    impl Tree {
        fn new(name: &str, files: &[(&str, &str)]) -> Tree {
            let root = std::env::temp_dir().join(format!("opscode-ctx-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            for (rel, text) in files {
                let path = root.join(rel);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(path, text).unwrap();
            }
            Tree(root)
        }
        fn ask(&self, extra: &str) -> Json {
            let root = Json::Str(self.0.to_string_lossy().into_owned()).render();
            search(&parse(&format!("{{\"root\":{root},{extra}}}")).unwrap()).unwrap()
        }
    }
    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn paths(r: &Json) -> Vec<String> {
        r.get("files").unwrap().arr().unwrap().iter().map(|f| f.get("path").unwrap().str().unwrap().to_string()).collect()
    }

    #[test]
    fn skips_ignored_dependency_binary_and_huge_files() {
        let huge = "needle\n".repeat(200_000);
        let t = Tree::new(
            "skip",
            &[
                (".gitignore", "secret.txt\ngen/\n"),
                ("src/a.ts", "export function run() {\n  return needle;\n}\n"),
                ("secret.txt", "needle"),
                ("gen/x.ts", "needle"),
                ("sub/.gitignore", "*.log\n"),
                ("sub/a.log", "needle"),
                ("node_modules/m/i.js", "needle"),
                ("build/o.js", "needle"),
                ("dist/o.js", "needle"),
                ("bin.dat", "needle\0\0"),
                ("huge.txt", &huge),
            ],
        );
        let r = t.ask("\"query\":\"NEEDLE\"");
        assert_eq!(paths(&r), vec!["src/a.ts"]);
        assert_eq!(r.get("matched").unwrap().num(), Some(1.0));
        let group = &r.get("files").unwrap().arr().unwrap()[0].get("groups").unwrap().arr().unwrap()[0];
        assert_eq!(group.get("symbol").unwrap().get("name").unwrap().str(), Some("run"));
        assert_eq!(group.get("lines").unwrap().arr().unwrap().len(), 3);
    }

    #[test]
    fn words_globs_seen_and_budget() {
        let long = (0..40).map(|i| format!("const value{i} = alpha + beta; // {}\n", "x".repeat(100))).collect::<String>();
        let t = Tree::new("words", &[("a.ts", "beta then alpha\nalpha only\n"), ("b.md", "alpha beta\n"), ("many/long.ts", &long)]);
        let r = t.ask("\"words\":[\"alpha\",\"beta\"],\"include\":\"*.{ts,md}\",\"exclude\":\"many\"");
        assert_eq!(paths(&r), vec!["a.ts", "b.md"]);
        let r = t.ask("\"query\":\"alpha\",\"include\":[\"a.ts\"],\"context\":0,\"seen\":{\"a.ts\":[[1,1]]}");
        let f = &r.get("files").unwrap().arr().unwrap()[0];
        assert_eq!(f.get("seen").unwrap().render(), "[1]");
        assert!(!f.get("groups").unwrap().render().contains("beta then"));
        let r = t.ask("\"query\":\"alpha\",\"max_chars\":300");
        assert_eq!(r.get("cut"), Some(&Json::Bool(true)));
        assert!(r.render().len() < 900, "{}", r.render().len());
    }

    #[test]
    fn a_start_outside_the_root_is_refused() {
        let t = Tree::new("outside", &[("a.ts", "x")]);
        let root = Json::Str(t.0.to_string_lossy().into_owned()).render();
        assert!(search(&parse(&format!("{{\"root\":{root},\"start\":\"/etc\",\"query\":\"x\"}}")).unwrap()).is_err());
    }
}
