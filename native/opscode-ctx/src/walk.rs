//! Walks a project folder on several threads: build and dependency folders, dot folders, symlinks and what
//! `.gitignore` names are never entered or visited.

use crate::glob::Filter;
use crate::ignore::{self, Rules};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex};

/// Never searched (the same list as SKIP_DIRS in codeTools.ts).
const SKIP_DIRS: &[&str] = &["node_modules", ".git", "dist", "build", "out", ".dart_tool", "Pods", ".next", ".nuxt", "coverage", "target", "__pycache__", "venv", ".venv", ".gradle", ".idea", ".vscode", "DerivedData", ".opscode"];
const MAX_DEPTH: usize = 40;
/// A folder's files are handed out in batches, so one huge folder does not keep a single thread busy.
const BATCH: usize = 64;

enum Job {
    Dir(PathBuf, String, Rules, usize),
    Files(Vec<(PathBuf, String)>),
}

struct Queue {
    /// Waiting jobs, and how many threads are working on one (which may add more).
    state: Mutex<(Vec<Job>, usize)>,
    wake: Condvar,
}

/// Counts a job as done even if it panicked, so the other threads never wait for ever.
struct Working<'a>(&'a Queue);
impl Drop for Working<'_> {
    fn drop(&mut self) {
        let mut s = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
        s.1 -= 1;
        if s.1 == 0 && s.0.is_empty() {
            self.0.wake.notify_all();
        }
    }
}

impl Queue {
    fn push(&self, job: Job) {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).0.push(job);
        self.wake.notify_one();
    }
    fn next(&self) -> Option<(Job, Working<'_>)> {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(job) = s.0.pop() {
                s.1 += 1;
                return Some((job, Working(self)));
            }
            if s.1 == 0 {
                return None;
            }
            s = self.wake.wait(s).unwrap_or_else(|e| e.into_inner());
        }
    }
}

fn ignore_file(dir: &Path) -> Option<String> {
    let path = dir.join(".gitignore");
    if !fs::symlink_metadata(&path).ok()?.is_file() {
        return None;
    }
    let mut buf = Vec::new();
    fs::File::open(path).ok()?.take(256 * 1024).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// `path` as seen from `root`, with `/` between the parts ("" for the root itself).
pub fn relative(root: &Path, path: &Path) -> Option<String> {
    let rest = path.strip_prefix(root).ok()?;
    Some(rest.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/"))
}

/// Calls `visit(path, rel, into)` for every file under `start` that passes the filter. A `start` that is itself a file
/// (or an ignored folder) was asked for by name, so it is looked at.
pub fn walk<T: Send>(root: &Path, start: &Path, filter: &Filter, visit: impl Fn(&Path, &str, &mut Vec<T>) + Sync) -> Result<Vec<T>, String> {
    let rel = relative(root, start).ok_or("the folder to search is outside the project")?;
    let meta = fs::metadata(start).map_err(|e| format!("{rel}: {e}"))?;
    if meta.is_file() {
        let mut out = Vec::new();
        if filter.passes(&rel) {
            visit(start, &rel, &mut out);
        }
        return Ok(out);
    }
    // The ignore files above the folder to search, from the root down (the folder's own is read when it is listed).
    let mut rules: Rules = None;
    let mut at = root.to_path_buf();
    let mut base = String::new();
    for part in rel.split('/').filter(|p| !p.is_empty()) {
        if let Some(text) = ignore_file(&at) {
            rules = ignore::add(&rules, &base, &text);
        }
        at.push(part);
        base.push_str(part);
        base.push('/');
    }
    let queue = Queue { state: Mutex::new((vec![Job::Dir(start.to_path_buf(), base, rules, 0)], 0)), wake: Condvar::new() };
    // Four at most: opening files from more threads makes macOS contend on the file system (measured on 50,000 files:
    // 1 thread 760 ms, 4 threads 290 ms, 8 threads 800 ms).
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).min(4);
    let work = || {
        let mut out: Vec<T> = Vec::new();
        while let Some((job, _working)) = queue.next() {
            match job {
                Job::Files(files) => files.iter().for_each(|(path, rel)| visit(path, rel, &mut out)),
                Job::Dir(dir, base, parent, depth) => {
                    let Ok(entries) = fs::read_dir(&dir) else { continue };
                    let entries: Vec<fs::DirEntry> = entries.flatten().collect();
                    let rules = if entries.iter().any(|e| e.file_name() == ".gitignore") {
                        ignore_file(&dir).map_or_else(|| parent.clone(), |text| ignore::add(&parent, &base, &text))
                    } else {
                        parent
                    };
                    let mut files = Vec::new();
                    for e in entries {
                        let Ok(kind) = e.file_type() else { continue };
                        let name = e.file_name().to_string_lossy().into_owned();
                        let rel = format!("{base}{name}");
                        if kind.is_dir() {
                            if depth < MAX_DEPTH && !name.starts_with('.') && !SKIP_DIRS.contains(&name.as_str()) && !ignore::ignored(&rules, &rel, true) {
                                queue.push(Job::Dir(e.path(), format!("{rel}/"), rules.clone(), depth + 1));
                            }
                        } else if kind.is_file() && !ignore::ignored(&rules, &rel, false) && filter.passes(&rel) {
                            files.push((e.path(), rel));
                        }
                    }
                    while files.len() > BATCH {
                        let rest = files.split_off(files.len() - BATCH);
                        queue.push(Job::Files(rest));
                    }
                    files.iter().for_each(|(path, rel)| visit(path, rel, &mut out));
                }
            }
        }
        out
    };
    Ok(std::thread::scope(|scope| {
        let handles: Vec<_> = (1..threads).map(|_| scope.spawn(work)).collect();
        let mut all = work();
        for h in handles {
            all.extend(h.join().unwrap_or_default());
        }
        all
    }))
}
