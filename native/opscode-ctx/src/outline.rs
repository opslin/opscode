//! The symbols of a code file (start, end, nesting depth, kind, name) from simple per-language line patterns.
//!
//! This is a line-for-line port of `outlineOf` in src/runtime/codeTools.ts (the Node fallback): the same patterns, the
//! same brace scanner, the same indentation fallback, so both give the model the same text. Change both together
//! (scripts/test-ctx.mjs compares them on this repository).

#[derive(Clone, Debug)]
pub struct Sym {
    /// 0-based first and last line.
    pub start: usize,
    pub end: usize,
    pub depth: usize,
    pub kind: String,
    pub name: String,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Lang {
    Ts,
    Dart,
    Py,
    Swift,
    Jvm,
    Go,
    Rust,
    Md,
    Yaml,
    Css,
    None,
}

pub fn lang_of(path: &str) -> Lang {
    let name = path.rsplit('/').next().unwrap_or(path);
    let ext = match name.rfind('.') {
        Some(i) if i > 0 => name[i + 1..].to_ascii_lowercase(),
        _ => return Lang::None,
    };
    match ext.as_str() {
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "vue" | "svelte" => Lang::Ts,
        "dart" => Lang::Dart,
        "py" => Lang::Py,
        "swift" => Lang::Swift,
        "kt" | "kts" | "java" | "scala" => Lang::Jvm,
        "go" => Lang::Go,
        "rs" => Lang::Rust,
        "md" | "markdown" => Lang::Md,
        "yml" | "yaml" => Lang::Yaml,
        "css" | "scss" => Lang::Css,
        _ => Lang::None,
    }
}

const CONTROL: &[&str] = &["if", "for", "while", "switch", "catch", "else", "return", "function", "new", "await", "throw", "do", "try", "with", "elif", "when", "super", "this", "typeof", "constructor_"];
const CONTAINER: &[&str] = &["class", "interface", "enum", "mixin", "extension", "struct", "protocol", "object", "actor", "trait", "impl", "mod", "namespace", "record", "union"];
const NEEDS_BODY: &[&str] = &["function", "func", "fn", "class", "interface", "enum", "namespace", "method", "constructor", "struct", "impl", "protocol", "extension", "mixin", "object", "record", "union", "mod", "trait", "actor", "section"];

fn is_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}
fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}
fn is_ident(c: char) -> bool {
    is_word(c) || c == '$'
}

/// A position in one line, with the few pattern steps the symbol patterns need.
#[derive(Clone, Copy)]
struct Cur<'a> {
    s: &'a str,
    i: usize,
}

impl<'a> Cur<'a> {
    fn new(s: &'a str) -> Cur<'a> {
        Cur { s, i: 0 }
    }
    fn rest(&self) -> &'a str {
        &self.s[self.i..]
    }
    fn lit(&mut self, l: &str) -> bool {
        if self.rest().starts_with(l) {
            self.i += l.len();
            true
        } else {
            false
        }
    }
    /// `\s*`; true when at least one space was there.
    fn ws(&mut self) -> bool {
        let r = self.rest();
        let n = r.len() - r.trim_start_matches(is_space).len();
        self.i += n;
        n > 0
    }
    /// `word\s+`, or nothing.
    fn kw(&mut self, w: &str) -> bool {
        let save = *self;
        if self.lit(w) && self.ws() {
            return true;
        }
        *self = save;
        false
    }
    /// The first of these keywords that is here (`(a|b)\s+`).
    fn one<'w>(&mut self, words: &[&'w str]) -> Option<&'w str> {
        words.iter().find(|w| self.kw(w)).copied()
    }
    /// `(?:(?:a|b)\s+)*`
    fn many(&mut self, words: &[&str]) {
        while self.one(words).is_some() {}
    }
    fn run(&mut self, pred: impl Fn(char) -> bool) -> &'a str {
        let r = self.rest();
        let n = r.find(|c| !pred(c)).unwrap_or(r.len());
        self.i += n;
        &r[..n]
    }
    fn name(&mut self, pred: impl Fn(char) -> bool) -> Option<String> {
        let w = self.run(pred);
        (!w.is_empty()).then(|| w.to_string())
    }
    fn ident(&mut self) -> Option<String> {
        self.name(is_ident)
    }
    /// An optional `<...>` without a nested `>`.
    fn angle(&mut self) -> bool {
        if self.rest().starts_with('<') {
            if let Some(at) = self.rest().find('>') {
                self.i += at + 1;
                return true;
            }
        }
        false
    }
    /// An optional `: type` (without "=") before an "=".
    fn annotation(&mut self) {
        if self.rest().starts_with(':') {
            if let Some(at) = self.rest().find('=') {
                if at > 1 {
                    self.i += at;
                }
            }
        }
    }
    /// `\s*(?:<[^>]*>)?\s*\(`
    fn call_open(&mut self) -> bool {
        self.ws();
        self.angle();
        self.ws();
        self.lit("(")
    }
}

