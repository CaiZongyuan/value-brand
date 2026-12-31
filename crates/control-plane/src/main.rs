// Replay and the space writer use private pipes. Both HTTP modes share the same authenticated routes.
use std::{
    collections::HashMap,
    env,
    error::Error,
    io::{self, BufRead, Write},
    path::Path,
};

use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;
use value_brand_control::{VerifiedIdentity, router, run_space_writer, server};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Replay {
    method: String,
    path: String,
    identity: Option<VerifiedIdentity>,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    body: String,
}

impl Replay {
    fn request(self) -> axum::http::Result<Request<Body>> {
        let mut builder = Request::builder()
            .method(self.method.as_str())
            .uri(self.path);
        for (name, value) in self.headers {
            builder = builder.header(name, value);
        }
        if let Some(identity) = self.identity {
            builder = builder.extension(identity);
        }
        builder.body(Body::from(self.body))
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let (path, community) = match args.as_slice() {
        [flag] if flag == "--instance" => return server::instance().await,
        [flag, path] if flag == "--serve" => return server::serve(Path::new(path), None).await,
        [flag, path, address] if flag == "--serve" => {
            let address = address.to_str().ok_or("invalid listen address")?;
            return server::serve(Path::new(path), Some(address)).await;
        }
        [flag, path] if flag == "--space-writer" => return run_space_writer(Path::new(path)),
        [path] => (path, false),
        [path, flag] if flag == "--community" => (path, true),
        _ => {
            return Err(
                "usage: value-brand-control SNAPSHOT [--community] | --space-writer APP_DB | --serve APP_DB [IP:PORT] | --instance".into(),
            );
        }
    };
    let app = router(Path::new(path), community)?;
    let mut output = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let input: Replay = serde_json::from_str(&line?)?;
        let response = app.clone().oneshot(input.request()?).await?;
        let status = response.status().as_u16();
        let bytes = to_bytes(response.into_body(), usize::MAX).await?;
        let body: Value = if bytes.is_empty() {
            Value::Null
        } else if status == 204 {
            return Err("204 response contained a body".into());
        } else {
            serde_json::from_slice(&bytes)?
        };
        writeln!(output, "{}", json!({"status": status, "body": body}))?;
        output.flush()?;
    }
    Ok(())
}
