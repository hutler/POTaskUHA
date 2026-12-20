//! MCP transport. The server re-checks membership and scopes on each call.
use crate::{Args, Fault, Result, client::Remote, internal};
use potask_ops::{CATALOG, envelope, operation};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

struct Session {
    remote: Remote,
    project: Option<String>,
}
impl Session {
    async fn allowed(&self) -> Result<Vec<String>> {
        let who = self
            .remote
            .call(operation("whoami").unwrap(), json!({}))
            .await?;
        if who["kind"] != "agent" {
            return Err(Fault::new(
                "forbidden",
                "Для MCP нужен отдельный ключ агента",
            ));
        }
        let input = match &self.project {
            Some(p) => json!({"project_id":p}),
            None => json!({}),
        };
        let caps = self
            .remote
            .call(operation("capabilities").unwrap(), input)
            .await?;
        serde_json::from_value(caps["operations"].clone()).map_err(|_| internal())
    }
    async fn handle(&self, method: &str, params: &Value, request_id: &str) -> Result<Value> {
        match method {
            "initialize" => {
                let version = params["protocolVersion"]
                    .as_str()
                    .filter(|v| {
                        matches!(
                            *v,
                            "2025-11-25" | "2025-06-18" | "2025-03-26" | "2024-11-05"
                        )
                    })
                    .unwrap_or("2025-11-25");
                Ok(
                    json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"potask","version":env!("CARGO_PKG_VERSION")}}),
                )
            }
            "ping" => Ok(json!({})),
            "tools/list" => {
                let allowed = self.allowed().await?;
                let mut tools = Vec::new();
                for op in CATALOG
                    .iter()
                    .filter(|o| o.mcp && allowed.contains(&o.name))
                {
                    let mut schema = op.schema();
                    if self.project.is_some()
                        && let Some(required) = schema["required"].as_array_mut()
                    {
                        required.retain(|v| v != "project_id");
                    }
                    tools.push(json!({
                        "name":op.name.replace('.',"_"),
                        "description":format!("{} {} · {}",op.method,op.path,op.output),
                        "inputSchema":schema,
                        "annotations":{"readOnlyHint":!op.writes()}
                    }));
                }
                Ok(json!({"tools":tools}))
            }
            "tools/call" => {
                let name = params["name"].as_str().unwrap_or("");
                let op = CATALOG
                    .iter()
                    .find(|o| o.mcp && o.name.replace('.', "_") == name)
                    .ok_or_else(|| Fault::new("forbidden", "Инструмент недоступен"))?;
                if !self.allowed().await?.contains(&op.name) {
                    return Err(Fault::new("forbidden", "Операция недоступна"));
                }
                let mut input = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                if !input.is_object() {
                    return Err(Fault::input("Нужен объект arguments"));
                }
                if let Some(p) = &self.project
                    && op.parameters().contains_key("project_id")
                {
                    if let Some(other) = input.get("project_id")
                        && other != p
                    {
                        return Err(Fault::new("forbidden", "Проект вне области сессии"));
                    }
                    input["project_id"] = json!(p)
                }
                self.remote.traced(op, input, request_id).await
            }
            _ => Err(Fault::input("Неизвестный метод")),
        }
    }
}
fn rpc_error(id: &Value, code: i64, msg: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":msg}})
}
async fn process(session: &Session, line: &str) -> Option<Value> {
    let Ok(req) = serde_json::from_str::<Value>(line) else {
        return Some(rpc_error(&Value::Null, -32700, "Parse error"));
    };
    let id = &req["id"];
    if req["jsonrpc"] != "2.0" || !req["method"].is_string() {
        return Some(rpc_error(id, -32600, "Invalid request"));
    }
    req.get("id")?;
    let method = req["method"].as_str().unwrap();
    let request_id = uuid::Uuid::new_v4().to_string();
    let result = session.handle(method, &req["params"], &request_id).await;
    let result = if method == "tools/call" {
        let error = result.is_err();
        let data = envelope(&request_id, result);
        json!({"isError":error,"content":[{"type":"text","text":data.to_string()}],"structuredContent":data})
    } else {
        match result {
            Ok(v) => v,
            Err(e) => {
                return Some(rpc_error(
                    id,
                    if e.code == "invalid_input" {
                        -32601
                    } else {
                        -32000
                    },
                    &e.code,
                ));
            }
        }
    };
    Some(json!({"id":id,"jsonrpc":"2.0","result":result}))
}
pub async fn serve(args: &Args) -> Result<Value> {
    let session = Session {
        remote: Remote::new(args)?,
        project: args.project.clone(),
    };
    session.allowed().await?;
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut out = tokio::io::stdout();
    while let Some(line) = lines.next_line().await.map_err(|_| internal())? {
        if let Some(message) = process(&session, &line).await {
            out.write_all(format!("{message}\n").as_bytes())
                .await
                .map_err(|_| internal())?;
            out.flush().await.map_err(|_| internal())?;
        }
    }
    Ok(Value::Null)
}
