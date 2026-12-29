//! Compact estimates for the repaired statement on the isolated replica.
//! A full EXPLAIN may contain literal values, filter expressions or aliases.
//! Only selected structural fields leave the temporary PostgreSQL session.
use super::{error, valid_name, Result};
use serde_json::{json, Value};
use tokio_postgres::{Client, SimpleQueryMessage};

const MAX_BYTES: usize = 512 * 1024;
const MAX_NODES: usize = 80;
const MAX_DEPTH: usize = 16;

fn label(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        !s.is_empty()
            && s.len() <= 48
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'-'))
    })
}

fn collect(node: &Value, depth: usize, nodes: &mut Vec<Value>, truncated: &mut bool) {
    let Some(kind) = label(&node["Node Type"]) else {
        *truncated = true;
        return;
    };
    let name = |value: &Value| value.as_str().filter(|s| valid_name(s)).map(str::to_owned);
    nodes.push(json!({
        "depth": depth,
        "kind": kind,
        "relation": name(&node["Relation Name"]),
        "index": name(&node["Index Name"]),
        "operation": label(&node["Operation"]),
        "join": label(&node["Join Type"]),
        "rows": node["Plan Rows"].as_u64(),
        "cost": node["Total Cost"].as_f64(),
        "filtered": node.get("Filter").is_some() || node.get("Join Filter").is_some(),
    }));
    if let Some(children) = node["Plans"].as_array() {
        for child in children {
            if nodes.len() == MAX_NODES || depth == MAX_DEPTH {
                *truncated = true;
                break;
            }
            collect(child, depth + 1, nodes, truncated);
        }
    }
}

fn summary(text: &str) -> Option<Value> {
    if text.len() > MAX_BYTES {
        return None;
    }
    let output: Value = serde_json::from_str(text).ok()?;
    let mut nodes = Vec::new();
    let mut truncated = false;
    collect(&output[0]["Plan"], 0, &mut nodes, &mut truncated);
    if nodes.is_empty() {
        return None;
    }
    Some(json!({ "nodes": nodes, "truncated": truncated }))
}

// Caller has already parsed exactly one statement under the same session
// settings. Plain EXPLAIN estimates it without executing the DML again.
pub(super) async fn estimate(client: &Client, sql: &str) -> Result<Option<Value>> {
    client
        .batch_execute("SAVEPOINT kb_estimate")
        .await
        .map_err(error)?;
    let command = format!("EXPLAIN (FORMAT JSON, ANALYZE FALSE) {sql}");
    let estimate = match client.simple_query(&command).await {
        Ok(messages) => messages.iter().find_map(|message| match message {
            SimpleQueryMessage::Row(row) => summary(row.get(0)?),
            _ => None,
        }),
        Err(e)
            if e.is_closed()
                || e.code() == Some(&tokio_postgres::error::SqlState::QUERY_CANCELED) =>
        {
            return Err(error(e));
        }
        Err(_) => {
            // Planning diagnostics are optional. Keep the original query's
            // own success or failure authoritative.
            client
                .batch_execute("ROLLBACK TO SAVEPOINT kb_estimate")
                .await
                .map_err(error)?;
            None
        }
    };
    client
        .batch_execute("RELEASE SAVEPOINT kb_estimate")
        .await
        .map_err(error)?;
    Ok(estimate)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_bounded_structural_details_leave_the_plan() {
        let plan = json!([{
            "Query Text":"secret SQL",
            "Plan":{"Node Type":"Nested Loop", "Join Type":"Left","Plan Rows":1, "Total Cost":12.3,
            "Plans":[
                {"Node Type":"Seq Scan","Relation Name":"订单", "Filter":"name = 'secret'", "Alias":"secret"},
                {"Node Type":"Index Scan","Index Name":"by_id","Index Cond":"email = 'secret'"}
            ]}
        }]);
        let output = summary(&plan.to_string()).unwrap();
        assert!(!output.to_string().contains("secret"));
        assert_eq!(output["nodes"][0]["join"], "Left");
        assert_eq!(output["nodes"][1]["filtered"], true);
        assert_eq!(output["nodes"][1]["relation"], "订单");
        assert_eq!(output["nodes"][2]["index"], "by_id");
        assert_eq!(output["nodes"][2]["depth"], 1);
        assert_eq!(output["truncated"], false);
    }

    #[test]
    fn bounds_large_or_unexpected_plans() {
        for text in ["[]", "null", "{}", "not json", &" ".repeat(MAX_BYTES + 1)] {
            assert!(summary(text).is_none());
        }
        let mut tree = json!({"Node Type":"Seq Scan"});
        for _ in 0..(MAX_DEPTH + 4) {
            tree = json!({"Node Type":"Sort", "Plans":[tree]});
        }
        let bounded = summary(&json!([{"Plan":tree}]).to_string()).unwrap();
        assert_eq!(bounded["nodes"].as_array().unwrap().len(), MAX_DEPTH + 1);
        assert_eq!(bounded["truncated"], true);
        let wide = vec![json!({"Node Type":"Result"}); MAX_NODES];
        let output =
            summary(&json!([{"Plan":{"Node Type":"Append","Plans":wide}}]).to_string()).unwrap();
        assert_eq!(output["nodes"].as_array().unwrap().len(), MAX_NODES);
        assert_eq!(output["truncated"], true);
    }
}
