use crate::{id, App, Error, Result};
use axum::{extract::{Path, State}, Json};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
struct Header {
    name: String,
    description: String,
}

#[derive(Serialize)]
pub(super) struct Skill {
    pub id: String,
    pub name: String,
    description: String,
    pub body: String,
    enabled: bool,
}

#[derive(Deserialize)]
pub(super) struct Install { markdown: String }

#[derive(Deserialize)]
pub(super) struct Toggle { enabled: bool }

fn parse(markdown: &str) -> Result<Skill> {
    if markdown.len() > 64 * 1024 || markdown.contains('\0') {
        return Err(Error::bad("技能须为 64 KiB 以内的 UTF-8 文本"));
    }
    let normalized = markdown.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let mut lines = normalized.lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return Err(Error::bad("SKILL.md 开头需要 YAML 头部（---）"));
    }
    let mut header = String::new();
    loop {
        let line = lines.next().ok_or_else(|| Error::bad("技能头部缺少结束标记 ---"))?;
        if line.trim_end() == "---" { break; }
        header.push_str(line);
        header.push('\n');
    }
    let meta: Header = yaml_serde::from_str(&header)
        .map_err(|_| Error::bad("需要有效的 YAML 头部，包含 name 和 description"))?;
    let name = meta.name.trim();
    let description = meta.description.trim();
    let body = lines.collect::<Vec<_>>().join("\n");
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control)
        || description.is_empty() || description.chars().count() > 2048 || body.trim().is_empty() {
        return Err(Error::bad("技能名称需 1–80 字，说明需 1–2048 字，正文不能为空"));
    }
    Ok(Skill { id: id(), name: name.into(), description: description.into(), body, enabled: false })
}

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Skill> {
    Ok(Skill { id: r.get(0)?, name: r.get(1)?, description: r.get(2)?, body: r.get(3)?, enabled: r.get(4)? })
}

pub(super) fn active(app: &App, id: &str) -> Result<Skill> {
    app.db()?.query_row("SELECT id,name,description,body,enabled FROM skills WHERE id=? AND enabled=1", [id], row)
        .optional()?.ok_or_else(|| Error::bad("技能已停用或卸载"))
}

pub(super) async fn list(State(app): State<App>) -> Result<Json<Vec<Skill>>> {
    let db = app.db()?;
    let mut stmt = db.prepare("SELECT id,name,description,body,enabled FROM skills ORDER BY name COLLATE NOCASE")?;
    let items = stmt.query_map([], row)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Json(items))
}

pub(super) async fn install(State(app): State<App>, Json(input): Json<Install>) -> Result<Json<Skill>> {
    // Markdown only. Never read paths, load scripts or interpret permissions from front matter.
    let skill = parse(&input.markdown)?;
    let count = app.db()?.execute(
        "INSERT INTO skills(id,name,description,body,enabled) VALUES(?,?,?,?,0) ON CONFLICT(name) DO NOTHING",
        params![skill.id, skill.name, skill.description, skill.body],
    )?;
    if count == 0 { return Err(Error::conflict("同名技能已安装")); }
    Ok(Json(skill))
}

pub(super) async fn toggle(State(app): State<App>, Path(id): Path<String>, Json(input): Json<Toggle>) -> Result<Json<bool>> {
    if app.db()?.execute("UPDATE skills SET enabled=? WHERE id=?", params![input.enabled,id])? == 0 {
        return Err(Error::not_found("技能不存在"));
    }
    Ok(Json(input.enabled))
}

pub(super) async fn remove(State(app): State<App>, Path(id): Path<String>) -> Result<Json<bool>> {
    if app.db()?.execute("DELETE FROM skills WHERE id=?", [id])? == 0 {
        return Err(Error::not_found("技能不存在"));
    }
    Ok(Json(true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skill_is_inert_markdown() {
        let input = "\u{feff}---\r\nname: 镜头\r\ndescription: >-\r\n  编排\r\n  视频\r\nallowed-tools: shell\r\n---\r\n# 镜头\r\n```sh\r\nexit 1\r\n```";
        let skill = parse(input).unwrap();
        assert_eq!(skill.description, "编排 视频");
        assert!(!skill.enabled);
        assert!(skill.body.contains("exit 1"));
        assert!(parse("---\nname: Bad\n---\nBody").is_err());
        assert!(parse("---\nname: Bad\ndescription: incomplete").is_err());
    }
}