type Hit = Option<(String, String)>;
fn hit(kind: &str, name: String) -> Hit {
    Some((kind.to_string(), name))
}

/// `(?:async\s*)?(?:<[^>]*>\s*)?` then `(`, and with `arrow` also `name =>` or `function`.
fn arrow_value(c: Cur, arrow: bool) -> bool {
    let tail = |mut c: Cur| -> bool {
        let plain = |mut c: Cur| -> bool {
            if c.rest().starts_with('(') {
                return true;
            }
            if !arrow {
                return false;
            }
            if let Some(after) = c.rest().strip_prefix("function") {
                if !after.chars().next().is_some_and(is_word) {
                    return true;
                }
            }
            c.ident().is_some() && {
                c.ws();
                c.lit("=>")
            }
        };
        let before = c;
        if c.angle() {
            c.ws();
            if plain(c) {
                return true;
            }
        }
        plain(before)
    };
    let mut a = c;
    if a.lit("async") {
        a.ws();
        if tail(a) {
            return true;
        }
    }
    tail(c)
}

/// `^(?:export\s+)?(?:const|let|var)\s+name\s*(?::[^=]+)?=` and what follows it.
fn binding(t: &str) -> Option<(String, Cur<'_>)> {
    let mut c = Cur::new(t);
    c.kw("export");
    c.one(&["const", "let", "var"])?;
    let name = c.ident()?;
    c.ws();
    c.annotation();
    if !c.lit("=") {
        return None;
    }
    c.ws();
    Some((name, c))
}

fn rust_fn(t: &str) -> Hit {
    let mut c = Cur::new(t);
    rust_pub(&mut c);
    c.kw("async");
    c.kw("unsafe");
    c.kw("const");
    if c.kw("fn") {
        return c.name(is_word).and_then(|n| hit("fn", n));
    }
    None
}
fn rust_pub(c: &mut Cur) {
    let save = *c;
    if c.lit("pub") {
        if c.rest().starts_with('(') {
            if let Some(at) = c.rest().find(')') {
                c.i += at + 1;
            }
        }
        if c.ws() {
            return;
        }
    }
    *c = save;
}

/// Dart annotations: `(?:@\w+(?:\([^)]*\))?\s+)*`
fn dart_annotations(c: &mut Cur) {
    loop {
        let save = *c;
        if c.lit("@") && !c.run(is_word).is_empty() {
            if c.rest().starts_with('(') {
                if let Some(at) = c.rest().find(')') {
                    c.i += at + 1;
                }
            }
            if c.ws() {
                continue;
            }
        }
        *c = save;
        return;
    }
}
/// `(?:@\w+\s+)*`
fn at_words(c: &mut Cur) {
    loop {
        let save = *c;
        if c.lit("@") && !c.run(is_word).is_empty() && c.ws() {
            continue;
        }
        *c = save;
        return;
    }
}
/// A Dart name after as many type words as still leave `name(` (at least `min` of them).
fn dart_typed(mut c: Cur, min: usize, dotted: bool) -> Option<String> {
    let mut spots = vec![c];
    loop {
        let w = c.run(|ch| is_word(ch) || matches!(ch, '<' | '>' | '?' | ',' | '.' | '[' | ']'));
        if w.is_empty() || !c.ws() {
            break;
        }
        spots.push(c);
        if spots.len() > 40 {
            break;
        }
    }
    for k in (min..spots.len()).rev() {
        let mut c = spots[k];
        if !c.rest().starts_with(|ch: char| ch.is_ascii_alphabetic() || ch == '_') {
            continue;
        }
        let name = c.run(|ch| is_word(ch) || (dotted && ch == '.')).to_string();
        if c.call_open() {
            return Some(name);
        }
    }
    None
}
/// Whether the line starts with one of these words (`^(?:a|b)\b`).
fn starts_word(t: &str, words: &[&str]) -> bool {
    words.iter().any(|w| t.strip_prefix(w).is_some_and(|r| !r.chars().next().is_some_and(is_word)))
}

