//! Test embedding on private inherited pipes. Never bind this to a socket.
use potask_store::Store;
use serde_json::{Value, json};
use std::io::{self, BufRead, Write};

fn main() {
    let path = std::env::args_os().nth(1).unwrap();
    let root = std::path::Path::new(&path);
    let mut store = None;
    for line in io::stdin().lock().lines() {
        let q: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let op = q["op"].as_str().unwrap();
        if op == "init" {
            Store::init(root, q["code"].as_str().unwrap()).unwrap();
        }
        let db = store.get_or_insert_with(|| Store::open(root).unwrap());
        let input = q["input"].clone();
        let result = match op {
            "init" | "version" => Ok(json!({"schema":potask_store::SCHEMA_VERSION})),
            _ if q["bridge"] == true => db.psina(op, input),
            _ => db.call(op, q["token"].as_str().unwrap_or_default(), input),
        };
        let reply = match result {
            Ok(data) => json!({"data":data}),
            Err(err) => json!({"error":err.code}),
        };
        println!("{reply}");
        io::stdout().flush().unwrap();
    }
}
