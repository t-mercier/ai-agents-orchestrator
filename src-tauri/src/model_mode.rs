//! The model mode of a Claude session: which model the main session runs on, and which
//! work it hands to subagents on another model.
//!
//! - **Max**: Opus for everything, subagents included.
//! - **Balanced** (default): the model the user chose; routine steps go to light subagents.
//! - **Eco**: Sonnet runs the session; investigations and plans go to an Opus subagent,
//!   routine steps to a light one.
//!
//! The mode is chosen at launch and recorded in notes.md (`model_mode:`), so Restart and
//! Resume relaunch with the same flags. It is never switched under a running session: the
//! prompt cache belongs to one model, and a switch re-reads the whole context at full price.
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ModelMode {
    Max,
    Balanced,
    Eco,
}

impl ModelMode {
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "max" => Some(Self::Max),
            "balanced" => Some(Self::Balanced),
            "eco" => Some(Self::Eco),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Max => "max",
            Self::Balanced => "balanced",
            Self::Eco => "eco",
        }
    }

    /// The model the mode puts the main session on; None keeps the user's choice.
    pub fn main_model(self) -> Option<&'static str> {
        match self {
            Self::Max => Some("opus"),
            Self::Balanced => None,
            Self::Eco => Some("sonnet"),
        }
    }

    /// The instruction appended to the system prompt, which tells the session what to
    /// delegate and on which model.
    pub fn instruction(self) -> &'static str {
        match self {
            Self::Max => concat!(
                "Model mode: Max. Use Opus for all work. When you start a subagent, ",
                "set its model to opus.",
            ),
            Self::Balanced => concat!(
                "Model mode: Balanced. Keep reasoning, planning and review in this session. ",
                "Hand routine mechanical steps (git push or pull, opening a pull request, ",
                "creating or updating a ticket, broad code or log searches) to a subagent ",
                "with model haiku, or sonnet when the step may need a decision such as a ",
                "merge conflict. Run dependent steps in order and stop at the first failure. ",
                "Ask the subagent for a short result only: the link, the status or the error.",
            ),
            Self::Eco => concat!(
                "Model mode: Eco. This session runs on Sonnet to save usage. ",
                "For an investigation (a root cause, unfamiliar code, a bug whose cause is ",
                "unknown) or for a plan or design, start a subagent with model opus and a ",
                "self-contained brief, then continue from its findings here. Do the ",
                "implementation and the iterations yourself. Hand routine mechanical steps ",
                "(git push or pull, opening a pull request, creating or updating a ticket, ",
                "broad code or log searches) to a subagent with model haiku, and ask it for ",
                "a short result only: the link, the status or the error.",
            ),
        }
    }
}

/// The global mode from a config: `modelMode`, Balanced when absent or unknown. A config
/// from 0.32 has only the `ecoMode` switch: on means Eco.
pub fn from_config(cfg: &Value) -> ModelMode {
    match cfg.get("modelMode") {
        Some(m) => m.as_str().and_then(ModelMode::parse),
        None => (cfg.get("ecoMode").and_then(Value::as_bool) == Some(true)).then_some(ModelMode::Eco),
    }
    .unwrap_or(ModelMode::Balanced)
}

/// The mode a session's notes.md records: `model_mode:`, or `eco_mode: true` from 0.32.
/// None otherwise: the session relaunches with no mode applied.
pub fn notes_mode(content: &str) -> Option<ModelMode> {
    let notes = crate::reader::parse_frontmatter(content);
    match notes.get("model_mode") {
        Some(m) => ModelMode::parse(m),
        None => notes.get("eco_mode").filter(|v| v.trim() == "true").map(|_| ModelMode::Eco),
    }
}

/// ` --append-system-prompt '<instruction>'` for a mode, empty without one.
pub fn prompt_flag(mode: Option<ModelMode>) -> String {
    mode.map(|m| format!(" --append-system-prompt {}", crate::pty::shell_quote(m.instruction())))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_the_three_modes_and_nothing_else() {
        for m in [ModelMode::Max, ModelMode::Balanced, ModelMode::Eco] {
            assert_eq!(ModelMode::parse(m.as_str()), Some(m));
        }
        assert_eq!(ModelMode::parse(" eco "), Some(ModelMode::Eco));
        assert_eq!(ModelMode::parse("Eco"), None);
        assert_eq!(ModelMode::parse(""), None);
    }

    #[test]
    fn config_defaults_to_balanced() {
        assert_eq!(from_config(&json!({})), ModelMode::Balanced);
        assert_eq!(from_config(&json!({ "modelMode": "turbo" })), ModelMode::Balanced);
        assert_eq!(from_config(&json!({ "modelMode": "eco" })), ModelMode::Eco);
        assert_eq!(from_config(&json!({ "modelMode": true })), ModelMode::Balanced);
    }

    #[test]
    fn the_eco_switch_of_0_32_reads_as_eco() {
        assert_eq!(from_config(&json!({ "ecoMode": true })), ModelMode::Eco);
        assert_eq!(from_config(&json!({ "ecoMode": false })), ModelMode::Balanced);
        assert_eq!(from_config(&json!({ "ecoMode": true, "modelMode": "max" })), ModelMode::Max);
        assert_eq!(notes_mode("---\neco_mode: true\n---\n"), Some(ModelMode::Eco));
        assert_eq!(notes_mode("---\neco_mode: false\n---\n"), None);
        assert_eq!(notes_mode("---\neco_mode: true\nmodel_mode: max\n---\n"), Some(ModelMode::Max));
    }

    #[test]
    fn main_model_per_mode() {
        assert_eq!(ModelMode::Max.main_model(), Some("opus"));
        assert_eq!(ModelMode::Balanced.main_model(), None);
        assert_eq!(ModelMode::Eco.main_model(), Some("sonnet"));
    }

    #[test]
    fn notes_without_a_mode_get_none() {
        assert_eq!(notes_mode("---\nname: x\nmodel_mode: max\n---\n"), Some(ModelMode::Max));
        assert_eq!(notes_mode("---\nname: x\n---\n"), None);
        assert_eq!(notes_mode("---\nmodel_mode: nope\n---\n"), None);
    }

    #[test]
    fn prompt_flag_is_quoted_and_empty_without_a_mode() {
        assert_eq!(prompt_flag(None), "");
        let f = prompt_flag(Some(ModelMode::Eco));
        assert!(f.starts_with(" --append-system-prompt '"), "{f}");
        assert!(f.contains("model opus"));
        assert!(!ModelMode::Max.instruction().contains('\''), "no quote to escape");
        assert!(!ModelMode::Balanced.instruction().contains('\''));
        assert!(!ModelMode::Eco.instruction().contains('\''));
    }
}