/// `fun <T> Receiver.name(` after the modifiers.
fn jvm_fun(t: &str, mods: &[&str], kind: &str) -> Hit {
    let mut c = Cur::new(t);
    c.many(mods);
    if !c.kw("fun") {
        return None;
    }
    if c.angle() {
        c.ws();
    }
    let run = c.run(|ch| is_ident(ch) || matches!(ch, '.' | '<' | '>' | '?'));
    c.ws();
    if !c.lit("(") {
        return None;
    }
    let name = match run.rfind('.') {
        Some(i) if !run[..i].contains('$') => &run[i + 1..],
        Some(_) => return None,
        None => run,
    };
    if name.is_empty() || !name.chars().all(is_ident) {
        return None;
    }
    hit(kind, name.to_string())
}

fn top(lang: Lang, t: &str, next: Option<&str>) -> Hit {
    match lang {
        Lang::Ts => {
            let mut c = Cur::new(t);
            c.kw("export");
            c.kw("default");
            c.kw("declare");
            c.kw("async");
            if c.lit("function") {
                c.lit("*");
                if c.ws() {
                    if let Some(n) = c.ident() {
                        return hit("function", n);
                    }
                }
            }
            let mut c = Cur::new(t);
            c.kw("export");
            c.kw("default");
            c.kw("abstract");
            if c.kw("class") {
                if let Some(n) = c.ident() {
                    return hit("class", n);
                }
            }
            let mut c = Cur::new(t);
            c.kw("export");
            c.kw("declare");
            c.kw("const");
            if let Some(kind) = c.one(&["interface", "type", "enum", "namespace"]) {
                if let Some(n) = c.ident() {
                    return hit(kind, n);
                }
            }
            if let Some((name, c)) = binding(t) {
                if arrow_value(c, true) {
                    return hit("function", name);
                }
                if c.rest().is_empty() {
                    if let Some(next) = next {
                        let mut d = Cur::new(next);
                        d.ws();
                        if arrow_value(d, false) {
                            return hit("function", name);
                        }
                    }
                }
            }
            let mut c = Cur::new(t);
            c.kw("export");
            if c.kw("const") && c.rest().starts_with(|ch: char| ch.is_ascii_uppercase()) {
                let n = c.run(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == '_').to_string();
                c.ws();
                if n.len() >= 3 && c.lit("=") {
                    return hit("const", n);
                }
            }
            None
        }
        Lang::Dart => {
            let mut c = Cur::new(t);
            c.many(&["abstract", "final", "base", "sealed", "interface"]);
            if let Some(kind) = c.one(&["class", "mixin", "extension", "enum", "typedef"]) {
                if let Some(n) = c.ident() {
                    return hit(kind, n);
                }
            }
            let mut c = Cur::new(t);
            dart_annotations(&mut c);
            let name = dart_typed(c, 1, false)?;
            if CONTROL.contains(&name.as_str()) || starts_word(t, &["return", "await", "throw", "if", "for", "while", "switch", "else", "final", "const", "var"]) {
                return None;
            }
            hit("function", name)
        }
        Lang::Swift => {
            let mut c = Cur::new(t);
            c.many(&["public", "private", "internal", "fileprivate", "open", "final"]);
            if let Some(kind) = c.one(&["class", "struct", "enum", "protocol", "extension", "actor"]) {
                if let Some(n) = c.name(|ch| is_ident(ch) || ch == '.') {
                    return hit(kind, n);
                }
            }
            let mut c = Cur::new(t);
            at_words(&mut c);
            c.many(&["public", "private", "internal", "fileprivate", "open", "static"]);
            if c.kw("func") {
                return c.ident().and_then(|n| hit("function", n));
            }
            None
        }
        Lang::Jvm => {
            let mut c = Cur::new(t);
            c.many(&["public", "private", "protected", "internal", "abstract", "final", "open", "data", "sealed", "static", "inner"]);
            if let Some(kind) = c.one(&["class", "interface", "object", "enum", "record"]) {
                if let Some(n) = c.ident() {
                    return hit(kind, n);
                }
            }
            jvm_fun(t, &["public", "private", "protected", "internal", "override", "open", "suspend", "inline"], "function")
        }
        Lang::Go => {
            let mut c = Cur::new(t);
            if c.kw("func") {
                if c.rest().starts_with('(') {
                    if let Some(at) = c.rest().find(')') {
                        c.i += at + 1;
                        c.ws();
                    }
                }
                if let Some(n) = c.ident() {
                    return hit("func", n);
                }
            }
            let mut c = Cur::new(t);
            if c.kw("type") {
                let n = c.ident()?;
                if c.ws() {
                    for kind in ["struct", "interface"] {
                        if c.lit(kind) {
                            return hit(kind, n);
                        }
                    }
                }
            }
            None
        }
        Lang::Rust => {
            if let Some(h) = rust_fn(t) {
                return Some(h);
            }
            let mut c = Cur::new(t);
            rust_pub(&mut c);
            if let Some(kind) = c.one(&["struct", "enum", "trait", "mod", "union"]) {
                if let Some(n) = c.name(is_word) {
                    return hit(kind, n);
                }
            }
            let mut c = Cur::new(t);
            if c.lit("impl") {
                c.angle();
                if c.ws() {
                    let path = |ch: char| is_word(ch) || ch == ':';
                    let mut d = c;
                    if !d.run(|ch| path(ch) || ch == '<' || ch == '>').is_empty() && d.ws() && d.kw("for") {
                        if let Some(n) = d.name(path) {
                            return hit("impl", n);
                        }
                    }
                    return c.name(path).and_then(|n| hit("impl", n));
                }
            }
            None
        }
        _ => None,
    }
}

