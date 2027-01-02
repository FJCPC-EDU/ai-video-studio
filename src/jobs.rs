use crate::{ai, assets, id, now, render, App, Error, Project, Result};
use axum::{extract::{Path, State}, routing::{get, post}, Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{sync::{Mutex, Semaphore}, task::JoinHandle};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all="camelCase")]
pub struct Job {
    pub id:String, pub kind:String, pub status:String, pub progress:Option<f64>, pub error:Option<String>,
    pub result:Option<Value>, pub created_at:i64, pub params:Value,
}
#[derive(Default)]
pub(crate) struct Queue { active:Mutex<HashMap<String,CancellationToken>> }

pub fn init(db:&Connection)->Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS jobs(
        id TEXT PRIMARY KEY,request_id TEXT NOT NULL UNIQUE,kind TEXT NOT NULL,status TEXT NOT NULL,
        progress REAL,error TEXT,result TEXT,params TEXT NOT NULL,snapshot TEXT,upstream TEXT,partial TEXT,
        parent_id TEXT,cancel_requested INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(status,created_at);
        CREATE INDEX IF NOT EXISTS jobs_created ON jobs(created_at);
        CREATE TABLE IF NOT EXISTS job_assets(job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,asset_id TEXT NOT NULL,PRIMARY KEY(job_id,asset_id));
        UPDATE jobs SET status='queued',updated_at=unixepoch()*1000 WHERE status='running' AND upstream IS NOT NULL;
        UPDATE jobs SET status='failed',error='应用已重启，任务无法恢复',updated_at=unixepoch()*1000 WHERE status='running' AND upstream IS NULL;")?;
    Ok(())
}
pub fn routes()->Router<App>{Router::new().route("/jobs",get(list).post(submit_route)).route("/jobs/{id}",get(get_one)).route("/jobs/{id}/cancel",post(cancel)).route("/jobs/{id}/retry",post(retry))}

fn decode(data:(String,String,String,Option<f64>,Option<String>,Option<String>,String,i64))->Result<Job>{
    let (id,kind,status,progress,error,result,params,created_at)=data;
    Ok(Job{id,kind,status,progress,error,result:result.map(|s|serde_json::from_str(&s)).transpose()?,created_at,params:serde_json::from_str(&params)?})
}
fn row(r:&rusqlite::Row<'_>)->rusqlite::Result<(String,String,String,Option<f64>,Option<String>,Option<String>,String,i64)>{
    Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?,r.get(7)?))
}
const COLS:&str="id,kind,status,progress,error,COALESCE(result,partial),params,created_at";
fn fetch(db:&Connection,uid:&str)->Result<Job>{
    db.query_row(&format!("SELECT {COLS} FROM jobs WHERE id=?"),[uid],row).optional()?
        .ok_or_else(||Error::not_found("任务不存在")).and_then(decode)
}
async fn list(State(app):State<App>)->Result<Json<Vec<Job>>>{
    let db=app.db()?; let mut stmt=db.prepare(&format!("SELECT {COLS} FROM jobs ORDER BY created_at DESC,rowid DESC LIMIT 500"))?;
    let rows=stmt.query_map([],row)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Json(rows.into_iter().map(decode).collect::<Result<_>>()?))
}
async fn get_one(State(app):State<App>,Path(uid):Path<String>)->Result<Json<Job>>{Ok(Json(fetch(&app.db()?,&uid)?))}

