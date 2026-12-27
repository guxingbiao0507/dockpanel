//! Work that may outlast one HTTP request.
//!
//! The panel and the nginx in front of it cut every request at 300 seconds, and
//! a cut request used to take the work down with it: an import stopped halfway,
//! a build that could never finish. Here the work runs on its own. The request
//! waits a moment and returns the result as always when it is ready; otherwise
//! it returns `{"job": id, "running": true}` and the page asks for the rest at
//! `GET /api/plus/jobs/{id}`, which answers exactly what the request would have.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::{extract::Path, http::StatusCode, Json};
use serde_json::{json, Value};
use tokio::sync::watch;
use uuid::Uuid;

use super::R;
use crate::auth::AdminUser;
use crate::error::err;

/// How long one request waits. Well under the 100 s some proxies allow.
const WAIT: Duration = Duration::from_secs(20);
/// How long a finished job can still be asked for.
const KEEP: Duration = Duration::from_secs(3600);

type Outcome = Option<(StatusCode, Value, Instant)>;

struct Job {
    owner: Uuid,
    rx: watch::Receiver<Outcome>,
}

fn jobs() -> &'static Mutex<HashMap<String, Job>> {
    static J: OnceLock<Mutex<HashMap<String, Job>>> = OnceLock::new();
    J.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn settle(rx: &mut watch::Receiver<Outcome>, wait: Duration) -> Option<R> {
    let done = tokio::time::timeout(wait, rx.wait_for(|o| o.is_some())).await.ok()?;
    Some(match done {
        Ok(o) => {
            let (code, body) = o.as_ref().map(|(c, b, _)| (*c, b.clone())).unwrap_or((StatusCode::OK, Value::Null));
            if code.is_success() { Ok(Json(body)) } else { Err((code, Json(body))) }
        }
        Err(_) => Err(err(StatusCode::INTERNAL_SERVER_ERROR, "任务异常中断，请查看面板日志")),
    })
}

/// Run `work` to its end whatever happens to the request that asked for it.
pub async fn run(owner: Uuid, work: impl Future<Output = R> + Send + 'static) -> R {
    run_for(owner, WAIT, work).await
}

async fn run_for(owner: Uuid, wait: Duration, work: impl Future<Output = R> + Send + 'static) -> R {
    let (tx, mut rx) = watch::channel::<Outcome>(None);
    tokio::spawn(async move {
        let (code, body) = match work.await {
            Ok(Json(v)) => (StatusCode::OK, v),
            Err((c, Json(v))) => (c, v),
        };
        let _ = tx.send(Some((code, body, Instant::now())));
    });
    // Registered before waiting: a browser that gives up in the meantime loses
    // nothing but the id.
    let id = Uuid::new_v4().simple().to_string();
    if let Ok(mut j) = jobs().lock() {
        j.retain(|_, job| job.rx.borrow().as_ref().is_none_or(|(_, _, at)| at.elapsed() < KEEP));
        j.insert(id.clone(), Job { owner, rx: rx.clone() });
    }
    match settle(&mut rx, wait).await {
        Some(out) => {
            if let Ok(mut j) = jobs().lock() {
                j.remove(&id);
            }
            out
        }
        None => Ok(Json(json!({ "job": id, "running": true }))),
    }
}

/// GET /api/plus/jobs/{id} — wait a moment for a job, then answer what it
/// answered, or that it is still going. Only the account that started it may ask.
pub async fn status(AdminUser(claims): AdminUser, Path(id): Path<String>) -> R {
    let rx = jobs().lock().ok().and_then(|j| j.get(&id).filter(|x| x.owner == claims.sub).map(|x| x.rx.clone()));
    let Some(mut rx) = rx else {
        return Err(err(StatusCode::NOT_FOUND, "没有这个任务。面板可能在执行途中重启过，请刷新页面查看实际结果"));
    };
    match settle(&mut rx, WAIT).await {
        Some(out) => out,
        None => Ok(Json(json!({ "job": id, "running": true }))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn quick_work_answers_directly_and_slow_work_later() {
        let me = Uuid::new_v4();
        let quick = run_for(me, Duration::from_secs(5), async { Ok(Json(json!({ "ok": true }))) }).await.unwrap();
        assert_eq!(quick.0, json!({ "ok": true }));
        let refused = run_for(me, Duration::from_secs(5), async { Err(err(StatusCode::CONFLICT, "no")) }).await.unwrap_err();
        assert_eq!(refused.0, StatusCode::CONFLICT);

        let slow = run_for(me, Duration::from_millis(20), async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            Err(err(StatusCode::UNPROCESSABLE_ENTITY, "构建失败"))
        })
        .await
        .unwrap();
        assert_eq!(slow.0["running"], true);
        let id = slow.0["job"].as_str().unwrap().to_string();
        let mut rx = jobs().lock().unwrap().get(&id).unwrap().rx.clone();
        let (code, body) = settle(&mut rx, Duration::from_secs(5)).await.unwrap().unwrap_err();
        assert_eq!((code, body.0["error"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("构建失败")));
    }

    #[tokio::test]
    async fn work_outlives_the_request_that_started_it() {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let req = run_for(Uuid::new_v4(), Duration::from_secs(5), async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            let _ = tx.send(());
            Ok(Json(Value::Null))
        });
        // What the router's timeout layer does to a slow handler.
        assert!(tokio::time::timeout(Duration::from_millis(20), req).await.is_err());
        assert!(tokio::time::timeout(Duration::from_secs(5), rx).await.unwrap().is_ok());
    }
}
