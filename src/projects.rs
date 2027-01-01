use crate::{assets, now, App, Error, Result};
use axum::{extract::{Path, State}, routing::{get, post}, Json, Router};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all="camelCase")]
pub struct Asset {
    pub id:String, pub name:String, pub kind:String, pub source:String, pub tags:Vec<String>, pub created_at:i64,
    pub width:i64, pub height:i64, pub duration_ms:i64, pub size:i64, pub codec:String,
    pub has_audio:bool, pub thumb:bool, pub proxy:bool, pub waveform:Vec<f64>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all="camelCase")]
pub struct Clip {
    pub id:String, #[serde(default)] pub asset_id:Option<String>, #[serde(default)] pub text:Option<String>,
    pub start_ms:i64, pub duration_ms:i64, pub in_ms:i64, pub speed:f64, pub volume:f64, pub opacity:f64,
    pub scale:f64, pub x:f64, pub y:f64, pub rotation:f64, pub fade_in_ms:i64, pub fade_out_ms:i64,
    pub brightness:f64, pub contrast:f64, pub saturation:f64, pub temperature:f64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all="camelCase")]
pub struct Track {
    pub id:String, pub name:String, pub kind:String, pub locked:bool, pub muted:bool, pub hidden:bool, pub clips:Vec<Clip>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all="camelCase")]
pub struct Project {
    pub id:String, pub name:String, pub revision:i64, pub width:i64, pub height:i64, pub fps:i64, pub tracks:Vec<Track>,
}
const MAX_MS:i64 = 6 * 60 * 60 * 1000;

pub fn init(db:&Connection)->Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS projects(
        id TEXT PRIMARY KEY,name TEXT NOT NULL,revision INTEGER NOT NULL,updated_at INTEGER NOT NULL,data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS project_assets(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        asset_id TEXT NOT NULL,PRIMARY KEY(project_id,asset_id));
        CREATE INDEX IF NOT EXISTS project_assets_asset ON project_assets(asset_id);
        CREATE INDEX IF NOT EXISTS projects_updated ON projects(updated_at);")?;
    Ok(())
}
pub fn routes()->Router<App> {
    Router::new().route("/project-summaries",get(summaries)).route("/projects",get(list).post(create))
        .route("/projects/{id}",get(get_one).put(save).delete(remove))
        .route("/projects/{id}/duplicate",post(duplicate))
}