#[derive(Deserialize)]#[serde(rename_all="camelCase")]
struct Submit{kind:String,params:Value,request_id:String}
fn input_assets(kind:&str,p:&Value,project:Option<&Project>)->Vec<String>{
    let mut ids=Vec::new();
    if let Some(id)=p["assetId"].as_str(){ids.push(id.to_owned());}
    for k in ["firstAssetId","lastAssetId"] {if let Some(id)=p[k].as_str(){ids.push(id.to_owned());}}
    if kind=="export" {if let Some(project)=project {for t in &project.tracks {for c in &t.clips {if let Some(id)=&c.asset_id {ids.push(id.clone());}}}}}
    ids.sort(); ids.dedup(); ids
}
pub async fn submit(app:&App,kind:&str,mut params:Value,request_id:&str)->Result<Job>{
    if !matches!(kind,"image"|"video"|"process"|"export") || request_id.is_empty() || request_id.len()>128 {
        return Err(Error::bad("任务类型或 requestId 无效"));
    }
    if params.to_string().len()>128*1024 {return Err(Error::bad("任务参数超过限制"));}
    let project=if kind=="export" {
        let pid=params["projectId"].as_str().ok_or_else(||Error::bad("导出任务缺少 projectId"))?;
        Some(crate::projects::fetch(&app.db()?,pid)?)
    }else{None};
    if let Some(project)=&project {
        if let Some(expected)=params.as_object_mut().and_then(|p|p.remove("expectedRevision")) {
            let expected=expected.as_i64().filter(|n|*n>=0).ok_or_else(||Error::bad("导出工程修订号无效"))?;
            if expected!=project.revision {return Err(Error::conflict("工程已在另一窗口更新，请重新打开后再导出"));}
        }
        params["projectName"]=json!(project.name);
        params["projectRevision"]=json!(project.revision);
    }
    let refs=input_assets(kind,&params,project.as_ref());
    for aid in &refs {assets::get(app,aid)?;}
    let snapshot=project.as_ref().map(serde_json::to_string).transpose()?;
    let uid=id(); let ts=now(); let mut db=app.db()?;
    let tx=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    for aid in &refs {
        if !assets::exists(&tx, aid)? { return Err(Error::not_found("任务引用的素材已不存在")); }
    }
    tx.execute("INSERT OR IGNORE INTO jobs(id,request_id,kind,status,progress,params,snapshot,created_at,updated_at) VALUES(?,?,?,'queued',0,?,?,?,?)",
        params![uid,request_id,kind,params.to_string(),snapshot,ts,ts])?;
    let actual:String=tx.query_row("SELECT id FROM jobs WHERE request_id=?",[request_id],|r|r.get(0))?;
    if actual==uid {for aid in refs {tx.execute("INSERT INTO job_assets(job_id,asset_id) VALUES(?,?)",params![uid,aid])?;}}
    tx.commit()?; let mut job=fetch(&app.db()?,&actual)?;
    let created:i64=app.db()?.query_row("SELECT created_at FROM jobs WHERE id=?",[&actual],|r|r.get(0))?;
    job.created_at=created; Ok(job)
}
async fn submit_route(State(app):State<App>,Json(input):Json<Submit>)->Result<Json<Job>>{
    submit(&app,&input.kind,input.params,&input.request_id).await.map(Json)
}

fn cancel_in_db(db:&mut Connection, uid:&str)->Result<bool>{
    let tx=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let status:Option<String>=tx.query_row("SELECT status FROM jobs WHERE id=?",[uid],|r|r.get(0)).optional()?;
    let running=match status.as_deref(){
        None=>return Err(Error::not_found("任务不存在")),
        Some("queued")=>{
            let changed=tx.execute("UPDATE jobs SET status='cancelled',cancel_requested=1,error='已取消',updated_at=? WHERE id=? AND status='queued'",params![now(),uid])?;
            if changed!=1{return Err(Error::conflict("任务状态已变化，请重试"));}
            tx.execute("DELETE FROM job_assets WHERE job_id=?",[uid])?;
            false
        }
        Some("running")=>{
            let changed=tx.execute("UPDATE jobs SET cancel_requested=1,updated_at=? WHERE id=? AND status='running'",params![now(),uid])?;
            if changed!=1{return Err(Error::conflict("任务已结束"));}
            true
        }
        _=>return Err(Error::conflict("该任务已结束")),
    };
    tx.commit()?;
    Ok(running)
}
async fn cancel(State(app):State<App>,Path(uid):Path<String>)->Result<Json<Job>>{
    let mut db=app.db()?;
    let running=cancel_in_db(&mut db,&uid)?;
    drop(db);
    if running {if let Some(token)=app.queue.active.lock().await.get(&uid).cloned(){token.cancel();}}
    Ok(Json(fetch(&app.db()?,&uid)?))
}
async fn retry(State(app):State<App>,Path(uid):Path<String>)->Result<Json<Job>>{
    let old=fetch(&app.db()?,&uid)?;
    if !matches!(old.status.as_str(),"failed"|"cancelled") {return Err(Error::conflict("仅失败或已取消任务可以重试"));}
    let request_id=format!("retry:{}:{}",uid,id());
    let mut new=submit(&app,&old.kind,old.params,&request_id).await?;
    let created=app.db()?.execute("UPDATE jobs SET parent_id=? WHERE id=?",params![uid,new.id])?;
    if created!=1{return Err(Error::internal("无法关联重试任务"));}
    new.created_at=app.db()?.query_row("SELECT created_at FROM jobs WHERE id=?",[&new.id],|r|r.get(0))?; Ok(Json(new))
}