fn member(lang: Lang, t: &str, container: &str) -> Hit {
    if ["interface", "enum", "protocol", "trait"].contains(&container) {
        return None;
    }
    // The places a name can start after 0, 1, 2… modifiers; the most modifiers win (as a greedy pattern would).
    let spots = |t: &'_ str, mods: &[&str]| -> Vec<usize> {
        let mut c = Cur::new(t);
        let mut at = vec![0];
        while c.one(mods).is_some() {
            at.push(c.i);
        }
        at.reverse();
        at
    };
    match lang {
        Lang::Ts => {
            for i in spots(t, &["public", "private", "protected", "static", "async", "get", "set", "readonly", "override", "abstract", "declare"]) {
                let mut c = Cur { s: t, i };
                c.lit("*");
                let hash = if c.lit("#") { "#" } else { "" };
                if let Some(n) = c.ident() {
                    if c.call_open() {
                        let name = format!("{hash}{n}");
                        if CONTROL.contains(&name.as_str()) {
                            break;
                        }
                        return hit("method", name);
                    }
                }
            }
            for i in spots(t, &["public", "private", "protected", "static", "readonly", "override"]) {
                let mut c = Cur { s: t, i };
                let hash = if c.lit("#") { "#" } else { "" };
                if let Some(n) = c.ident() {
                    c.ws();
                    c.annotation();
                    if c.lit("=") {
                        c.ws();
                        let mut a = c;
                        let with_async = a.lit("async") && {
                            a.ws();
                            a.rest().starts_with('(')
                        };
                        if with_async || c.rest().starts_with('(') {
                            return hit("method", format!("{hash}{n}"));
                        }
                    }
                }
            }
            None
        }
        Lang::Dart => {
            let mut c = Cur::new(t);
            dart_annotations(&mut c);
            let name = dart_typed(c, 0, true)?;
            if CONTROL.contains(&name.as_str()) || starts_word(t, &["return", "await", "throw", "final", "const", "var", "late"]) {
                return None;
            }
            let kind = if name.starts_with(|ch: char| ch.is_ascii_uppercase()) { "constructor" } else { "method" };
            hit(kind, name)
        }
        Lang::Swift => {
            let mut c = Cur::new(t);
            at_words(&mut c);
            c.many(&["public", "private", "internal", "fileprivate", "open", "static", "class", "override", "mutating"]);
            if c.kw("func") {
                if let Some(n) = c.ident() {
                    return hit("method", n);
                }
            }
            let mut c = Cur::new(t);
            c.one(&["public", "private"]);
            if c.lit("init") {
                c.ws();
                if c.rest().starts_with(['?', '(']) {
                    return hit("method", "init".to_string());
                }
            }
            None
        }
        Lang::Jvm => {
            if let Some(h) = jvm_fun(t, &["public", "private", "protected", "internal", "override", "open", "suspend", "inline", "static", "final", "abstract", "synchronized"], "method") {
                return Some(h);
            }
            // Java: modifiers, a type, then the name.
            let mods = ["public", "private", "protected", "static", "final", "abstract", "synchronized"];
            let mut c = Cur::new(t);
            c.one(&mods)?;
            c.many(&mods);
            let before = c;
            if c.angle() && !c.ws() {
                c = before;
            }
            let open = c.rest().find('(')?;
            let seg = c.rest()[..open].trim_end_matches(is_space);
            let start = seg.rfind(|ch: char| !is_ident(ch)).map(|i| i + seg[i..].chars().next().map_or(1, char::len_utf8))?;
            let (kind_part, name) = seg.split_at(start);
            let typed = kind_part.chars().count() >= 2
                && kind_part.ends_with(is_space)
                && kind_part.chars().all(|ch| is_word(ch) || is_space(ch) || matches!(ch, '<' | '>' | '[' | ']' | ',' | '.' | '?'));
            if !typed || name.is_empty() || CONTROL.contains(&name) {
                return None;
            }
            hit("method", name.to_string())
        }
        Lang::Rust => rust_fn(t),
        _ => None,
    }
}