fn validate(p:&Project)->Result<HashSet<String>> {
    if p.id.is_empty() || p.id.len()>128 || p.name.trim().is_empty() || p.name.chars().count()>120 || p.revision<0
        || !(64..=8192).contains(&p.width) || !(64..=8192).contains(&p.height) || !(1..=60).contains(&p.fps)
        || p.tracks.is_empty() || p.tracks.len()>32 { return Err(Error::bad("工程名称、画布规格、帧率或轨道数量无效")); }
    let mut track_ids=HashSet::new(); let mut clip_ids=HashSet::new(); let mut assets=HashSet::new(); let mut count=0;
    for t in &p.tracks {
        if t.id.is_empty() || !track_ids.insert(&t.id) || t.name.chars().count()>80 || !matches!(t.kind.as_str(),"video"|"image"|"audio"|"subtitle") {
            return Err(Error::bad("轨道数据无效"));
        }
        count += t.clips.len();
        if count>2000 { return Err(Error::bad("工程最多支持 2,000 个片段")); }
        let mut ordered=t.clips.iter().collect::<Vec<_>>(); ordered.sort_by_key(|c|c.start_ms);
        let mut last=0;
        for c in ordered {
            if c.id.is_empty() || !clip_ids.insert(&c.id) || c.start_ms<0 || c.duration_ms<1 || c.in_ms<0 || c.start_ms.saturating_add(c.duration_ms)>MAX_MS
                || c.start_ms<last || c.fade_in_ms<0 || c.fade_out_ms<0 || c.fade_in_ms.saturating_add(c.fade_out_ms)>c.duration_ms
                || !c.speed.is_finite() || !(0.25..=4.).contains(&c.speed)
                || !c.volume.is_finite() || !(0. ..=2.).contains(&c.volume)
                || !c.opacity.is_finite() || !(0. ..=1.).contains(&c.opacity)
                || !c.scale.is_finite() || !(0.05..=5.).contains(&c.scale)
                || ![c.x,c.y,c.rotation,c.brightness,c.contrast,c.saturation,c.temperature].iter().all(|n|n.is_finite())
                || !(-100. ..=100.).contains(&c.brightness) || !(-100. ..=100.).contains(&c.contrast)
                || !(-100. ..=100.).contains(&c.saturation) || !(-100. ..=100.).contains(&c.temperature) {
                return Err(Error::bad("片段区间重叠或片段参数无效"));
            }
            match (t.kind.as_str(),c.asset_id.as_deref(),c.text.as_deref()) {
                ("subtitle",None,Some(text)) if !text.trim().is_empty() && text.len()<=2000 => {},
                ("subtitle",_,_) => return Err(Error::bad("字幕片段需要有效文字，不能引用媒体")),
                ("video"|"image"|"audio",Some(a),None) if !a.is_empty()=>{assets.insert(a.to_owned());},
                _=>return Err(Error::bad("媒体片段缺少素材，或轨道类型不匹配")),
            }
            last=c.start_ms+c.duration_ms;
        }
    }
    if serde_json::to_vec(p)?.len()>4*1024*1024 { return Err(Error::bad("工程数据超过 4 MiB")); }
    Ok(assets)
}
fn validate_asset_refs(project:&Project, assets:&HashMap<String,Asset>)->Result<()> {
    for track in &project.tracks {
        for clip in &track.clips {
            let Some(id)=&clip.asset_id else { continue };
            let asset=assets.get(id).ok_or_else(||Error::not_found("工程引用的素材已不存在"))?;
            if asset.kind!=track.kind { return Err(Error::bad("片段轨道类型与素材类型不匹配")); }
            if matches!(asset.kind.as_str(),"video"|"audio")
                && clip.in_ms as f64 + clip.duration_ms as f64 * clip.speed > asset.duration_ms as f64 + 0.001 {
                return Err(Error::bad("片段引用区间超出素材时长"));
            }
        }
    }
    Ok(())
}
fn from_row(data:String)->Result<Project> { serde_json::from_str(&data).map_err(Into::into) }
pub(crate) fn fetch(db:&Connection,id:&str)->Result<Project>{
    db.query_row("SELECT data FROM projects WHERE id=?",[id],|r|r.get::<_,String>(0)).optional()?
        .ok_or_else(||Error::not_found("工程不存在" )).and_then(from_row)
}
async fn list(State(app):State<App>)->Result<Json<Vec<Project>>>{
    let db=app.db()?; let mut stmt=db.prepare("SELECT data FROM projects ORDER BY updated_at DESC")?;
    let rows=stmt.query_map([],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Json(rows.into_iter().map(from_row).collect::<Result<_>>()?))
}
#[derive(Serialize)]
struct ProjectSummary { id:String, name:String }

async fn summaries(State(app):State<App>)->Result<Json<Vec<ProjectSummary>>>{
    let db=app.db()?;
    let mut stmt=db.prepare("SELECT id,name FROM projects ORDER BY updated_at DESC, rowid DESC")?;
    let rows=stmt.query_map([],|r|Ok(ProjectSummary{id:r.get(0)?,name:r.get(1)?}))?;
    Ok(Json(rows.collect::<rusqlite::Result<_>>()?))
}

async fn get_one(State(app):State<App>,Path(pid):Path<String>)->Result<Json<Project>>{Ok(Json(fetch(&app.db()?,&pid)?))}
async fn create(State(app):State<App>,Json(mut p):Json<Project>)->Result<Json<Project>>{
    p.revision=0; save_inner(&app,p,true).map(Json)
}
#[derive(Deserialize)]
struct DuplicateProject { revision:i64 }

async fn duplicate(State(app):State<App>,Path(pid):Path<String>,Json(input):Json<DuplicateProject>)->Result<Json<Project>>{
    let mut db=app.db()?;
    let tx=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut p=fetch(&tx,&pid)?;
    if p.revision!=input.revision {return Err(Error::conflict("工程已更新，请重新打开后再复制"));}
    p.id=crate::id();
    p.name=format!("{} 副本",p.name.chars().take(117).collect::<String>().trim_end());
    let p=write_project(&tx,p,true)?;
    tx.commit()?;
    Ok(Json(p))
}

