use super::{stream::Completion, Chat};
use crate::{ai, assets, App, Error, Result};
use serde_json::{json, Value};

fn function(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({"type":"function","function":{"name":name,"description":description,
        "parameters":{"type":"object","properties":properties,"required":required,"additionalProperties":false}}})
}

pub(super) fn definitions(input: &Chat, has_image: bool) -> Value {
    let mut tools = vec![function("search_assets", "按名称或标签搜索本地素材，最多显示 8 项",
        json!({"query":{"type":"string","maxLength":128}}), &["query"])];
    let size = json!({"type":"integer","minimum":1,"maximum":8192});
    let prompt = json!({"type":"string","minLength":1,"maxLength":4000});
    if input.image.is_some() {
        tools.push(function("generate_image", "提交待确认的图片生成方案",
            json!({"prompt":prompt,"width":size,"height":size,"count":{"type":"integer","minimum":1,"maximum":4}}), &["prompt"]));
    }
    if input.video.is_some() {
        let mut props = json!({"prompt":prompt,"width":size,"height":size,"seconds":{"type":"integer","minimum":1,"maximum":60}});
        if has_image { props["useSelected"] = json!({"type":"boolean","description":"以选中图片为首帧"}); }
        tools.push(function("generate_video", "提交待确认的视频生成方案",props,&["prompt"]));
    }
    if has_image {
        let bound = json!({"type":"integer","minimum":64,"maximum":4096});
        tools.push(function("edit_image", "转换选中图片格式或等比缩放后保存副本，尺寸需同时提供宽和高，须确认", json!({
            "width":bound,"height":bound,"format":{"type":"string","enum":["png","jpg"]}
        }), &["format"]));
    }
    Value::Array(tools)
}

// Allow only scalar arguments declared by the selected tool. Never accept IDs, paths,
// provider credentials or provenance from model output.
fn arguments(schema: &Value, raw: &str) -> Result<Value> {
    let invalid = || Error::bad("工具参数不符合要求，请调整描述后重试");
    let value: Value = serde_json::from_str(raw).map_err(|_| invalid())?;
    let args = value.as_object().ok_or_else(invalid)?;
    if args.is_empty() { return Err(invalid()); }
    for key in schema["required"].as_array().ok_or_else(invalid)? {
        if !args.contains_key(key.as_str().ok_or_else(invalid)?) { return Err(invalid()); }
    }
    for (key,v) in args {
        let field = &schema["properties"][key.as_str()];
        let valid = match field["type"].as_str() {
            Some("boolean") => v.is_boolean(),
            Some("integer") => v.as_i64().is_some_and(|n| n >= field["minimum"].as_i64().unwrap_or(i64::MIN)
                && n <= field["maximum"].as_i64().unwrap_or(i64::MAX)),
            Some("string") => v.as_str().is_some_and(|s| {
                let len = s.trim().chars().count() as u64;
                len >= field["minLength"].as_u64().unwrap_or(0)
                    && s.chars().count() as u64 <= field["maxLength"].as_u64().unwrap_or(4000)
                    && field["enum"].as_array().is_none_or(|values| values.contains(v))
            }),
            _ => false,
        };
        if !valid { return Err(invalid()); }
    }
    Ok(value)
}

pub(super) fn resolve(app: &App, input: &Chat, reply: &Completion) -> Result<Option<Value>> {
    if reply.tool.is_empty() { return Ok(None); }
    let denied = || Error::bad("该工具未启用或当前上下文不支持此操作");
    if !input.tools { return Err(denied()); }
    let selected = input.asset_id.as_deref().map(|uid| assets::get(app,uid)).transpose()?;
    let tools = definitions(input,selected.as_ref().is_some_and(|a| a.kind == "image"));
    let tool = tools.as_array().and_then(|items| items.iter().find(|item|
        item["function"]["name"].as_str() == Some(reply.tool.as_str()))).ok_or_else(denied)?;
    let mut params = arguments(&tool["function"]["parameters"], &reply.arguments)?;
    let kind = match reply.tool.as_str() {
        "search_assets" => {
            let query = params["query"].as_str().ok_or_else(denied)?.trim();
            let ids = assets::search(app,query,8)?.into_iter().map(|a| a.id).collect::<Vec<_>>();
            return Ok(Some(json!({"kind":"search","query":query,"assetIds":ids})));
        }
        "edit_image" => {
            if params["width"].is_null() != params["height"].is_null() {
                return Err(Error::bad("图片缩放需要同时提供宽度和高度"));
            }
            params["assetId"] = json!(input.asset_id);
            return Ok(Some(json!({"kind":"process","params":params})));
        }
        "generate_image" | "generate_video" => {
            let video = reply.tool == "generate_video";
            let target = (if video { &input.video } else { &input.image }).as_ref().ok_or_else(denied)?;
            let first = params.as_object_mut().and_then(|obj| obj.remove("useSelected")) == Some(Value::Bool(true));
            let kind = if video { "video" } else { "image" };
            ai::provider(app,&target.provider_id,&target.model,if first { "imageToVideo" } else { kind })?;
            if first { params["firstAssetId"] = json!(input.asset_id); }
            params["providerId"] = json!(target.provider_id);
            params["model"] = json!(target.model);
            if params["width"].is_null() { params["width"] = json!(if video {1280} else {1024}); }
            if params["height"].is_null() { params["height"] = json!(if video {720} else {1024}); }
            if video && params["seconds"].is_null() { params["seconds"] = json!(4); }
            if !video && params["count"].is_null() { params["count"] = json!(1); }
            kind
        }
        _ => return Err(denied()),
    };
    if let Some(skill) = &input.skill_id {
        params["source"] = json!("skill");
        params["skillId"] = json!(skill);
    } else { params["source"] = json!("chat"); }
    Ok(Some(json!({"kind":kind,"params":params})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_arguments_cannot_override_selected_resources() {
        let input: Chat = serde_json::from_value(json!({"providerId":"p","model":"m","prompt":"draw",
            "tools":true,"image":{"providerId":"p","model":"i"}})).unwrap();
        let tools = definitions(&input,false);
        let schema = &tools[1]["function"]["parameters"];
        assert!(arguments(schema,r#"{"prompt":"sky","width":8192}"#).is_ok());
        for invalid in [r#"{"prompt":"sky","assetId":"other"}"#,r#"{"width":128}"#,
            r#"{"prompt":"sky","count":5}"#,r#"{"prompt":"sky","width":8193}"#,r#"{"prompt":" "}"#] {
            assert!(arguments(schema,invalid).is_err());
        }
        assert_eq!(tools.as_array().unwrap().len(),2);
    }
}
