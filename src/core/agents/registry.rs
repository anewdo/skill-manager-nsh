use std::path::{Path, PathBuf};

/// One of the built-in Agent adapters from the phase-3 configuration snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentAdapter {
    pub key: &'static str,
    pub display_name: &'static str,
    /// Main Skills directory relative to the user's home directory.
    pub skills_dir: &'static str,
    /// Directory whose presence means the Agent is installed.
    pub detection_dir: &'static str,
}

pub const FIRST_BATCH: [AgentAdapter; 9] = [
    AgentAdapter {
        key: "claude_code",
        display_name: "Claude Code",
        skills_dir: ".claude/skills",
        detection_dir: ".claude",
    },
    AgentAdapter {
        key: "codex",
        display_name: "Codex",
        skills_dir: ".codex/skills",
        detection_dir: ".codex",
    },
    AgentAdapter {
        key: "cursor",
        display_name: "Cursor",
        skills_dir: ".cursor/skills",
        detection_dir: ".cursor",
    },
    AgentAdapter {
        key: "gemini_cli",
        display_name: "Gemini CLI",
        skills_dir: ".gemini/skills",
        detection_dir: ".gemini",
    },
    AgentAdapter {
        key: "antigravity",
        display_name: "Antigravity",
        skills_dir: ".gemini/config/skills",
        detection_dir: ".gemini/antigravity",
    },
    AgentAdapter {
        key: "qoder",
        display_name: "Qoder",
        skills_dir: ".qoder/skills",
        detection_dir: ".qoder",
    },
    AgentAdapter {
        key: "trae",
        display_name: "TRAE",
        skills_dir: ".trae/skills",
        detection_dir: ".trae",
    },
    AgentAdapter {
        key: "pi",
        display_name: "Pi",
        skills_dir: ".pi/agent/skills",
        detection_dir: ".pi/agent",
    },
    AgentAdapter {
        key: "deepseek_harness",
        display_name: "DeepSeek Harness",
        skills_dir: ".dsh/skills",
        detection_dir: ".dsh",
    },
];

pub fn adapter(key: &str) -> Option<&'static AgentAdapter> {
    FIRST_BATCH.iter().find(|adapter| adapter.key == key)
}

pub fn skills_path(adapter: &AgentAdapter, home: &Path) -> PathBuf {
    join_relative(home, adapter.skills_dir)
}

pub fn detection_path(adapter: &AgentAdapter, home: &Path) -> PathBuf {
    join_relative(home, adapter.detection_dir)
}

fn join_relative(base: &Path, relative: &str) -> PathBuf {
    relative
        .split('/')
        .fold(base.to_path_buf(), |path, segment| path.join(segment))
}
