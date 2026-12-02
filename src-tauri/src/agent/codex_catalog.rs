//! Codex model metadata catalog for third-party provider models.
//!
//! Codex keeps a built-in metadata table for first-party model ids. A gateway model such as
//! `opencode-go/deepseek-v4.1-flash` is unknown to it, so Codex logs
//! "Model metadata … not found. Defaulting to fallback metadata" on every launch. Codex accepts
//! `-c model_catalog_json=<path>` pointing at `{"models":[…]}`; this module writes that file from
//! the provider's `/v1/models` metadata (or a conservative entry when nothing was fetched yet).

use crate::models::{CodexProviderCredential, ProviderModelInfo};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

/// Conservative context window used until the provider reports one.
const DEFAULT_CONTEXT_WINDOW: u64 = 272_000;
const DEFAULT_INSTRUCTIONS: &str =
    "You are Codex, a coding agent. You and the user share one workspace, and your job is to \
     collaborate with them until their goal is genuinely handled.";

/// Catalog files are keyed by the gateway identity, not the exact `/v1` suffix: Codex uses
/// `…/v1` while Claude credentials often use the bare host, and both should share one catalog.
fn catalog_key(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    let base = base.strip_suffix("/v1").unwrap_or(base);
    let mut hasher = Sha256::new();
    hasher.update(base.as_bytes());
    hasher
        .finalize()
        .iter()
        .take(8)
        .map(|b| format!("{:02x}", b))
        .collect()
}

pub fn catalog_path(base_url: &str) -> PathBuf {
    crate::storage::data_dir()
        .join("codex-model-catalogs")
        .join(format!("{}.json", catalog_key(base_url)))
}

fn effort_description(effort: &str) -> &'static str {
    match effort {
        "none" => "No extra reasoning",
        "minimal" => "Minimal reasoning",
        "low" => "Fast responses with lighter reasoning",
        "medium" => "Balances speed and reasoning depth for everyday tasks",
        "high" => "Greater reasoning depth for complex problems",
        "xhigh" | "max" => "Extra high reasoning depth for complex problems",
        _ => "Provider reasoning level",
    }
}

fn default_levels() -> Vec<String> {
    vec!["low".into(), "medium".into(), "high".into()]
}

/// Build one catalog model object. Only the fields Codex requires are emitted; everything else
/// falls back to its own defaults. Verified against `codex-cli 0.172.0`.
fn model_entry(
    slug: &str,
    display_name: Option<&str>,
    description: Option<&str>,
    context_window: Option<u64>,
    levels: Vec<String>,
) -> Value {
    let levels = if levels.is_empty() {
        default_levels()
    } else {
        levels
    };
    let ctx = context_window.unwrap_or(DEFAULT_CONTEXT_WINDOW).max(1024);
    let default_level = if levels.iter().any(|l| l == "medium") {
        "medium"
    } else {
        levels.first().map(String::as_str).unwrap_or("medium")
    };
    let supported: Vec<Value> = levels
        .iter()
        .map(|effort| {
            json!({
                "effort": effort,
                "description": effort_description(effort),
            })
        })
        .collect();

    json!({
        "slug": slug,
        "display_name": display_name.unwrap_or(slug),
        "description": description.unwrap_or("Third-party provider model"),
        "context_window": ctx,
        "max_context_window": ctx,
        "default_reasoning_level": default_level,
        "supported_reasoning_levels": supported,
        "shell_type": "shell_command",
        "visibility": "list",
        "supported_in_api": true,
        "priority": 1,
        "support_verbosity": true,
        "truncation_policy": { "mode": "tokens", "limit": 10000 },
        "experimental_supported_tools": [],
        "model_messages": { "instructions_template": DEFAULT_INSTRUCTIONS }
    })
}

fn entry_for(p: &ProviderModelInfo) -> Value {
    model_entry(
        &p.id,
        p.display_name.as_deref(),
        p.description.as_deref(),
        p.context_window,
        p.reasoning_levels.clone().unwrap_or_default(),
    )
}

/// Build the catalog document for a fetched provider model list.
pub fn build_catalog(models: &[ProviderModelInfo]) -> Value {
    json!({ "models": models.iter().map(entry_for).collect::<Vec<_>>() })
}

