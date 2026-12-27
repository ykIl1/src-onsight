//! `norn lsp` as an editor runs it: asked about a name while the index is
//! still being made, and again once it is ready.

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

struct Server {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Server {
    fn start(root: &std::path::Path) -> Server {
        let mut child = Command::new(env!("CARGO_BIN_EXE_norn"))
            .args(["lsp", root.to_str().unwrap(), "--no-cache"])
            // (Not the user's own locks.)
            .env("NORN_RUN_DIR", root.join(".run"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("norn lsp");
        let input = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        Server { child, input, output }
    }

    fn send(&mut self, msg: Value) {
        let body = msg.to_string();
        write!(self.input, "Content-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        self.input.flush().unwrap();
    }

    /// The answer to request `id`; None if the server has gone.
    fn ask(&mut self, id: u64, method: &str, params: Value) -> Option<Value> {
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        loop {
            let mut length = 0;
            loop {
                let mut line = String::new();
                if self.output.read_line(&mut line).ok()? == 0 {
                    return None;
                }
                if line == "\r\n" {
                    break;
                }
                if let Some(n) = line.strip_prefix("Content-Length:") {
                    length = n.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; length];
            self.output.read_exact(&mut body).ok()?;
            let msg: Value = serde_json::from_slice(&body).unwrap();
            if msg["id"] == id && msg.get("method").is_none() {
                return Some(msg["result"].clone());
            }
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

#[test]
fn a_request_before_the_index_is_ready_does_not_break_one_after() {
    let dir = std::env::temp_dir().join(format!("norn-lsp-ready-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("a.h"), "/* Adds one. */\nint add_one(int x);\n").unwrap();
    std::fs::write(dir.join("a.c"), "#include \"a.h\"\nint add_one(int x) { return x + 1; }\nint main(void) { return add_one(1); }\n").unwrap();
    let uri = format!("file:///{}", dir.join("a.c").to_string_lossy().replace('\\', "/").trim_start_matches('/'));
    let at = json!({ "textDocument": { "uri": uri }, "position": { "line": 2, "character": 26 } });

    let mut s = Server::start(&dir);
    s.ask(0, "initialize", json!({ "rootUri": null, "capabilities": {} })).expect("initialize");
    s.send(json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }));
    // Asked at once: the index may not be there yet.
    s.ask(1, "textDocument/hover", at.clone()).expect("the server answers while indexing");
    let end = Instant::now() + Duration::from_secs(60);
    loop {
        let status = s.ask(2, "si/status", json!({})).expect("the server answers while indexing");
        if status["loading"] == false && status["symbols"].as_u64().unwrap_or(0) > 0 {
            break;
        }
        assert!(Instant::now() < end, "the index is not ready after a minute");
        std::thread::sleep(Duration::from_millis(50));
    }
    let hover = s.ask(3, "textDocument/hover", at).expect("the server is still running once the index is ready");
    assert!(hover.to_string().contains("add_one"), "{hover}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn saving_an_include_updates_watched_inputs_and_definition_without_sync() {
    let dir = std::env::temp_dir().join(format!("norn-lsp-generated-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let source = dir.join("a.cpp");
    let uri = format!("file:///{}", source.to_string_lossy().replace('\\', "/").trim_start_matches('/'));
    std::fs::write(&source, "int a() { return 0; }\n").unwrap();
    std::fs::write(dir.join("defs.def"), "static int user_added() { return 1; }\n").unwrap();
    let mut s = Server::start(&dir);
    s.ask(0, "initialize", json!({"rootUri":null,"capabilities":{}})).unwrap();
    s.send(json!({"jsonrpc":"2.0","method":"initialized","params":{}}));
    let initial = s.ask(1, "si/sync", json!({})).unwrap();
    assert_eq!(initial["files"], 1);
    std::fs::write(&source, "#include \"defs.def\"\nint a() { return user_added(); }\n").unwrap();
    s.send(json!({"jsonrpc":"2.0","method":"textDocument/didSave","params":{"textDocument":{"uri":uri}}}));
    let at = json!({"textDocument":{"uri":uri},"position":{"line":1,"character":19}});
    let defs = s.ask(2, "textDocument/definition", at).unwrap();
    assert!(defs[0]["uri"].as_str().unwrap().ends_with("/defs.def"), "{defs}");
    let status = s.ask(3, "si/status", json!({})).unwrap();
    assert_eq!(status["files"], 2);
    assert!(status["extraInputs"].as_array().unwrap().contains(&defs[0]["uri"]));
    std::fs::write(&source, "int a() { return 0; }\n").unwrap();
    s.send(json!({"jsonrpc":"2.0","method":"workspace/didChangeWatchedFiles","params":{"changes":[{"uri":uri,"type":2}]}}));
    s.ask(4, "textDocument/documentLink", json!({"textDocument":{"uri":uri}})).unwrap();
    let status = s.ask(5, "si/status", json!({})).unwrap();
    assert_eq!(status["files"], 1);
    assert_eq!(status["extraInputs"], json!([]));
    drop(s);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn document_links_and_definition_follow_the_compilation_include_path() {
    let dir = std::env::temp_dir().join(format!("norn-lsp-include-{}", std::process::id()));
    for sub in ["dev", "sim", ""] {
        std::fs::create_dir_all(dir.join(sub)).unwrap();
        std::fs::write(dir.join(sub).join("board.h"), "int test(void);\n").unwrap();
        if !sub.is_empty() {
            std::fs::write(dir.join(sub).join("ops.def"), "static inline int read_ops(void) { return 0; }\n").unwrap();
        }
    }
    std::fs::write(dir.join("compile_commands.json"), json!([
        {"file":"a.c","arguments":["gcc","-Idev","a.c"]},
        {"file":"b.c","arguments":["gcc","-Isim","b.c"]}
    ]).to_string()).unwrap();
    std::fs::write(dir.join("shared.h"), "#include <board.h>\n#include <ops.def>\n").unwrap();
    for unit in ["a.c", "b.c"] {
        std::fs::write(dir.join(unit), "#include <board.h>\n#include \"board.h\"\n#include \"shared.h\"\nint f(void) { return read_ops(); }\n").unwrap();
    }
    let doc = |name: &str| {
        let path = dir.join(name).to_string_lossy().replace('\\', "/");
        json!({"textDocument":{"uri":format!("file:///{}", path.trim_start_matches('/'))},
               "position":{"line":0,"character":11}})
    };
    let mut s = Server::start(&dir);
    s.ask(0, "initialize", json!({"rootUri":null,"capabilities":{}})).unwrap();
    s.send(json!({"jsonrpc":"2.0","method":"initialized","params":{}}));
    s.ask(1, "si/sync", json!({})).unwrap();
    for (unit, target) in [("a.c", "/dev/board.h"), ("b.c", "/sim/board.h")] {
        let links = s.ask(2, "textDocument/documentLink", doc(unit)).unwrap();
        assert!(links[0]["target"].as_str().unwrap().ends_with(target), "{links}");
        assert!(links[1]["target"].as_str().unwrap().ends_with(&format!("/{}/board.h", dir.file_name().unwrap().to_string_lossy())), "{links}");
        let defs = s.ask(3, "textDocument/definition", doc(unit)).unwrap();
        assert_eq!(defs[0]["uri"], links[0]["target"]);
        assert_eq!(defs.as_array().unwrap().len(), 1);
        let mut at = doc(unit);
        at["position"] = json!({"line":3,"character":24});
        let ops = s.ask(6, "textDocument/definition", at).unwrap();
        assert_eq!(ops.as_array().unwrap().len(), 1, "{ops}");
        assert!(ops[0]["uri"].as_str().unwrap().ends_with(&target.replace("board.h", "ops.def")));
    }
    let defs = s.ask(4, "textDocument/definition", doc("shared.h")).unwrap();
    assert_eq!(defs.as_array().unwrap().len(), 2, "{defs}");
    assert!(defs[0]["uri"].as_str().unwrap().ends_with("/dev/board.h"));
    assert!(defs[1]["uri"].as_str().unwrap().ends_with("/sim/board.h"));
    assert_eq!(s.ask(5, "textDocument/documentLink", doc("shared.h")), Some(json!([])));
    drop(s);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_agents_tool_asked_through_the_editor_waits_for_the_index() {
    let dir = std::env::temp_dir().join(format!("norn-lsp-mcp-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("a.c"), "struct ops { int (*run)(void); };\nint go(void) { return 1; }\nstruct ops o = { .run = go };\nint main(void) { return o.run(); }\n").unwrap();

    let mut s = Server::start(&dir);
    s.ask(0, "initialize", json!({ "rootUri": null, "capabilities": {} })).expect("initialize");
    s.send(json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }));
    // Asked at once: answered once the index is there, from it.
    let call = json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": { "name": "find_callers", "arguments": { "name": "go" } } });
    let answer = s.ask(1, "si/mcp", call).expect("an answer");
    assert_eq!(answer["id"], 7, "{answer}");
    let text = answer["result"]["content"][0]["text"].as_str().unwrap_or("");
    assert!(text.contains("a.c:4  in main — through member `run`"), "{answer}");
    // A notification has no answer.
    let none = s.ask(2, "si/mcp", json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).expect("the server answers");
    assert!(none.is_null(), "{none}");
    let _ = std::fs::remove_dir_all(&dir);
}
