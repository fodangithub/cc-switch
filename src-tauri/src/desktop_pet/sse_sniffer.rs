//! Non-blocking, zero-overhead-when-disabled proxy SSE & non-streaming sniffer.
//!
//! Extracts ONLY sanitized phase & tool names across all 4 wire protocols:
//! - Anthropic / Claude SSE & JSON
//! - OpenAI Chat Completions SSE & JSON
//! - OpenAI Responses / Codex SSE & JSON
//! - Gemini SSE & JSON
//!
//! Never inspects or forwards prompts, tool arguments, file paths, or secrets.

use serde_json::Value;

use super::activity::{report_activity, sanitize_tool_name};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SniffedSignal {
    Thinking,
    Writing { approx_chars: usize },
    ToolUse { name: String },
    Done,
}

/// Metadata attached to a proxied stream so the SSE observer can tag events without locking.
#[derive(Debug, Clone)]
pub struct PetStreamContext {
    pub app_type: &'static str,
    pub session_id: String,
    pub model: Option<String>,
}

/// Fast-path SSE frame observer called from `response_processor.rs`.
/// Returns immediately via a single relaxed atomic check when the desktop pet is disabled.
pub fn observe_sse_event(ctx: &PetStreamContext, event_name: Option<&str>, data: &str) {
    if !super::is_active() {
        return;
    }
    for sig in parse_sse_signals(event_name, data) {
        emit_signal(ctx.app_type, &ctx.session_id, ctx.model.as_deref(), sig);
    }
}

/// Non-streaming JSON response observer called from `response_processor.rs`.
pub fn observe_non_streaming_json(
    app_type: &str,
    session_id: &str,
    model: Option<&str>,
    json_value: &Value,
) {
    if !super::is_active() {
        return;
    }
    let signals = parse_non_streaming_signals(json_value);
    if signals.is_empty() {
        report_activity(app_type, session_id, model, "done", None, "proxy", 0, None);
        return;
    }
    for sig in signals {
        emit_signal(app_type, session_id, model, sig);
    }
}

/// Report request start (thinking/waiting) when a proxied request begins.
pub fn observe_request_start(app_type: &str, session_id: &str, model: Option<&str>) {
    if !super::is_active() {
        return;
    }
    report_activity(app_type, session_id, model, "thinking", None, "proxy", 0, None);
}

fn emit_signal(app_type: &str, session_id: &str, model: Option<&str>, sig: SniffedSignal) {
    match sig {
        SniffedSignal::Thinking => {
            report_activity(app_type, session_id, model, "thinking", None, "proxy", 0, None);
        }
        SniffedSignal::Writing { approx_chars } => {
            report_activity(
                app_type,
                session_id,
                model,
                "writing",
                None,
                "proxy",
                approx_chars,
                None,
            );
        }
        SniffedSignal::ToolUse { name } => {
            report_activity(
                app_type,
                session_id,
                model,
                "tool_use",
                Some(&name),
                "proxy",
                0,
                None,
            );
        }
        SniffedSignal::Done => {
            report_activity(app_type, session_id, model, "done", None, "proxy", 0, None);
        }
    }
}

/// Cheap substring pre-check so normal text/ping frames avoid JSON parsing unless relevant.
fn looks_interesting_for_json(event_name: Option<&str>, data: &str) -> bool {
    if let Some(ev) = event_name {
        if matches!(
            ev,
            "content_block_start"
                | "content_block_delta"
                | "message_delta"
                | "message_stop"
                | "response.output_item.added"
                | "response.output_text.delta"
                | "response.reasoning_summary_text.delta"
                | "response.reasoning_text.delta"
                | "response.completed"
        ) {
            return true;
        }
    }
    // Fast substring checks across Anthropic, OpenAI Chat, OpenAI Responses, and Gemini
    data.contains("tool_use")
        || data.contains("tool_calls")
        || data.contains("function_call")
        || data.contains("functionCall")
        || data.contains("web_search")
        || data.contains("thinking")
        || data.contains("reasoning")
        || data.contains("thought")
        || data.contains("content_block_start")
        || data.contains("text_delta")
        || data.contains("output_text")
        || data.contains("message_stop")
        || data.contains("stop_reason")
        || data.contains("finish_reason")
        || data.contains("finishReason")
        || data.contains("response.completed")
        || data.contains("\"delta\"")
        || data.contains("\"candidates\"")
}

