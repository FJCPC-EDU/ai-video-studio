use crate::{Error, Result};
use serde_json::Value;

const MAX_RESPONSE: usize = 256 * 1024;

#[derive(Default)]
pub(super) struct Completion {
    pub text: String,
    pub tool: String,
    pub arguments: String,
    pub done: bool,
    pending: Vec<u8>,
    data: Vec<u8>,
}

impl Completion {
    // Buffer raw bytes until a complete SSE event. A UTF-8 character may span chunks.
    pub fn push(&mut self, chunk: &[u8]) -> Result<()> {
        for part in chunk.split_inclusive(|&b| b == b'\n') {
            if self.done { break; }
            if self.pending.len() + part.len() > MAX_RESPONSE {
                return Err(Error::upstream("对话数据行过长"));
            }
            self.pending.extend_from_slice(part);
            if !part.ends_with(b"\n") { continue; }
            self.pending.pop();
            if self.pending.ends_with(b"\r") { self.pending.pop(); }
            if self.pending.is_empty() && !self.data.is_empty() {
                self.event()?;
                self.data.clear();
            } else if let Some(bytes) = self.pending.strip_prefix(b"data:") {
                if self.data.len() + bytes.len() > MAX_RESPONSE {
                    return Err(Error::upstream("对话事件过长"));
                }
                if !self.data.is_empty() { self.data.push(b'\n'); }
                self.data.extend_from_slice(bytes.strip_prefix(b" ").unwrap_or(bytes));
            }
            self.pending.clear();
        }
        Ok(())
    }

    fn event(&mut self) -> Result<()> {
        if self.data == b"[DONE]" {
            self.done = true;
            return Ok(());
        }
        let event: Value = serde_json::from_slice(&self.data)
            .map_err(|_| Error::upstream("渠道未返回 Chat Completions 流格式"))?;
        if !event["error"].is_null() { return Err(Error::upstream("渠道在输出过程中返回错误")); }
        let choice = &event["choices"][0];
        let delta = &choice["delta"];
        if let Some(content) = delta["content"].as_str() { self.text.push_str(content); }
        if let Some(calls) = delta["tool_calls"].as_array() {
            for call in calls {
                if call["index"].as_u64() != Some(0) {
                    return Err(Error::upstream("每轮只支持一个工具，请拆分请求"));
                }
                let f = &call["function"];
                self.tool.push_str(f["name"].as_str().unwrap_or_default());
                self.arguments.push_str(f["arguments"].as_str().unwrap_or_default());
            }
        }
        if self.text.len() + self.tool.len() + self.arguments.len() > MAX_RESPONSE {
            return Err(Error::upstream("回复过长，请缩小请求范围"));
        }
        match choice["finish_reason"].as_str() {
            Some("stop" | "tool_calls") => self.done = true,
            Some("length") => return Err(Error::upstream("达到模型输出上限，回复已截断")),
            Some(_) => return Err(Error::upstream("渠道拒绝或中止了本次回复")),
            None => (),
        }
        Ok(())
    }

    pub fn finish(&mut self) -> Result<()> {
        self.push(b"\n\n")?;
        if !self.done { return Err(Error::upstream("对话流意外中断或渠道不支持 SSE")); }
        if self.tool.is_empty() && (self.text.trim().is_empty() || !self.arguments.is_empty()) {
            return Err(Error::upstream("渠道未返回有效内容"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arbitrary_chunk_boundaries_and_multiline_events() {
        let raw = concat!(
            ": ping\r\n\r\n",
            "data: {\"choices\":[\r\ndata: {\"delta\":{\"content\":\"极光\"}}]}\r\n\r\n",
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"search_assets","arguments":"{\"query\":"}}]}}]}"#,
            "\n\n",
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"海\"}"}}]},"finish_reason":"tool_calls"}]}"#,
        );
        let mut reply = Completion::default();
        for byte in raw.as_bytes().chunks(1) { reply.push(byte).unwrap(); }
        reply.finish().unwrap();
        assert_eq!(reply.text, "极光");
        assert_eq!(reply.tool, "search_assets");
        assert_eq!(reply.arguments, r#"{"query":"海"}"#);
    }

    #[test]
    fn incomplete_stream_is_never_successful() {
        let mut reply = Completion::default();
        reply.push(b"data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n").unwrap();
        assert!(reply.finish().is_err());
        reply.push(b"data: [DONE]\n\n").unwrap();
        reply.finish().unwrap();
    }
}
