//! Bounded result samples for SQL repairs and import rehearsals. Row count limits are a separate
//! concern: a single very long cell must not imply extra rows, or vice versa.
pub(crate) const SAMPLE_COLUMNS: usize = 8;
pub(crate) const SAMPLE_ROWS: usize = 5;
pub(crate) const TEXT_LIMIT: usize = 160;

#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SampleInfo {
    pub column_count: usize,
    pub clipped: bool,
}

impl SampleInfo {
    pub(crate) fn new(column_count: usize) -> Self {
        Self {
            column_count,
            clipped: false,
        }
    }

    pub(crate) fn text(&mut self, text: &str) -> String {
        if let Some((end, _)) = text.char_indices().nth(TEXT_LIMIT) {
            self.clipped = true;
            format!("{}…", &text[..end])
        } else {
            text.to_owned()
        }
    }

    pub(crate) fn bytes(&mut self, bytes: &[u8]) -> String {
        // At most four UTF-8 bytes per character. Decode just enough to know
        // whether the 161st character exists, even for a multi-MiB value.
        let prefix = &bytes[..bytes.len().min(4 * (TEXT_LIMIT + 1))];
        self.text(&String::from_utf8_lossy(prefix))
    }
}

// Keep binary summaries distinct from literal text such as “BLOB · 3 B”.
pub(crate) fn binary(bytes: usize) -> serde_json::Value {
    serde_json::json!({ "binaryBytes": bytes })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncation_is_visible_and_never_splits_a_unicode_scalar() {
        let mut sample = SampleInfo::new(10);
        let exact = "🍐".repeat(TEXT_LIMIT);
        assert_eq!(sample.bytes(exact.as_bytes()), exact);
        assert!(!sample.clipped);
        let long = exact.clone() + &"名".repeat(2_000);
        assert_eq!(sample.bytes(long.as_bytes()), format!("{exact}…"));
        assert_eq!(sample.text(&long), format!("{exact}…"));
        assert_eq!(sample.text("short"), "short");
        assert!(sample.clipped);
        assert_ne!(binary(3), "BLOB · 3 B");
    }
}