/// Pure SSE signal extractor (unit-tested for all 4 protocols).
pub fn parse_sse_signals(event_name: Option<&str>, data: &str) -> Vec<SniffedSignal> {
    let trimmed = data.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed == "[DONE]" {
        return vec![SniffedSignal::Done];
    }
    if !looks_interesting_for_json(event_name, trimmed) {
        return Vec::new();
    }

    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    let msg_type = val
        .get("type")
        .and_then(Value::as_str)
        .or(event_name)
        .unwrap_or("");

    // 1. Anthropic / Claude SSE
    match msg_type {
        "content_block_start" => {
            if let Some(block) = val.get("content_block") {
                match block.get("type").and_then(Value::as_str) {
                    Some("thinking" | "redacted_thinking") => out.push(SniffedSignal::Thinking),
                    Some("text") => out.push(SniffedSignal::Writing { approx_chars: 1 }),
                    Some("tool_use" | "server_tool_use") => {
                        if let Some(name) = block
                            .get("name")
                            .and_then(Value::as_str)
                            .and_then(sanitize_tool_name)
                        {
                            out.push(SniffedSignal::ToolUse { name });
                        }
                    }
                    _ => {}
                }
            }
            return out;
        }
        "content_block_delta" => {
            if let Some(delta) = val.get("delta") {
                match delta.get("type").and_then(Value::as_str) {
                    Some("thinking_delta") => out.push(SniffedSignal::Thinking),
                    Some("text_delta") => {
                        let chars = delta
                            .get("text")
                            .and_then(Value::as_str)
                            .map(|s| s.chars().count())
                            .unwrap_or(1);
                        out.push(SniffedSignal::Writing {
                            approx_chars: chars.max(1),
                        });
                    }
                    _ => {}
                }
            }
            return out;
        }
        "message_delta" => {
            if let Some(stop_reason) = val
                .get("delta")
                .and_then(|d| d.get("stop_reason"))
                .and_then(Value::as_str)
            {
                if stop_reason == "end_turn" || stop_reason == "max_tokens" || stop_reason == "stop_sequence" {
                    out.push(SniffedSignal::Done);
                }
            }
            return out;
        }
        "message_stop" => {
            out.push(SniffedSignal::Done);
            return out;
        }
        // 2. OpenAI Responses / Codex SSE
        "response.output_item.added" => {
            if let Some(item) = val.get("item") {
                match item.get("type").and_then(Value::as_str) {
                    Some("reasoning") => out.push(SniffedSignal::Thinking),
                    Some("function_call" | "custom_tool_call") => {
                        if let Some(name) = item
                            .get("name")
                            .and_then(Value::as_str)
                            .and_then(sanitize_tool_name)
                        {
                            out.push(SniffedSignal::ToolUse { name });
                        }
                    }
                    Some("web_search_call") => {
                        out.push(SniffedSignal::ToolUse {
                            name: "web_search".to_string(),
                        });
                    }
                    Some("mcp_call") => {
                        let name = item
                            .get("name")
                            .and_then(Value::as_str)
                            .and_then(sanitize_tool_name)
                            .unwrap_or_else(|| "mcp_call".to_string());
                        out.push(SniffedSignal::ToolUse { name });
                    }
                    _ => {}
                }
            }
            return out;
        }
        "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
            out.push(SniffedSignal::Thinking);
            return out;
        }
        "response.output_text.delta" => {
            let chars = val
                .get("delta")
                .and_then(Value::as_str)
                .map(|s| s.chars().count())
                .unwrap_or(1);
            out.push(SniffedSignal::Writing {
                approx_chars: chars.max(1),
            });
            return out;
        }
        "response.completed" | "response.incomplete" => {
            out.push(SniffedSignal::Done);
            return out;
        }
        _ => {}
    }

    // 3. OpenAI Chat Completions SSE (`choices[0].delta`)
    if let Some(choices) = val.get("choices").and_then(Value::as_array) {
        if let Some(choice) = choices.first() {
            if let Some(delta) = choice.get("delta") {
                if let Some(tcs) = delta.get("tool_calls").and_then(Value::as_array) {
                    for tc in tcs {
                        if let Some(name) = tc
                            .get("function")
                            .and_then(|f| f.get("name"))
                            .and_then(Value::as_str)
                            .and_then(sanitize_tool_name)
                        {
                            out.push(SniffedSignal::ToolUse { name });
                        }
                    }
                }
                if delta
                    .get("reasoning_content")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                    || delta
                        .get("reasoning")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
                {
                    out.push(SniffedSignal::Thinking);
                }
                if let Some(content) = delta.get("content").and_then(Value::as_str) {
                    if !content.is_empty() {
                        out.push(SniffedSignal::Writing {
                            approx_chars: content.chars().count(),
                        });
                    }
                }
            }
            if let Some(finish) = choice.get("finish_reason").and_then(Value::as_str) {
                if !finish.is_empty() && finish != "tool_calls" {
                    out.push(SniffedSignal::Done);
                }
            }
        }
        return out;
    }

    // 4. Gemini SSE (`candidates[0].content.parts[*]`)
    if let Some(candidates) = val.get("candidates").and_then(Value::as_array) {
        if let Some(cand) = candidates.first() {
            if let Some(parts) = cand
                .get("content")
                .and_then(|c| c.get("parts"))
                .and_then(Value::as_array)
            {
                for part in parts {
                    if let Some(name) = part
                        .get("functionCall")
                        .and_then(|fc| fc.get("name"))
                        .and_then(Value::as_str)
                        .and_then(sanitize_tool_name)
                    {
                        out.push(SniffedSignal::ToolUse { name });
                    } else if part.get("thought").and_then(Value::as_bool) == Some(true) {
                        out.push(SniffedSignal::Thinking);
                    } else if let Some(text) = part.get("text").and_then(Value::as_str) {
                        if !text.is_empty() {
                            out.push(SniffedSignal::Writing {
                                approx_chars: text.chars().count(),
                            });
                        }
                    }
                }
            }
            if let Some(reason) = cand.get("finishReason").and_then(Value::as_str) {
                if !reason.is_empty() && reason != "UNSPECIFIED" {
                    out.push(SniffedSignal::Done);
                }
            }
        }
    }

    out
}

