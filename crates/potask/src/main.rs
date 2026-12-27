mod assets;
mod client;
mod deploy;
mod http;
mod knowledge;
mod knowledge_transport;
mod local;
mod maintenance;
mod mcp;
mod psina;
mod update;
use clap::Parser;
use potask_ops::{Fault, envelope, operation};
use serde_json::{Value, json};
use std::{net::SocketAddr, path::PathBuf};
use uuid::Uuid;
type Result<T> = std::result::Result<T, Fault>;

#[derive(Parser, Debug)]
#[command(
    version,
    about = "POTaskUHA · init, doctor, serve, deploy, support, backup, restore, recovery, rotate, update, activation renew, mcp, catalog или операция из каталога",
    after_help = "Примеры: potask init | potask serve | potask --json catalog | potask --token-file user.token project list"
)]
struct Args {
    #[arg(long, default_value = ".potask")]
    data_dir: PathBuf,
    #[arg(long, default_value = "127.0.0.1:7445")]
    listen: SocketAddr,
    #[arg(long)]
    json: bool,
    #[arg(long, default_value = "https://127.0.0.1:7445")]
    server: String,
    #[arg(long)]
    ca: Option<PathBuf>,
    #[arg(long)]
    token_file: Option<PathBuf>,
    #[arg(long)]
    project: Option<String>,
    #[arg(long)]
    task: Option<String>,
    #[arg(long)]
    input: Option<String>,
    #[arg(long)]
    out: Option<PathBuf>,
    #[arg(long)]
    idempotency_key: Option<String>,
    #[arg(long)]
    expected_revision: Option<i64>,
    command: String,
    action: Option<String>,
}
fn internal() -> Fault {
    Fault::new("internal", "Ошибка доступа к локальным данным или службе")
}
fn storage(e: potask_store::Error) -> Fault {
    Fault {
        code: e.code,
        message: e.message,
        current_revision: e.current_revision,
    }
}
async fn run(args: Args, request_id: &str) -> Result<Value> {
    let name = if let Some(action) = &args.action {
        format!("{}.{}", args.command, action)
    } else {
        args.command.clone()
    };
    match name.as_str() {
        "update.plan" | "update.apply" | "update.recover" => {
            if args.token_file.is_some() || args.project.is_some() || args.task.is_some() {
                return Err(Fault::input(
                    "Для обновления не передавайте проектные ключи.",
                ));
            }
            update::run(&args, &name, &client::read_input(&args)?).await
        }
        "backup.create" | "backup.verify" | "restore.plan" | "restore.apply" | "rotate.plan"
        | "rotate.apply" | "recovery.invite" | "recovery.resume" | "support" | "support.probe" => {
            if args.token_file.is_some() || args.project.is_some() || args.task.is_some() {
                return Err(Fault::input(
                    "Для локального обслуживания не передавайте проектные ключи.",
                ));
            }
            maintenance::run(&args, &name, &client::read_input(&args)?).await
        }
        "init" => local::init(&args).await,
        #[cfg(windows)]
        "service" => deploy::service(),
        "deploy.plan" | "deploy.apply" | "deploy.check" => {
            deploy::run(
                &args,
                args.action.as_deref().unwrap_or_default(),
                &client::read_input(&args)?,
            )
            .await
        }
        "activation.renew" => local::renew(&args),
        "doctor" | "serve" => local::start(&args, name == "serve").await,
        "catalog" => Ok(
            json!({"items":potask_ops::CATALOG.iter().map(|op|json!({"name":op.name,"method":op.method,"path":op.path,"mcp":op.mcp,"input":op.schema(),"output":op.output})).collect::<Vec<_>>()}),
        ),
        "mcp" => mcp::serve(&args).await,
        _ => {
            let op = operation(&name)
                .ok_or_else(|| Fault::input("Неизвестная операция. См. potask catalog"))?;
            client::cli(&args, op, request_id).await
        }
    }
}
#[tokio::main]
async fn main() {
    let args = match Args::try_parse() {
        Ok(a) => a,
        Err(e) => {
            if e.use_stderr() && std::env::args().any(|a| a == "--json") {
                println!(
                    "{}",
                    envelope(
                        &Uuid::new_v4().to_string(),
                        Err(Fault::input("Проверьте параметры команды. См. --help"))
                    )
                );
                std::process::exit(2)
            }
            e.exit()
        }
    };
    let json = args.json;
    let mcp = args.command == "mcp";
    let request_id = Uuid::new_v4().to_string();
    let result = run(args, &request_id).await;
    let code = result.as_ref().err().map_or(0, Fault::exit);
    if mcp {
        if let Err(e) = result {
            eprintln!("{}: {}", e.code, e.message)
        }
    } else if json {
        println!("{}", envelope(&request_id, result));
    } else {
        match result {
            Ok(v) => println!("{v:#}"),
            Err(e) => eprintln!("{}: {}", e.code, e.message),
        }
    }
    std::process::exit(code)
}
