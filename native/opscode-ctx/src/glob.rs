//! Simple globs for include / exclude / files: `*` (inside one folder), `**` (any depth), `?`, `[a-z]`, `{a,b}`.
//! codeTools.ts has the same rules for its Node fallback (globRe): change both together.

/// `{a,b}` written out into one pattern per choice.
pub fn expand(pattern: &str) -> Vec<String> {
    if let Some(open) = pattern.find('{') {
        if let Some(len) = pattern[open..].find('}') {
            let close = open + len;
            let mut out = Vec::new();
            for choice in pattern[open + 1..close].split(',') {
                out.extend(expand(&format!("{}{}{}", &pattern[..open], choice, &pattern[close + 1..])));
                if out.len() > 64 {
                    break;
                }
            }
            return out;
        }
    }
    vec![pattern.to_string()]
}

/// Whether the whole of `text` matches the pattern (a `/` is only matched by `/` and `**`).
pub fn matches(pattern: &[u8], text: &[u8]) -> bool {
    let mut budget = 200_000usize; // a hostile pattern cannot hang the search
    walk(pattern, text, &mut budget)
}

fn walk(p: &[u8], s: &[u8], budget: &mut usize) -> bool {
    if *budget == 0 {
        return false;
    }
    *budget -= 1;
    let Some(&c) = p.first() else { return s.is_empty() };
    match c {
        b'*' if p.get(1) == Some(&b'*') => {
            let mut k = 2;
            while p.get(k) == Some(&b'*') {
                k += 1;
            }
            let rest = &p[k..];
            if rest.first() == Some(&b'/') {
                // "**/x": zero or more folders.
                let rest = &rest[1..];
                return walk(rest, s, budget) || (0..s.len()).any(|i| s[i] == b'/' && walk(rest, &s[i + 1..], budget));
            }
            (0..=s.len()).any(|i| walk(rest, &s[i..], budget))
        }
        b'*' => {
            for i in 0..=s.len() {
                if walk(&p[1..], &s[i..], budget) {
                    return true;
                }
                if i < s.len() && s[i] == b'/' {
                    return false;
                }
            }
            false
        }
        b'?' => {
            if s.is_empty() || s[0] == b'/' {
                return false;
            }
            let mut i = 1;
            while i < s.len() && s[i] & 0xc0 == 0x80 {
                i += 1; // one whole UTF-8 character
            }
            walk(&p[1..], &s[i..], budget)
        }
        b'[' => match p[1..].iter().skip(1).position(|&x| x == b']') {
            Some(at) => {
                let end = at + 2;
                let Some(&ch) = s.first() else { return false };
                let mut body = &p[1..end];
                let negated = matches!(body.first(), Some(b'!' | b'^'));
                if negated {
                    body = &body[1..];
                }
                let mut hit = false;
                let mut i = 0;
                while i < body.len() {
                    if i + 2 < body.len() && body[i + 1] == b'-' {
                        hit |= body[i] <= ch && ch <= body[i + 2];
                        i += 3;
                    } else {
                        hit |= body[i] == ch;
                        i += 1;
                    }
                }
                ch != b'/' && hit != negated && walk(&p[end + 1..], &s[1..], budget)
            }
            None => !s.is_empty() && s[0] == b'[' && walk(&p[1..], &s[1..], budget),
        },
        b'\\' if p.len() > 1 => !s.is_empty() && s[0] == p[1] && walk(&p[2..], &s[1..], budget),
        c => !s.is_empty() && s[0] == c && walk(&p[1..], &s[1..], budget),
    }
}

/// The include / exclude filter of a search. A pattern without `/` is matched against the file name (for exclude: against
/// any folder or file name in the path); with `/` it is matched against the path from the project root.
#[derive(Default)]
pub struct Filter {
    include: Vec<String>,
    exclude: Vec<String>,
}

impl Filter {
    pub fn new(include: &[String], exclude: &[String]) -> Filter {
        let prepare = |list: &[String]| -> Vec<String> {
            list.iter()
                .map(|g| g.trim().trim_start_matches("./").trim_start_matches('/').to_string())
                .filter(|g| !g.is_empty())
                .map(|g| if g.ends_with('/') { format!("{g}**") } else { g })
                .flat_map(|g| expand(&g))
                .collect()
        };
        Filter { include: prepare(include), exclude: prepare(exclude) }
    }

    pub fn passes(&self, rel: &str) -> bool {
        let name = rel.rsplit('/').next().unwrap_or(rel);
        let included = self.include.is_empty()
            || self.include.iter().any(|g| matches(g.as_bytes(), if g.contains('/') { rel.as_bytes() } else { name.as_bytes() }));
        included
            && !self.exclude.iter().any(|g| {
                if g.contains('/') {
                    matches(g.as_bytes(), rel.as_bytes())
                } else {
                    rel.split('/').any(|part| matches(g.as_bytes(), part.as_bytes()))
                }
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(p: &str, s: &str) -> bool {
        expand(p).iter().any(|p| matches(p.as_bytes(), s.as_bytes()))
    }

    #[test]
    fn star_stays_in_a_folder_and_double_star_crosses() {
        assert!(m("*.ts", "a.ts"));
        assert!(!m("*.ts", "src/a.ts"));
        assert!(m("src/**/*.ts", "src/a.ts"));
        assert!(m("src/**/*.ts", "src/x/y/a.ts"));
        assert!(!m("src/**/*.ts", "lib/a.ts"));
        assert!(m("src/**", "src/x/y"));
        assert!(m("**/test/*", "a/b/test/c"));
        assert!(m("a?c", "abc"));
        assert!(m("a?c", "aéc"));
        assert!(!m("a?c", "a/c"));
        assert!(m("*.{ts,tsx}", "a.tsx"));
        assert!(m("*.[oa]", "x.o"));
        assert!(!m("*.[!oa]", "x.o"));
        assert!(m("[a-c]1", "b1"));
    }

    #[test]
    fn a_hostile_pattern_ends() {
        assert!(!m("*a*a*a*a*a*a*a*a*a*a*a*a*b", &"a".repeat(200)));
    }

    #[test]
    fn filter_by_name_and_by_path() {
        let f = Filter::new(&["*.ts".into()], &["test".into(), "docs/".into()]);
        assert!(f.passes("src/a.ts"));
        assert!(!f.passes("src/a.js"));
        assert!(!f.passes("src/test/a.ts"));
        assert!(!f.passes("docs/a.ts"));
    }
}