/// Brace and parenthesis depth at the start and end of every line (strings, comments and template literals skipped).
struct Depth {
    bs: Vec<i64>,
    be: Vec<i64>,
    /// The deepest brace level reached on the line.
    bm: Vec<i64>,
    ps: Vec<i64>,
    pe: Vec<i64>,
    /// The line ends inside a template literal.
    tp: Vec<bool>,
    /// False when braces do not balance: the outline then falls back to indentation.
    ok: bool,
}

const RESTART: &[&str] = &["export ", "function ", "class ", "const ", "let ", "var ", "interface ", "type ", "enum ", "import ", "async function ", "abstract class ", "declare "];

fn scan_depth(lines: &[&str]) -> Depth {
    let mut d = Depth { bs: Vec::new(), be: Vec::new(), bm: Vec::new(), ps: Vec::new(), pe: Vec::new(), tp: Vec::new(), ok: false };
    let (mut brace, mut paren) = (0i64, 0i64);
    let (mut block, mut tpl_open) = (false, false);
    let mut tpl: Vec<i64> = Vec::new(); // brace depth at each open "${" inside a template literal
    let mut l: Vec<char> = Vec::new();
    for line in lines {
        // Well formatted code declares things at column 0 outside every brace: if the scanner was thrown off earlier, start again.
        if !tpl_open && !block && (brace != 0 || paren != 0) && RESTART.iter().any(|w| line.starts_with(w)) {
            brace = 0;
            paren = 0;
            tpl.clear();
        }
        d.bs.push(brace);
        d.ps.push(paren);
        l.clear();
        l.extend(line.chars());
        let mut maxb = brace;
        let mut quote: Option<char> = if tpl_open { Some('`') } else { None }; // only a template literal runs over lines
        let mut prev: Option<char> = None; // the last code character: tells a regex literal from a division
        let mut c = 0;
        while c < l.len() {
            let ch = l[c];
            let next = l.get(c + 1).copied();
            if block {
                if ch == '*' && next == Some('/') {
                    block = false;
                    c += 1;
                }
                c += 1;
                continue;
            }
            if quote.is_none() && ch == '/' && next != Some('/') && next != Some('*') && prev.is_none_or(|p| "(,=:[!&|?{;+-*%<>~^".contains(p)) {
                // A regex literal: skip to its closing slash; if there is none on the line it was a division.
                let mut k = c + 1;
                let mut class = false;
                let mut closed = None;
                while k < l.len() {
                    match l[k] {
                        '\\' => k += 1,
                        '[' => class = true,
                        ']' => class = false,
                        '/' if !class => {
                            closed = Some(k);
                            break;
                        }
                        _ => {}
                    }
                    k += 1;
                }
                if let Some(k) = closed {
                    c = k + 1;
                    prev = Some(')');
                    continue;
                }
            }
            if quote == Some('`') {
                if ch == '\\' {
                    c += 2;
                    continue;
                }
                if ch == '`' {
                    quote = None;
                } else if ch == '$' && next == Some('{') {
                    tpl.push(brace);
                    brace += 1;
                    quote = None;
                    c += 1;
                }
                c += 1;
                continue;
            }
            if let Some(q) = quote {
                if ch == '\\' {
                    c += 1;
                } else if ch == q {
                    quote = None;
                }
                c += 1;
                continue;
            }
            if ch == '/' && next == Some('/') {
                break;
            }
            if ch == '/' && next == Some('*') {
                block = true;
                c += 2;
                continue;
            }
            if ch == '"' || ch == '\'' || ch == '`' {
                quote = Some(ch);
                c += 1;
                continue;
            }
            if ch != ' ' && ch != '\t' {
                prev = Some(ch);
            }
            match ch {
                '{' => {
                    brace += 1;
                    maxb = maxb.max(brace);
                }
                '}' => {
                    brace -= 1;
                    if tpl.last() == Some(&brace) {
                        tpl.pop();
                        quote = Some('`');
                    }
                }
                '(' => paren += 1,
                ')' => paren -= 1,
                _ => {}
            }
            c += 1;
        }
        tpl_open = quote == Some('`');
        d.be.push(brace);
        d.pe.push(paren);
        d.bm.push(maxb);
        d.tp.push(tpl_open);
    }
    d.ok = brace == 0 && paren == 0 && !tpl_open;
    d
}

