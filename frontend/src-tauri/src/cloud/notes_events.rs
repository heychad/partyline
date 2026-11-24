//! Parse the provider stream without logging meeting content.
use serde_json::Value;

// SSE bytes may split within UTF-8 characters or between either newline in a separator.
#[derive(Default)]
pub(crate) struct Sse {
    buffer: Vec<u8>,
}
impl Sse {
    pub(crate) fn push(&mut self, bytes: &[u8]) -> Result<Vec<Value>, String> {
        self.buffer.extend_from_slice(bytes);
        let mut out = Vec::new();
        loop {
            let boundary = self
                .buffer
                .windows(2)
                .position(|w| w == b"\n\n")
                .map(|n| (n, 2))
                .or_else(|| {
                    self.buffer
                        .windows(4)
                        .position(|w| w == b"\r\n\r\n")
                        .map(|n| (n, 4))
                });
            let Some((n, sep)) = boundary else {
                break;
            };
            let block = String::from_utf8(self.buffer.drain(..n + sep).collect())
                .map_err(|_| "Invalid text in the notes response.".to_string())?;
            let data = block
                .lines()
                .filter_map(|line| line.strip_prefix("data:").map(str::trim_start))
                .collect::<Vec<_>>()
                .join("\n");
            if !data.is_empty() && data != "[DONE]" {
                out.push(
                    serde_json::from_str(&data)
                        .map_err(|_| "Invalid notes response.".to_string())?,
                );
            }
        }
        Ok(out)
    }
}
#[derive(Debug)]
pub(crate) enum StreamFailure {
    Capacity,
    Other(String),
}

impl From<String> for StreamFailure {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}

impl From<&str> for StreamFailure {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

impl StreamFailure {
    pub(crate) fn message(self) -> String {
        match self {
            Self::Capacity => "Terra could not summarize a section. Your previous notes are saved. Refresh notes to retry.".into(),
            Self::Other(message) => message,
        }
    }
}

pub(crate) fn event(v: &Value, draft: &mut String) -> Result<bool, StreamFailure> {
    match v["type"].as_str().unwrap_or("") {
        "response.output_text.delta" => {
            draft.push_str(v["delta"].as_str().unwrap_or(""));
        }
        "response.completed" => {
            return if draft.trim().is_empty() {
                Err("Terra returned no notes. Try refreshing them.".into())
            } else {
                Ok(true)
            }
        }
        "response.incomplete" => {
            return Err(match v["response"]["incomplete_details"]["reason"].as_str() {
                Some("max_output_tokens") => StreamFailure::Capacity,
                Some("content_filter") => "Terra could not complete these notes because of a content restriction. Previous notes are saved.".into(),
                _ => "Terra stopped generating notes early. Previous notes are saved. Try refreshing.".into(),
            });
        }
        "response.failed" | "error" => {
            let code = v["response"]["error"]["code"]
                .as_str()
                .or_else(|| v["code"].as_str());
            if code == Some("context_length_exceeded") {
                return Err(StreamFailure::Capacity);
            }
            return Err(match code {
                Some("rate_limit_exceeded") => "Terra is rate limited. Previous notes are saved. Wait a moment and refresh.",
                Some("insufficient_quota") => "OpenAI credits are unavailable. Previous notes are saved. Check your account and refresh.",
                _ => "Terra reported a generation error. Previous notes are saved. Try refreshing.",
            }.into());
        }
        "response.refusal.delta" => {
            return Err("Terra declined to generate these notes. Your transcript is saved.".into())
        }
        _ => {}
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn sse_handles_every_byte_split_and_utf8() {
        let input="event: response.output_text.delta\r\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"café 🎧\"}\r\n\r\ndata: {\"type\":\"response.completed\"}\r\n\r\n";
        let mut p = Sse::default();
        let mut draft = String::new();
        let mut done = false;
        for b in input.as_bytes() {
            for v in p.push(&[*b]).unwrap() {
                done |= event(&v, &mut draft).unwrap();
            }
        }
        assert!(done);
        assert_eq!(draft, "café 🎧");
    }
    #[test]
    fn long_note_deltas_are_preserved_and_capacity_errors_can_split_the_input() {
        let text = "long meeting notes ".repeat(8_000);
        let mut draft = String::new();
        assert!(!event(&json!({"type":"response.output_text.delta","delta":text}), &mut draft).unwrap());
        assert!(event(&json!({"type":"response.completed"}), &mut draft).unwrap());
        assert_eq!(draft, text);
        assert!(matches!(event(&json!({"type":"response.failed","response":{"error":{"code":"context_length_exceeded"}}}), &mut draft), Err(StreamFailure::Capacity)));
    }

    #[test]
    fn incomplete_is_not_success() {
        assert!(event(
            &json!({"type":"response.incomplete"}),
            &mut "Partial".into()
        )
        .is_err());
        assert!(event(&json!({"type":"response.completed"}), &mut String::new()).is_err());
        assert!(matches!(
            event(
                &json!({
                    "type":"response.incomplete",
                    "response":{"incomplete_details":{"reason":"max_output_tokens"}}
                }),
                &mut "Partial".into()
            ),
            Err(StreamFailure::Capacity)
        ));
        assert!(matches!(
            event(
                &json!({
                    "type":"response.incomplete",
                    "response":{"incomplete_details":{"reason":"content_filter"}}
                }),
                &mut "Partial".into()
            ),
            Err(StreamFailure::Other(_))
        ));
    }
}