fn write_if_changed(path: &std::path::Path, text: &str) -> Result<(), String> {
    if std::fs::read_to_string(path).ok().as_deref() == Some(text) {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        crate::storage::ensure_dir(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(path, text).map_err(|e| format!("write {}: {}", path.display(), e))
}

/// Persist a catalog for the models returned by `list_provider_models`. Empty lists are ignored
/// so a transient failure can never wipe a previously good catalog.
pub fn write_catalog(base_url: &str, models: &[ProviderModelInfo]) -> Result<(), String> {
    if models.is_empty() {
        return Ok(());
    }
    let path = catalog_path(base_url);
    let text = serde_json::to_string(&build_catalog(models)).map_err(|e| e.to_string())?;
    write_if_changed(&path, &text)
}

/// Ensure the catalog for this provider contains the pinned model, then return its path.
/// `None` means there is no model to describe (plain Codex login) or the file could not be written.
pub fn ensure_provider_catalog(p: &CodexProviderCredential) -> Option<PathBuf> {
    let model = p.model.trim();
    if model.is_empty() {
        return None;
    }
    let path = catalog_path(&p.base_url);
    let existing = std::fs::read_to_string(&path).ok();
    let mut doc: Value = existing
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| json!({ "models": [] }));

    let mut models = doc
        .get("models")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let present = models
        .iter()
        .any(|m| m.get("slug").and_then(Value::as_str) == Some(model));
    if !present {
        models.push(model_entry(
            model,
            Some(model),
            Some(p.name.as_str()),
            None,
            default_levels(),
        ));
    }
    doc["models"] = Value::Array(models);
    let text = serde_json::to_string(&doc).ok()?;
    write_if_changed(&path, &text).ok()?;
    Some(path)
}

/// `-c model_catalog_json="<path>"` overrides for a provider session. Empty when the provider
/// pins no model.
pub fn catalog_config_args(p: &CodexProviderCredential) -> Vec<String> {
    match ensure_provider_catalog(p) {
        Some(path) => vec![
            "-c".to_string(),
            format!("model_catalog_json=\"{}\"", path.display()),
        ],
        None => vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_entries_carry_codex_required_fields() {
        let models = vec![ProviderModelInfo {
            id: "opencode-go/deepseek-v4.1-flash".into(),
            display_name: Some("DeepSeek V4.1 Flash".into()),
            description: None,
            context_window: Some(1_000_000),
            reasoning_levels: Some(vec!["low".into(), "high".into()]),
        }];
        let cat = build_catalog(&models);
        let m = &cat["models"][0];
        assert_eq!(m["slug"], "opencode-go/deepseek-v4.1-flash");
        assert_eq!(m["context_window"], 1_000_000);
        assert_eq!(m["max_context_window"], 1_000_000);
        assert_eq!(m["shell_type"], "shell_command");
        assert_eq!(m["visibility"], "list");
        assert_eq!(m["supported_in_api"], true);
        assert_eq!(m["supported_reasoning_levels"].as_array().unwrap().len(), 2);
        assert_eq!(m["default_reasoning_level"], "low"); // no medium → first level
        assert!(m["model_messages"]["instructions_template"].is_string());
    }

    #[test]
    fn empty_metadata_gets_safe_defaults() {
        let models = vec![ProviderModelInfo {
            id: "m".into(),
            display_name: None,
            description: None,
            context_window: None,
            reasoning_levels: None,
        }];
        let m = &build_catalog(&models)["models"][0];
        assert_eq!(m["display_name"], "m");
        assert_eq!(m["context_window"], DEFAULT_CONTEXT_WINDOW);
        assert_eq!(m["default_reasoning_level"], "medium");
    }

    #[test]
    fn catalog_key_ignores_trailing_slash_and_v1() {
        assert_eq!(catalog_key("http://h:1/v1"), catalog_key("http://h:1/"));
        assert_eq!(catalog_key("http://h:1/v1/"), catalog_key("http://h:1"));
        assert_ne!(catalog_key("http://h:1"), catalog_key("http://h:2"));
    }

    #[test]
    fn build_catalog_skips_nothing_and_keeps_order() {
        let models = vec![
            ProviderModelInfo {
                id: "a".into(),
                display_name: None,
                description: None,
                context_window: None,
                reasoning_levels: None,
            },
            ProviderModelInfo {
                id: "b".into(),
                display_name: None,
                description: None,
                context_window: None,
                reasoning_levels: None,
            },
        ];
        let cat = build_catalog(&models);
        assert_eq!(cat["models"][0]["slug"], "a");
        assert_eq!(cat["models"][1]["slug"], "b");
    }
}