#[derive(Clone)]
pub struct JobContext { pub app:App, pub id:String, pub cancel:CancellationToken }
impl JobContext {
    pub fn progress(&self,value:f64)->Result<()>{
        if !value.is_finite() || !(0. ..=100.).contains(&value) {return Err(Error::bad("任务进度无效"));}
        self.app.db()?.execute("UPDATE jobs SET progress=?,updated_at=? WHERE id=? AND status='running'",params![value,now(),self.id])?; Ok(())
    }
    pub fn upstream(&self)->Result<Option<String>>{Ok(self.app.db()?.query_row("SELECT upstream FROM jobs WHERE id=?",[&self.id],|r|r.get(0))?)}
    pub fn set_upstream(&self,value:&str)->Result<()>{
        if value.is_empty()||value.len()>512 {return Err(Error::bad("上游任务 ID 无效"));}
        self.app.db()?.execute("UPDATE jobs SET upstream=?,updated_at=? WHERE id=?",params![value,now(),self.id])?; Ok(())
    }
    pub fn partial(&self,value:Value)->Result<()>{
        if value.to_string().len()>128*1024{return Err(Error::bad("任务部分结果超过限制"));}
        self.app.db()?.execute("UPDATE jobs SET partial=?,updated_at=? WHERE id=?",params![value.to_string(),now(),self.id])?; Ok(())
    }
    pub fn previous(&self)->Result<Option<Value>>{
        let raw:Option<String>=self.app.db()?.query_row("SELECT partial FROM jobs WHERE id=?",[&self.id],|r|r.get(0))?;
        raw.map(|s|serde_json::from_str(&s).map_err(Into::into)).transpose()
    }
}

fn claim(db:&mut Connection)->Result<Option<(Job,String,Option<String>)>>{
    let tx=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let entry:Option<(String,String,String,String,Option<String>)>=tx.query_row(
        "SELECT id,kind,params,COALESCE(snapshot,''),upstream FROM jobs WHERE status='queued' ORDER BY created_at LIMIT 1",[],
        |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).optional()?;
    let out=if let Some((uid,kind,params,snapshot,upstream))=entry {
        let changed=tx.execute("UPDATE jobs SET status='running',error=NULL,updated_at=? WHERE id=? AND status='queued'",params![now(),uid])?;
        if changed==1 {
            let job=Job{id:uid.clone(),kind,status:"running".into(),progress:Some(0.),error:None,result:None,created_at:0,params:serde_json::from_str(&params)?};
            Some((job,snapshot,upstream))
        } else {None}
    }else{None};
    tx.commit()?; Ok(out)
}
async fn execute(ctx:JobContext,job:Job,snapshot:String)->Result<Value>{
    match job.kind.as_str(){
        "export"=>{
            let project:Project=serde_json::from_str(&snapshot).map_err(|_|Error::internal("导出快照损坏"))?;
            render::run(ctx,project,job.params["options"].clone()).await
        },
        "image"|"video"=>ai::run(ctx,&job.kind,job.params).await,
        "process"=>{let asset=assets::process(ctx,job.params).await?;Ok(json!({"assetIds":[asset.id]}))},
        _=>Err(Error::bad("不支持的任务类型")),
    }
}
async fn worker(app:App,slots:Arc<Semaphore>){
    loop {
        let permit=match slots.clone().acquire_owned().await {Ok(p)=>p,Err(_)=>return};
        let next=app.db().and_then(|mut db|claim(&mut db));
        let Some((job,snapshot,upstream))=(match next {Ok(v)=>v,Err(_)=>None}) else {drop(permit);tokio::time::sleep(Duration::from_millis(250)).await;continue};
        let job_id=job.id.clone();
        let token=CancellationToken::new(); app.queue.active.lock().await.insert(job_id.clone(),token.clone());
        let requested=app.db().and_then(|db|db.query_row("SELECT cancel_requested FROM jobs WHERE id=?",[&job_id],|r|r.get::<_,bool>(0)).map_err(Into::into)).unwrap_or(true);
        if requested {token.cancel();}
        let ctx=JobContext{app:app.clone(),id:job.id.clone(),cancel:token.clone()};
        let mut task=tokio::spawn(async move {execute(ctx,job,snapshot).await});
        let result=tokio::select! { _=token.cancelled()=>{task.abort();Err(Error::conflict("任务已取消"))}, r=&mut task=>match r {Ok(v)=>v,Err(_)=>Err(Error::internal("任务执行异常中断"))} };
        app.queue.active.lock().await.remove(&job_id);
        if let Ok(db)=app.db(){
            if token.is_cancelled() {let _=db.execute("UPDATE jobs SET status='cancelled',error='已取消',updated_at=? WHERE id=?",params![now(),job_id]);let _=db.execute("DELETE FROM job_assets WHERE job_id=?",[&job_id]);}
            else {match result {
                Ok(value)=>{let _=db.execute("UPDATE jobs SET status='succeeded',progress=100,result=?,error=NULL,updated_at=? WHERE id=?",params![value.to_string(),now(),job_id]);let _=db.execute("DELETE FROM job_assets WHERE job_id=?",[&job_id]);},
                Err(err)=>{let _=db.execute("UPDATE jobs SET status='failed',error=?,updated_at=? WHERE id=?",params![err.message,now(),job_id]);let _=db.execute("DELETE FROM job_assets WHERE job_id=?",[&job_id]);},
            }}
        }
        drop(upstream); drop(permit);
    }
}
pub fn start(app:App)->Vec<JoinHandle<()>>{
    let slots=Arc::new(Semaphore::new(2)); (0..2).map(|_|tokio::spawn(worker(app.clone(),slots.clone()))).collect()
}