/// The line ends with ";" (a comment may follow).
fn ends_statement(line: &str) -> bool {
    line.match_indices(';').any(|(i, _)| {
        let r = line[i + 1..].trim_start_matches(is_space);
        r.is_empty() || r.starts_with("//")
    })
}

pub fn outline(path: &str, text: &str) -> Vec<Sym> {
    let lang = lang_of(path);
    if lang == Lang::None {
        return Vec::new();
    }
    let lines: Vec<&str> = text.split('\n').collect();
    if matches!(lang, Lang::Md | Lang::Yaml | Lang::Py | Lang::Css) {
        return by_indent(lang, &lines);
    }
    let d = scan_depth(&lines);
    if !d.ok {
        return by_indent(lang, &lines); // the scanner lost track: use indentation, less exact but never wrong in kind
    }
    // A symbol ends where its braces close; a declaration without a body ends at its ";".
    let end_of = |i: usize, base: i64, kind: &str| -> usize {
        let mut opened = false;
        for j in i..lines.len() {
            if d.bm[j] > base {
                opened = true;
            }
            if d.pe[j] > 0 || d.tp[j] || d.be[j] > base {
                continue;
            }
            if opened || ends_statement(lines[j]) {
                return j;
            }
            if NEEDS_BODY.contains(&kind) {
                continue; // its braces come later (a long signature)
            }
            // A constant or type without a semicolon goes on while the line ends with an operator or the next continues it.
            let mut k = j + 1;
            while k < lines.len() && trim(lines[k]).is_empty() {
                k += 1;
            }
            let goes = lines[j].trim_end_matches(is_space).ends_with(['=', ',', '(', '&', '|', '?', ':', '+', '-', '*', '>'])
                || (k < lines.len() && lines[k].trim_start_matches(is_space).starts_with(['.', '&', '|', '?', ':', '+', '-', '*', ')', ']', '}']));
            if !goes {
                return j;
            }
        }
        lines.len() - 1
    };
    let mut syms: Vec<Sym> = Vec::new();
    // The last top-level symbol: the only one a member can belong to (top-level symbols do not overlap forward).
    let mut tops: Vec<usize> = Vec::new();
    for i in 0..lines.len() {
        let t = trim(lines[i]);
        if t.is_empty() || t.starts_with("//") || t.starts_with('*') || t.starts_with("/*") {
            continue;
        }
        if d.ps[i] != 0 {
            continue; // inside a multi-line signature or call
        }
        if d.bs[i] == 0 {
            if let Some((kind, name)) = top(lang, t, lines.get(i + 1).copied()) {
                let end = end_of(i, 0, &kind);
                tops.push(syms.len());
                syms.push(Sym { start: i, end, depth: 0, kind, name });
            } else if lang == Lang::Ts {
                if let Some(tag) = ["script", "template", "style"].iter().find(|tag| t.strip_prefix('<').is_some_and(|r| starts_word(r, &[tag]))) {
                    tops.push(syms.len());
                    syms.push(Sym { start: i, end: i, depth: 0, kind: "section".into(), name: tag.to_string() });
                }
            }
        } else if d.bs[i] == 1 {
            // A member of the container (class, impl, ...) whose braces we are in.
            let parent = tops.iter().rev().map(|&k| &syms[k]).find(|s| s.start < i && s.end >= i && (CONTAINER.contains(&s.kind.as_str()) || matches!(s.kind.as_str(), "function" | "func" | "fn")));
            let Some(parent) = parent else { continue };
            // A class or impl lists its members; a big function lists the functions declared inside it.
            let found = if CONTAINER.contains(&parent.kind.as_str()) {
                member(lang, t, &parent.kind)
            } else {
                top(lang, t, None).filter(|(k, _)| matches!(k.as_str(), "function" | "func" | "fn")).map(|(_, n)| ("function".to_string(), n))
            };
            if let Some((kind, name)) = found {
                let end = end_of(i, 1, &kind);
                syms.push(Sym { start: i, end, depth: 1, kind, name });
            }
        }
    }
    syms
}

