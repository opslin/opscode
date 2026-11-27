//! opscode-ctx: code search, outline and file listing for Opscode (docs/caching-plan.md, Step 6).
//! One request as JSON (the first argument, or stdin), one answer as JSON on stdout. Read only.
//!
//!   {"cmd":"search","root":"/p","query":"total","include":["*.ts"],"max_files":8,"context":1,"seen":{"a.ts":[[1,9]]}}
//!   {"cmd":"outline","path":"/p/src/a.ts"}
//!   {"cmd":"files","root":"/p","glob":"**/*.dart","max":20}

mod glob;
mod ignore;
mod json;
mod outline;
mod search;
mod walk;

use json::{obj, s, Json};
use std::io::{Read, Write};

fn run(text: &str) -> Result<Json, String> {
    let input = json::parse(text).map_err(|e| format!("bad request: {e}"))?;
    match input.get("cmd").and_then(Json::str) {
        Some("search") => search::search(&input),
        Some("outline") => search::file_outline(&input),
        Some("files") => search::files(&input),
        _ => Err("cmd must be search, outline or files".into()),
    }
}

fn main() {
    let request = match std::env::args().nth(1) {
        Some(arg) => Ok(arg),
        None => {
            let mut text = String::new();
            std::io::stdin().take(4 * 1024 * 1024).read_to_string(&mut text).map(|_| text).map_err(|e| format!("could not read the request: {e}"))
        }
    };
    let result = request.and_then(|text| std::panic::catch_unwind(|| run(&text)).unwrap_or_else(|_| Err("internal error".into())));
    let (answer, code) = match result {
        Ok(answer) => (answer, 0),
        Err(e) => (obj(vec![("ok", Json::Bool(false)), ("error", s(e))]), 1),
    };
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{}", answer.render());
    let _ = out.flush();
    std::process::exit(code);
}