async fn save(State(app):State<App>,Path(pid):Path<String>,Json(p):Json<Project>)->Result<Json<Project>>{
    if p.id!=pid {return Err(Error::bad("工程路径与内容 ID 不一致"));}
    save_inner(&app,p,false).map(Json)
}
fn save_inner(app:&App,p:Project,create:bool)->Result<Project>{
    let mut db=app.db()?;
    let tx=db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let p=write_project(&tx,p,create)?;
    tx.commit()?;
    Ok(p)
}
fn write_project(tx:&Transaction<'_>,mut p:Project,create:bool)->Result<Project>{
    let refs=validate(&p)?;
    let asset_map=refs.iter().map(|aid|assets::metadata(tx,aid).map(|asset|(aid.clone(),asset)))
        .collect::<Result<HashMap<_,_>>>()?;
    validate_asset_refs(&p,&asset_map)?;
    let current:Option<i64>=tx.query_row("SELECT revision FROM projects WHERE id=?",[&p.id],|r|r.get(0)).optional()?;
    match (create,current) {
        (true,None)=>p.revision=0,
        (true,Some(_))=>return Err(Error::conflict("工程 ID 已存在")),
        (false,Some(rev)) if rev==p.revision=>p.revision+=1,
        (false,Some(_))=>return Err(Error::conflict("工程已在另一窗口更新，请重新载入后再保存")),
        (false,None) if p.revision==0=>{},
        (false,None)=>return Err(Error::not_found("工程不存在")),
    }
    let data=serde_json::to_string(&p)?;
    tx.execute("INSERT INTO projects(id,name,revision,updated_at,data) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,revision=excluded.revision,updated_at=excluded.updated_at,data=excluded.data",
        params![p.id,p.name,p.revision,now(),data])?;
    tx.execute("DELETE FROM project_assets WHERE project_id=?",[&p.id])?;
    for aid in refs { tx.execute("INSERT INTO project_assets(project_id,asset_id) VALUES(?,?)",params![p.id,aid])?; }
    Ok(p)
}
async fn remove(State(app):State<App>,Path(pid):Path<String>)->Result<Json<bool>>{
    let db=app.db()?; let changed=db.execute("DELETE FROM projects WHERE id=?",[pid])?;
    if changed==0 {return Err(Error::not_found("工程不存在"));} Ok(Json(true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_order_uses_index_and_preserves_timestamp_ties() {
        let db=Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT NOT NULL,revision INTEGER NOT NULL,updated_at INTEGER NOT NULL,data TEXT NOT NULL);
            INSERT INTO projects VALUES('a','先保存',0,100,'{}'),('b','同毫秒后保存',0,100,'{}'),('c','更早保存',0,50,'{}');").unwrap();
        init(&db).unwrap();
        init(&db).unwrap();
        let sql="SELECT id,name FROM projects ORDER BY updated_at DESC, rowid DESC";
        let rows=db.prepare(sql).unwrap().query_map([],|r|r.get::<_,String>(0)).unwrap()
            .collect::<rusqlite::Result<Vec<_>>>().unwrap();
        assert_eq!(rows,vec!["b","a","c"]);
        let plan=db.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap().query_map([],|r|r.get::<_,String>(3)).unwrap()
            .collect::<rusqlite::Result<Vec<_>>>().unwrap().join(" ");
        assert!(plan.contains("projects_updated"),"{plan}");
        assert!(!plan.contains("TEMP B-TREE"),"{plan}");
    }

    #[test]
    fn project_rejects_wrong_media_type_and_source_overrun() {
        let clip=Clip{id:"clip".into(),asset_id:Some("asset".into()),text:None,start_ms:0,duration_ms:2500,in_ms:500,
            speed:1.,volume:1.,opacity:1.,scale:1.,x:0.,y:0.,rotation:0.,fade_in_ms:0,fade_out_ms:0,
            brightness:0.,contrast:0.,saturation:0.,temperature:0.};
        let mut project=Project{id:"project".into(),name:"project".into(),revision:0,width:1920,height:1080,fps:30,
            tracks:vec![Track{id:"track".into(),name:"Video".into(),kind:"video".into(),locked:false,muted:false,hidden:false,clips:vec![clip]}]};
        let asset=Asset{id:"asset".into(),name:"source.mp4".into(),kind:"video".into(),source:"import".into(),tags:vec![],
            created_at:0,width:1920,height:1080,duration_ms:3000,size:1,codec:"h264".into(),has_audio:false,thumb:false,proxy:false,waveform:vec![]};
        let mut assets=HashMap::from([("asset".into(),asset.clone())]);
        assert!(validate_asset_refs(&project,&assets).is_ok());
        assets.get_mut("asset").unwrap().kind="image".into();
        assert!(validate_asset_refs(&project,&assets).is_err());
        assets.get_mut("asset").unwrap().kind="video".into();
        assets.get_mut("asset").unwrap().duration_ms=2999;
        assert!(validate_asset_refs(&project,&assets).is_err());
        project.tracks[0].clips[0].duration_ms=2499;
        assert!(validate_asset_refs(&project,&assets).is_ok());
    }
}