fn indent_of(line: &str) -> usize {
    let mut n = 0;
    for ch in line.chars() {
        match ch {
            ' ' => n += 1,
            '\t' => n += 2,
            _ => break,
        }
    }
    n
}

fn clip(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// Indentation-based outline (Python, Markdown, YAML, CSS, and the fallback when braces cannot be followed).
fn by_indent(lang: Lang, lines: &[&str]) -> Vec<Sym> {
    let mut found: Vec<(usize, usize, String, String)> = Vec::new(); // line, indent, kind, name
    for (i, l) in lines.iter().enumerate() {
        let mut indent = indent_of(l);
        let t = trim(l);
        if t.is_empty() {
            continue;
        }
        let item: Hit = match lang {
            Lang::Py => {
                let mut c = Cur::new(t);
                c.kw("async");
                if c.kw("def") {
                    c.name(is_word).and_then(|n| hit(if indent == 0 { "function" } else { "method" }, n))
                } else {
                    let mut c = Cur::new(t);
                    if c.kw("class") {
                        c.name(is_word).and_then(|n| hit("class", n))
                    } else {
                        None
                    }
                }
            }
            Lang::Md => {
                let level = t.len() - t.trim_start_matches('#').len();
                let mut c = Cur { s: t, i: level };
                if (1..=6).contains(&level) && c.ws() && !c.rest().is_empty() {
                    let rest = c.rest();
                    let mut name = rest.trim_end_matches('#').trim_end_matches(is_space);
                    if name.is_empty() {
                        name = &rest[..rest.chars().next().map_or(0, char::len_utf8)];
                    }
                    indent = level - 1;
                    hit("heading", clip(name, 90))
                } else {
                    None
                }
            }
            Lang::Yaml => {
                let mut c = Cur::new(t);
                let n = c.run(|ch| is_word(ch) || ch == '.' || ch == '-').to_string();
                if indent == 0 && !n.is_empty() && c.lit(":") && (c.rest().is_empty() || c.rest().starts_with(is_space)) {
                    hit("key", n)
                } else {
                    None
                }
            }
            Lang::Css => {
                if indent == 0 && t.ends_with('{') {
                    hit("rule", clip(trim(&t[..t.len() - 1]), 80))
                } else {
                    None
                }
            }
            _ => {
                // A brace language: only top-level looking declarations (no indentation).
                let mut c = Cur::new(t);
                c.kw("export");
                c.kw("default");
                c.kw("abstract");
                c.kw("async");
                let kind = ["class", "function*", "function", "interface", "enum", "struct", "protocol", "func", "fn", "def"].iter().find(|w| c.kw(w));
                match kind {
                    Some(k) if indent == 0 => c.ident().and_then(|n| hit(&k.replace('*', ""), n)),
                    _ => None,
                }
            }
        };
        if let Some((kind, name)) = item {
            if !name.is_empty() && !CONTROL.contains(&name.as_str()) {
                found.push((i, indent, kind, name));
            }
        }
    }
    let mut syms = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    let last = lines.len() - 1;
    for k in 0..found.len() {
        let (line, indent, ref kind, ref name) = found[k];
        let depth = if lang == Lang::Md {
            indent
        } else {
            while stack.last().is_some_and(|&i| i >= indent) {
                stack.pop();
            }
            let depth = stack.len();
            stack.push(indent);
            depth
        };
        let mut end = found[k + 1..].iter().find(|f| f.1 <= indent).map_or(last, |f| f.0.saturating_sub(1));
        while end > line && trim(lines[end]).is_empty() {
            end -= 1;
        }
        syms.push(Sym { start: line, end, depth, kind: kind.clone(), name: name.clone() });
    }
    syms
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(path: &str, text: &str) -> Vec<String> {
        outline(path, text).iter().map(|s| format!("{}:{}:{}-{}", s.kind, s.name, s.start + 1, s.end + 1)).collect()
    }
    fn has(list: &[String], want: &str) -> bool {
        list.iter().any(|x| x == want)
    }

    #[test]
    fn typescript() {
        let ts = "import { a } from \"./a\";\nexport interface Cart { items: string[] }\nexport class Shop {\n  private n = 0;\n  constructor(x: number) {\n    this.n = x;\n  }\n  async total(\n    a: number,\n    b: number,\n  ): Promise<number> {\n    return a + b;\n  }\n}\nexport function add(a: number, b: number) {\n  const s = `line\n  } fake brace {\n  `;\n  return a + b;\n}\nexport const ok = <T>(value: T): T =>\n  value;\nconst re = /[\"'{]/;\nexport const mul = (a: number) => a * 2;\nexport const MAX_SIZE = 5;\n";
        let o = names("a.ts", ts);
        for want in ["interface:Cart:2-2", "class:Shop:3-14", "method:constructor:5-7", "method:total:8-13", "function:add:15-20", "function:ok:21-22", "function:mul:24-24", "const:MAX_SIZE:25-25"] {
            assert!(has(&o, want), "{want} in {o:?}");
        }
    }

    #[test]
    fn dart_swift_kotlin_java() {
        let o = names("a.dart", "class Cart {\n  Cart();\n  int total() {\n    return 1;\n  }\n}\nvoid main() {\n  print(1);\n}\n");
        for want in ["class:Cart:1-6", "constructor:Cart:2-2", "method:total:3-5", "function:main:7-9"] {
            assert!(has(&o, want), "{want} in {o:?}");
        }
        let o = names("a.swift", "public final class Store {\n  init?(x: Int) {\n  }\n  private func load() -> Int {\n    return 1\n  }\n}\n@MainActor func run() {\n}\n");
        for want in ["class:Store:1-7", "method:init:2-3", "method:load:4-6", "function:run:8-9"] {
            assert!(has(&o, want), "{want} in {o:?}");
        }
        let o = names("a.kt", "data class User(val id: Int)\nfun String.shout(): String {\n  return this\n}\n");
        assert!(has(&o, "function:shout:2-4"), "{o:?}");
        let o = names("A.java", "public class A {\n  public static List<String> names(int n) {\n    return null;\n  }\n}\n");
        for want in ["class:A:1-5", "method:names:2-4"] {
            assert!(has(&o, want), "{want} in {o:?}");
        }
    }

    #[test]
    fn rust_go_python_markdown() {
        let o = names("a.rs", "pub struct Cart { n: u32 }\nimpl Display for Cart {\n    pub(crate) fn total(&self) -> u32 {\n        self.n\n    }\n}\nfn main() {\n}\n");
        for want in ["struct:Cart:1-1", "impl:Cart:2-6", "fn:total:3-5", "fn:main:7-8"] {
            assert!(has(&o, want), "{want} in {o:?}");
        }
        let o = names("a.go", "type Cart struct {\n  n int\n}\nfunc (c *Cart) Total() int {\n  return c.n\n}\n");
        for want in ["struct:Cart:1-3", "func:Total:4-6"] {
            assert!(has(&o, want), "{want} in {o:?}");
        }
        let o = names("a.py", "import os\n\nclass Cart:\n    def total(self):\n        return 1\n\ndef helper():\n    pass\n");
        for want in ["class:Cart:3-5", "method:total:4-5", "function:helper:7-8"] {
            assert!(has(&o, want), "{want} in {o:?}");
        }
        let o = names("a.md", "# Title\ntext\n## Part one ##\nmore\n## Part two\nend\n");
        assert_eq!(o, vec!["heading:Title:1-6", "heading:Part one:3-4", "heading:Part two:5-6"]);
    }

    #[test]
    fn odd_input_does_not_panic() {
        for path in ["a.ts", "a.dart", "a.py", "a.md", "a.swift", "a.java", "a.rs", "a.go", "a.css", "a.yml"] {
            for text in ["", "{", "}}}}", "`", "/*", "#", "### ###", "éé(\u{1F600}", "public static (", "@(", "impl<", "func (", "const x =", "class {"] {
                outline(path, text);
            }
        }
        assert!(outline("noext", "function a() {}").is_empty());
    }
}
