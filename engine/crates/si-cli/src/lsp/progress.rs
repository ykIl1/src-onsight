//! One reporter per language server. The writer owns batch boundaries. A
//! notification being delivered to the server does not mean its work is done.
use super::{json, write_message};
use si_core::progress::{self, Phase};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const INTERVAL: Duration = Duration::from_millis(150);

enum Work {
    Idle,
    Build { last: (Phase, usize, usize) },
    Pending(Instant),
    Scanning,
    Updating,
    Stop,
}

impl Work {
    fn update(now: Instant) -> Self {
        Self::Pending(now + INTERVAL)
    }

    // Only announce slow batches. A scan can discover the path count after
    // the first announcement. Never substitute the parser's percentage.
    fn sample(
        &mut self,
        now: Instant,
        mut send: impl FnMut(&str, serde_json::Value),
    ) -> Option<Duration> {
        match self {
            Work::Build { last } => {
                let at = progress::now();
                if *last != at && at.0 != Phase::Idle {
                    let phase = if at.0 == Phase::Parsing {
                        "parsing"
                    } else {
                        "linking"
                    };
                    send(
                        "si/progress",
                        json!({"phase":phase, "done":at.1, "total":at.2}),
                    );
                }
                *last = at;
            }
            Work::Pending(deadline) if now < *deadline => return Some(*deadline - now),
            Work::Pending(_) | Work::Scanning => {
                let files = progress::update_files();
                if files.is_some() || matches!(self, Work::Pending(_)) {
                    send(
                        "source-onsight/indexActivity",
                        json!({"active":true, "files":files}),
                    );
                    if files.is_some() {
                        *self = Work::Updating;
                        return None;
                    }
                    *self = Work::Scanning;
                }
            }
            Work::Idle | Work::Stop | Work::Updating => return None,
        }
        Some(INTERVAL)
    }

    fn finish(&mut self, send: impl FnOnce(&str, serde_json::Value)) {
        match std::mem::replace(self, Work::Idle) {
            Work::Scanning | Work::Updating => {
                send("source-onsight/indexActivity", json!({"active":false}));
            }
            Work::Build { .. } => {
                let (_, done, total) = progress::now();
                send(
                    "si/progress",
                    json!({"phase":"done","done":done,"total":total}),
                );
            }
            _ => {}
        }
    }
}

fn notify(method: &str, params: serde_json::Value) {
    write_message(
        &mut std::io::stdout(),
        &json!({"jsonrpc":"2.0","method":method,"params":params}),
    );
}

pub(super) struct Reporter(Arc<(Mutex<Work>, Condvar)>);

impl Reporter {
    pub(super) fn new() -> Self {
        let shared = Arc::new((Mutex::new(Work::Idle), Condvar::new()));
        let monitor = shared.clone();
        std::thread::spawn(move || {
            let (lock, wake) = &*monitor;
            let mut work = lock.lock().unwrap();
            while !matches!(*work, Work::Stop) {
                // Sample and finish under the same lock so a late progress
                // message cannot overwrite a completed or subsequent batch.
                work = match work.sample(Instant::now(), notify) {
                    Some(delay) => wake.wait_timeout(work, delay).unwrap().0,
                    None => wake.wait(work).unwrap(),
                };
            }
        });
        Self(shared)
    }

    fn start(&self, work: Work) {
        let (lock, wake) = &*self.0;
        let mut current = lock.lock().unwrap();
        debug_assert!(matches!(*current, Work::Idle));
        *current = work;
        wake.notify_one();
    }

    pub(super) fn build(&self) {
        progress::idle();
        self.start(Work::Build {
            last: (Phase::Idle, 0, 0),
        });
    }

    pub(super) fn update(&self, files: Option<usize>) {
        progress::set_update_files(files);
        self.start(Work::update(Instant::now()));
    }

    pub(super) fn finish(&self) {
        let (lock, _) = &*self.0;
        lock.lock().unwrap().finish(notify);
    }
}

impl Drop for Reporter {
    fn drop(&mut self) {
        let (lock, wake) = &*self.0;
        *lock.lock().unwrap() = Work::Stop;
        wake.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activity_tracks_real_work_and_never_reports_parser_progress() {
        let start = Instant::now();
        let first = start + INTERVAL;
        let mut short = Work::update(start);
        let silent = |_: &str, _: serde_json::Value| panic!("unexpected progress");
        let ms = Duration::from_millis(1);
        assert_eq!(short.sample(first - ms, silent), Some(ms));
        short.finish(silent);
        assert_eq!(short.sample(first, silent), None);

        let mut messages = Vec::new();
        let mut record = |method: &str, data: serde_json::Value| {
            assert_eq!(method, "source-onsight/indexActivity");
            messages.push(data);
        };
        progress::parsing(400);
        progress::set_update_files(None);
        let mut scan = Work::update(start);
        assert_eq!(scan.sample(first, &mut record), Some(INTERVAL));
        scan.sample(first + INTERVAL, silent);
        progress::set_update_files(Some(3));
        assert_eq!(scan.sample(first + INTERVAL * 2, &mut record), None);
        scan.sample(first + INTERVAL * 3, silent);
        scan.finish(&mut record);
        scan.finish(silent);

        let mut edit = Work::update(start);
        progress::set_update_files(Some(1));
        assert_eq!(edit.sample(first, &mut record), None);
        edit.finish(&mut record);
        assert_eq!(
            messages,
            [
                json!({"active":true,"files":null}),
                json!({"active":true,"files":3}),
                json!({"active":false}),
                json!({"active":true,"files":1}),
                json!({"active":false}),
            ]
        );

        let mut build = Work::Build {
            last: (Phase::Idle, 0, 0),
        };
        progress::tick();
        build.sample(start, |method, data| {
            assert_eq!(method, "si/progress");
            assert_eq!(data, json!({"phase":"parsing","done":1,"total":400}));
        });
        build.sample(first, silent);
        progress::linking();
        build.sample(first + INTERVAL, |_, data| {
            assert_eq!(data["phase"], "linking")
        });
        progress::idle();
        build.finish(|method, data| {
            assert_eq!(method, "si/progress");
            assert_eq!(data["phase"], "done");
        });
    }
}