/// Extract tool/writing/done signals from a single non-streaming JSON response across all 4 protocols.
pub fn parse_non_streaming_signals(val: &Value) -> Vec<SniffedSignal> {
    let mut out = Vec::new();

    // Anthropic: content[] array
    if let Some(content) = val.get("content").and_then(Value::as_array) {
        for block in content {
            if matches!(
                block.get("type").and_then(Value::as_str),
                Some("tool_use" | "server_tool_use")
            ) {
                if let Some(name) = block
                    .get("name")
                    .and_then(Value::as_str)
                    .and_then(sanitize_tool_name)
                {
                    out.push(SniffedSignal::ToolUse { name });
                }
            }
        }
    }

    // OpenAI Chat: choices[0].message.tool_calls[]
    if let Some(tcs) = val
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("tool_calls"))
        .and_then(Value::as_array)
    {
        for tc in tcs {
            if let Some(name) = tc
                .get("function")
                .and_then(|f| f.get("name"))
                .and_then(Value::as_str)
                .and_then(sanitize_tool_name)
            {
                out.push(SniffedSignal::ToolUse { name });
            }
        }
    }

    // OpenAI Responses: output[] array
    if let Some(items) = val.get("output").and_then(Value::as_array) {
        for item in items {
            match item.get("type").and_then(Value::as_str) {
                Some("function_call" | "custom_tool_call") => {
                    if let Some(name) = item
                        .get("name")
                        .and_then(Value::as_str)
                        .and_then(sanitize_tool_name)
                    {
                        out.push(SniffedSignal::ToolUse { name });
                    }
                }
                Some("web_search_call") => {
                    out.push(SniffedSignal::ToolUse {
                        name: "web_search".to_string(),
                    });
                }
                _ => {}
            }
        }
    }

    // Gemini: candidates[0].content.parts[]
    if let Some(parts) = val
        .get("candidates")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .and_then(|c| c.get("content"))
        .and_then(|c| c.get("parts"))
        .and_then(Value::as_array)
    {
        for part in parts {
            if let Some(name) = part
                .get("functionCall")
                .and_then(|fc| fc.get("name"))
                .and_then(Value::as_str)
                .and_then(sanitize_tool_name)
            {
                out.push(SniffedSignal::ToolUse { name });
            }
        }
    }

    if out.is_empty() {
        out.push(SniffedSignal::Done);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anthropic_sse_extracts_tool_thinking_text_and_done() {
        let tool = r#"{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"Grep","input":{"secret":"nope"}}}"#;
        assert_eq!(
            parse_sse_signals(Some("content_block_start"), tool),
            vec![SniffedSignal::ToolUse { name: "Grep".into() }]
        );

        let server_tool = r#"{"type":"content_block_start","content_block":{"type":"server_tool_use","name":"web_search"}}"#;
        assert_eq!(
            parse_sse_signals(Some("content_block_start"), server_tool),
            vec![SniffedSignal::ToolUse { name: "web_search".into() }]
        );

        let think = r#"{"type":"content_block_start","content_block":{"type":"thinking"}}"#;
        assert_eq!(
            parse_sse_signals(Some("content_block_start"), think),
            vec![SniffedSignal::Thinking]
        );

        let text = r#"{"type":"content_block_delta","delta":{"type":"text_delta","text":"hello world"}}"#;
        assert_eq!(
            parse_sse_signals(Some("content_block_delta"), text),
            vec![SniffedSignal::Writing { approx_chars: 11 }]
        );

        let stop = r#"{"type":"message_stop"}"#;
        assert_eq!(parse_sse_signals(Some("message_stop"), stop), vec![SniffedSignal::Done]);
    }

    #[test]
    fn openai_chat_sse_extracts_tool_reasoning_content_and_done() {
        let tool = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"Bash","arguments":"{\"cmd\":\"ls\"}"}}]}}]}"#;
        assert_eq!(
            parse_sse_signals(None, tool),
            vec![SniffedSignal::ToolUse { name: "Bash".into() }]
        );

        let reasoning = r#"{"choices":[{"delta":{"reasoning_content":"hmm"}}]}"#;
        assert_eq!(parse_sse_signals(None, reasoning), vec![SniffedSignal::Thinking]);

        let content = r#"{"choices":[{"delta":{"content":"abc"}}]}"#;
        assert_eq!(
            parse_sse_signals(None, content),
            vec![SniffedSignal::Writing { approx_chars: 3 }]
        );

        assert_eq!(parse_sse_signals(None, "[DONE]"), vec![SniffedSignal::Done]);
    }

    #[test]
    fn openai_responses_codex_sse_extracts_all_types() {
        let fn_call = r#"{"type":"response.output_item.added","item":{"type":"function_call","name":"apply_patch"}}"#;
        assert_eq!(
            parse_sse_signals(Some("response.output_item.added"), fn_call),
            vec![SniffedSignal::ToolUse { name: "apply_patch".into() }]
        );

        let custom = r#"{"type":"response.output_item.added","item":{"type":"custom_tool_call","name":"exec_command"}}"#;
        assert_eq!(
            parse_sse_signals(Some("response.output_item.added"), custom),
            vec![SniffedSignal::ToolUse { name: "exec_command".into() }]
        );

        let web = r#"{"type":"response.output_item.added","item":{"type":"web_search_call"}}"#;
        assert_eq!(
            parse_sse_signals(Some("response.output_item.added"), web),
            vec![SniffedSignal::ToolUse { name: "web_search".into() }]
        );

        let reason = r#"{"type":"response.output_item.added","item":{"type":"reasoning"}}"#;
        assert_eq!(
            parse_sse_signals(Some("response.output_item.added"), reason),
            vec![SniffedSignal::Thinking]
        );

        let completed = r#"{"type":"response.completed"}"#;
        assert_eq!(
            parse_sse_signals(Some("response.completed"), completed),
            vec![SniffedSignal::Done]
        );
    }

    #[test]
    fn gemini_sse_extracts_function_call_thought_and_text() {
        let fc = r#"{"candidates":[{"content":{"parts":[{"functionCall":{"name":"google_search","args":{"q":"secret"}}}]}}]}"#;
        assert_eq!(
            parse_sse_signals(None, fc),
            vec![SniffedSignal::ToolUse { name: "google_search".into() }]
        );

        let thought = r#"{"candidates":[{"content":{"parts":[{"thought":true,"text":"planning"}]}}]}"#;
        assert_eq!(parse_sse_signals(None, thought), vec![SniffedSignal::Thinking]);

        let text = r#"{"candidates":[{"content":{"parts":[{"text":"done!"}]},"finishReason":"STOP"}]}"#;
        assert_eq!(
            parse_sse_signals(None, text),
            vec![SniffedSignal::Writing { approx_chars: 5 }, SniffedSignal::Done]
        );
    }

    #[test]
    fn ignores_malformed_chunks_and_strips_unsafe_tool_chars() {
        assert!(parse_sse_signals(None, "{broken json").is_empty());
        assert!(parse_sse_signals(None, "").is_empty());

        let dirty = r#"{"type":"content_block_start","content_block":{"type":"tool_use","name":"Read;\"$()!"}}"#;
        assert_eq!(
            parse_sse_signals(Some("content_block_start"), dirty),
            vec![SniffedSignal::ToolUse { name: "Read".into() }]
        );
    }
}