#[cfg(test)]
mod tests{
    use super::*;
    use rusqlite::Connection;

    #[tokio::test]
    async fn export_checks_revision_and_records_the_actual_snapshot(){
        let dir=tempfile::tempdir().unwrap();
        let app=App::open(dir.path().into(),std::path::PathBuf::new(),"test-token".into()).unwrap();
        let project=json!({"id":"project","name":"实际工程","revision":2,"width":1920,"height":1080,"fps":30,
            "tracks":[{"id":"track","name":"视频","kind":"video","locked":false,"muted":false,"hidden":false,"clips":[]}]});
        app.db().unwrap().execute("INSERT INTO projects VALUES('project','实际工程',2,0,?)",[project.to_string()]).unwrap();
        for (expected,status) in [(json!(1),axum::http::StatusCode::CONFLICT),(json!(-1),axum::http::StatusCode::BAD_REQUEST),
            (json!("2"),axum::http::StatusCode::BAD_REQUEST)] {
            let error=submit(&app,"export",json!({"projectId":"project","expectedRevision":expected}),"invalid").await.unwrap_err();
            assert_eq!(error.status,status);
        }
        assert_eq!(app.db().unwrap().query_row("SELECT COUNT(*) FROM jobs",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        let job=submit(&app,"export",json!({"projectId":"project","expectedRevision":2,"projectName":"错误名称","projectRevision":0}),"valid").await.unwrap();
        assert_eq!(job.params["projectName"],"实际工程");
        assert_eq!(job.params["projectRevision"],2);
        assert!(job.params.get("expectedRevision").is_none());
        let snapshot:String=app.db().unwrap().query_row("SELECT snapshot FROM jobs WHERE id=?",[&job.id],|r|r.get(0)).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&snapshot).unwrap(),project);
        let legacy=submit(&app,"export",json!({"projectId":"project"}),"legacy").await.unwrap();
        assert_eq!(legacy.params["projectRevision"],2);
    }

    #[test]
    fn recent_jobs_use_index_and_keep_stable_limit(){
        let db=Connection::open_in_memory().unwrap();
        init(&db).unwrap();
        init(&db).unwrap();
        for n in 0..510 {
            db.execute("INSERT INTO jobs(id,request_id,kind,status,params,created_at,updated_at) VALUES(?,? ,'export','succeeded','{}',100,100)",
                params![format!("job{n}"),format!("request{n}")]).unwrap();
        }
        let sql=format!("SELECT {COLS} FROM jobs ORDER BY created_at DESC,rowid DESC LIMIT 500");
        let rows=db.prepare(&sql).unwrap().query_map([],row).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap();
        assert_eq!(rows.len(),500);
        assert_eq!(rows.first().unwrap().0,"job509");
        assert_eq!(rows.last().unwrap().0,"job10");
        let plan=db.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap().query_map([],|r|r.get::<_,String>(3)).unwrap()
            .collect::<rusqlite::Result<Vec<_>>>().unwrap().join(" ");
        assert!(plan.contains("jobs_created"),"{plan}");
        assert!(!plan.contains("TEMP B-TREE"),"{plan}");
    }

    fn db(status:&str)->Connection{
        let db=Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE jobs(id TEXT PRIMARY KEY,status TEXT,cancel_requested INTEGER DEFAULT 0,error TEXT,updated_at INTEGER); CREATE TABLE job_assets(job_id TEXT,asset_id TEXT);").unwrap();
        db.execute("INSERT INTO jobs(id,status) VALUES('job',?)",[status]).unwrap();
        db.execute("INSERT INTO job_assets(job_id,asset_id) VALUES('job','asset')",[]).unwrap();
        db
    }

    #[test]
    fn cancel_serializes_with_worker_claim(){
        let mut queued=db("queued");
        assert!(!cancel_in_db(&mut queued,"job").unwrap());
        let (status,requested):(String,bool)=queued.query_row("SELECT status,cancel_requested FROM jobs WHERE id='job'",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!(status,"cancelled");
        assert!(requested);
        assert_eq!(queued.query_row("SELECT COUNT(*) FROM job_assets",[],|r|r.get::<_,i64>(0)).unwrap(),0);

        let mut running=db("running");
        assert!(cancel_in_db(&mut running,"job").unwrap());
        let (status,requested):(String,bool)=running.query_row("SELECT status,cancel_requested FROM jobs WHERE id='job'",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!(status,"running");
        assert!(requested);
    }
}
