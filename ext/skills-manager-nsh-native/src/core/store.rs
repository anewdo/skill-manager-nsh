use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use chrono::Utc;
use rusqlite::{Connection, OptionalExtension, Row, params};
use uuid::Uuid;

use super::central_repo::CentralRepo;
use super::error::{AppError, ErrorCode, Result};
use super::migrations;
use super::model::{
    AgentDeploymentRecord, AgentRecord, DeployMode, DeployScope, DeployTargetRecord,
    DeploymentRecord, InstalledSkill, LocalState, PendingDeployment, PendingOperation,
    PresetRecord, Settings, SkillSource, UpdateState,
};
use super::sources::github::common::GitVerification;

const SETTINGS_KEY: &str = "app";
const SKILL_SELECT: &str = "
    SELECT id, display_name, root_relpath, root_key,
           source_type, source_key, source_json, installed_revision, remote_revision,
           baseline_hash, current_hash, local_state, update_state, update_checked_at,
           created_at, updated_at, last_error
    FROM skills
";

#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
}

/// One update check outcome and the lineage it is allowed to overwrite.
pub struct UpdateCheckRecord<'a> {
    pub id: &'a str,
    pub expected_baseline_hash: Option<&'a str>,
    pub expected_source_key: Option<&'a str>,
    pub remote_revision: Option<&'a str>,
    pub update_state: UpdateState,
    pub checked_at: i64,
    pub last_error: Option<&'a str>,
    pub verification: Option<&'a GitVerification>,
}

impl Store {
    pub fn open(repo: &CentralRepo) -> Result<Self> {
        repo.ensure()?;
        Self::open_database(repo.database_path())
    }

    pub fn open_database(path: impl AsRef<Path>) -> Result<Self> {
        let conn = Connection::open(path)?;
        Self::from_connection(conn)
    }

    #[cfg(test)]
    pub(crate) fn in_memory() -> Result<Self> {
        Self::from_connection(Connection::open_in_memory()?)
    }

    #[cfg(test)]
    pub(crate) fn execute_batch_for_test(&self, sql: &str) -> Result<()> {
        self.conn()?.execute_batch(sql)?;
        Ok(())
    }

    fn from_connection(conn: Connection) -> Result<Self> {
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")?;
        migrations::run_migrations(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    fn conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|error| AppError::internal(format!("database mutex is poisoned: {error}")))
    }

    pub fn insert_skill(&self, skill: &InstalledSkill) -> Result<()> {
        self.insert_verified_skill(skill, None)
    }

    pub fn insert_verified_skill(
        &self,
        skill: &InstalledSkill,
        verification: Option<&GitVerification>,
    ) -> Result<()> {
        let conn = self.conn()?;
        insert_skill_on(&conn, skill, verification)
    }

    pub fn git_verification(&self, id: &str) -> Result<Option<GitVerification>> {
        let json: Option<String> = self
            .conn()?
            .query_row(
                "SELECT git_verification FROM skills WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        json.map(|json| serde_json::from_str(&json).map_err(AppError::database))
            .transpose()
    }

    pub fn update_local_state(
        &self,
        id: &str,
        current_hash: Option<&str>,
        local_state: LocalState,
        updated_at: i64,
    ) -> Result<()> {
        let affected = self.conn()?.execute(
            "UPDATE skills
             SET current_hash = ?1, local_state = ?2, updated_at = ?3
             WHERE id = ?4",
            params![current_hash, local_state.as_str(), updated_at, id],
        )?;
        if affected == 0 {
            return Err(skill_not_found());
        }
        Ok(())
    }

    pub fn update_skill_source(
        &self,
        id: &str,
        source: Option<&SkillSource>,
        updated_at: i64,
    ) -> Result<()> {
        let (source_type, source_key, source_json) = source_columns(source)?;
        let affected = self.conn()?.execute(
            "UPDATE skills
             SET source_type = ?1, source_key = ?2, source_json = ?3, updated_at = ?4
             WHERE id = ?5",
            params![source_type, source_key, source_json, updated_at, id],
        )?;
        if affected == 0 {
            return Err(skill_not_found());
        }
        Ok(())
    }

    pub fn update_skill_local_reimport(
        &self,
        id: &str,
        source: &SkillSource,
        installed_revision: Option<&str>,
        content_hash: &str,
        updated_at: i64,
    ) -> Result<()> {
        let (source_type, source_key, source_json) = source_columns(Some(source))?;
        let affected = self.conn()?.execute(
            "UPDATE skills
             SET source_type = ?1, source_key = ?2, source_json = ?3,
                 installed_revision = ?4, remote_revision = NULL,
                 baseline_hash = ?5, current_hash = ?5, local_state = ?6,
                 update_state = ?7, update_checked_at = NULL, last_error = NULL,
                 updated_at = ?8, git_verification = NULL
             WHERE id = ?9",
            params![
                source_type,
                source_key,
                source_json,
                installed_revision,
                content_hash,
                LocalState::Clean.as_str(),
                UpdateState::Unknown.as_str(),
                updated_at,
                id,
            ],
        )?;
        if affected == 0 {
            return Err(skill_not_found());
        }
        Ok(())
    }

    pub fn update_skill_rename(
        &self,
        id: &str,
        display_name: &str,
        root_relpath: &str,
        root_key: &str,
        updated_at: i64,
    ) -> Result<()> {
        let affected = self.conn()?.execute(
            "UPDATE skills
             SET display_name = ?1, root_relpath = ?2, root_key = ?3, updated_at = ?4
             WHERE id = ?5",
            params![display_name, root_relpath, root_key, updated_at, id],
        )?;
        if affected == 0 {
            return Err(skill_not_found());
        }
        Ok(())
    }

    pub fn update_update_check(&self, record: &UpdateCheckRecord<'_>) -> Result<bool> {
        let conn = self.conn()?;
        let current: Option<(Option<String>, Option<String>)> = conn
            .query_row(
                "SELECT baseline_hash, source_key FROM skills WHERE id = ?1",
                [record.id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((baseline_hash, source_key)) = current else {
            return Err(skill_not_found());
        };
        if baseline_hash.as_deref() != record.expected_baseline_hash
            || source_key.as_deref() != record.expected_source_key
        {
            return Ok(false);
        }
        let affected = conn.execute(
            "UPDATE skills
             SET remote_revision = ?1, update_state = ?2, update_checked_at = ?3,
                 last_error = ?4, updated_at = ?3,
                 git_verification = CASE WHEN ?4 IS NULL THEN ?6 ELSE git_verification END
             WHERE id = ?5 AND baseline_hash IS ?7 AND source_key IS ?8",
            params![
                record.remote_revision,
                record.update_state.as_str(),
                record.checked_at,
                record.last_error,
                record.id,
                record.verification.map(serde_json::to_string).transpose()?,
                record.expected_baseline_hash,
                record.expected_source_key
            ],
        )?;
        Ok(affected > 0)
    }

    pub fn update_skill_after_update(
        &self,
        id: &str,
        installed_revision: Option<&str>,
        remote_revision: Option<&str>,
        content_hash: &str,
        updated_at: i64,
        verification: Option<&GitVerification>,
    ) -> Result<()> {
        let affected = self.conn()?.execute(
            "UPDATE skills
             SET installed_revision = ?1, remote_revision = ?2, baseline_hash = ?3,
                 current_hash = ?3, local_state = ?4, update_state = ?5,
                 update_checked_at = ?6, last_error = NULL, updated_at = ?6,
                 git_verification = ?8
             WHERE id = ?7",
            params![
                installed_revision,
                remote_revision,
                content_hash,
                LocalState::Clean.as_str(),
                UpdateState::UpToDate.as_str(),
                updated_at,
                id,
                verification.map(serde_json::to_string).transpose()?
            ],
        )?;
        if affected == 0 {
            return Err(skill_not_found());
        }
        Ok(())
    }

    pub fn delete_skill_record(&self, id: &str) -> Result<()> {
        let affected = self
            .conn()?
            .execute("DELETE FROM skills WHERE id = ?1", [id])?;
        if affected == 0 {
            return Err(skill_not_found());
        }
        Ok(())
    }

    /// Deletes a stale record only when its row has not changed since it was
    /// inspected, inside one transaction with the check.
    pub fn delete_stale_skill_record(&self, id: &str, expected_updated_at: i64) -> Result<bool> {
        let conn = self.conn()?;
        let transaction = conn.unchecked_transaction()?;
        let current: Option<i64> = transaction
            .query_row("SELECT updated_at FROM skills WHERE id = ?1", [id], |row| {
                row.get(0)
            })
            .optional()?;
        if current != Some(expected_updated_at) {
            return Ok(false);
        }
        transaction.execute("DELETE FROM skills WHERE id = ?1", [id])?;
        transaction.commit()?;
        Ok(true)
    }

    pub fn skill(&self, id: &str) -> Result<Option<InstalledSkill>> {
        let conn = self.conn()?;
        conn.query_row(&format!("{SKILL_SELECT} WHERE id = ?1"), [id], map_skill)
            .optional()
            .map_err(Into::into)
    }

    pub fn skill_by_source(&self, source_key: &str) -> Result<Option<InstalledSkill>> {
        let conn = self.conn()?;
        conn.query_row(
            &format!("{SKILL_SELECT} WHERE source_key = ?1"),
            [source_key],
            map_skill,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn skill_by_marketplace_entry(
        &self,
        repository: &str,
        marketplace_skill_id: &str,
    ) -> Result<Option<InstalledSkill>> {
        self.conn()?
            .query_row(
                &format!(
                    "{SKILL_SELECT} WHERE source_type = 'github'
                AND json_extract(source_json, '$.repository') = ?1
                AND json_extract(source_json, '$.marketplace_skill_id') = ?2
                AND json_extract(source_json, '$.git_ref') IS NULL"
                ),
                params![repository, marketplace_skill_id],
                map_skill,
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn list_skills(&self) -> Result<Vec<InstalledSkill>> {
        let conn = self.conn()?;
        let mut statement = conn.prepare(&format!(
            "{SKILL_SELECT} ORDER BY display_name COLLATE NOCASE, id"
        ))?;
        let skills = statement
            .query_map([], map_skill)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(skills)
    }

    pub fn settings(&self) -> Result<Settings> {
        let conn = self.conn()?;
        let value: Option<String> = conn
            .query_row(
                "SELECT value_json FROM settings WHERE key = ?1",
                [SETTINGS_KEY],
                |row| row.get(0),
            )
            .optional()?;
        value.map_or(Ok(Settings::default()), |json| {
            serde_json::from_str(&json).map_err(AppError::database)
        })
    }

    pub fn save_settings(&self, settings: &Settings) -> Result<()> {
        let json = serde_json::to_string(settings)?;
        self.conn()?.execute(
            "INSERT INTO settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![SETTINGS_KEY, json, now_millis()],
        )?;
        Ok(())
    }

    pub fn agent_records(&self) -> Result<Vec<AgentRecord>> {
        let conn = self.conn()?;
        let mut statement = conn.prepare(
            "SELECT key, display_name, global_skills_path, project_skills_path
             FROM agents
             ORDER BY key",
        )?;
        let records = statement
            .query_map([], map_agent)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(records)
    }

    pub fn agent_record(&self, key: &str) -> Result<Option<AgentRecord>> {
        let conn = self.conn()?;
        let record = conn
            .query_row(
                "SELECT key, display_name, global_skills_path, project_skills_path
                 FROM agents WHERE key = ?1",
                [key],
                map_agent,
            )
            .optional()?;
        Ok(record)
    }

    /// Saves a custom Agent, its global Target and their association at once.
    pub fn insert_agent(&self, record: &AgentRecord) -> Result<()> {
        let conn = self.conn()?;
        let transaction = conn.unchecked_transaction()?;
        transaction.execute(
            "INSERT INTO agents
                (key, display_name, global_skills_path, project_skills_path, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                record.key,
                record.display_name,
                record.global_skills_path,
                record.project_skills_path,
                now_millis(),
            ],
        )?;
        attach_target(
            &transaction,
            &record.key,
            Path::new(&record.global_skills_path),
            DeployScope::Global,
            None,
        )?;
        transaction.commit()?;
        Ok(())
    }

    /// Saves one custom Agent; a moved global directory gets a new Target
    /// association, and the Target it leaves is dropped when nothing uses it.
    pub fn update_agent(&self, record: &AgentRecord, previous_global_path: &str) -> Result<()> {
        let conn = self.conn()?;
        let transaction = conn.unchecked_transaction()?;
        let affected = transaction.execute(
            "UPDATE agents
             SET display_name = ?2, global_skills_path = ?3, project_skills_path = ?4,
                 updated_at = ?5
             WHERE key = ?1",
            params![
                record.key,
                record.display_name,
                record.global_skills_path,
                record.project_skills_path,
                now_millis(),
            ],
        )?;
        if affected == 0 {
            return Err(agent_not_found());
        }
        let previous_key = crate::core::agents::paths::path_key(Path::new(previous_global_path));
        if previous_key
            != crate::core::agents::paths::path_key(Path::new(&record.global_skills_path))
        {
            transaction.execute(
                "DELETE FROM target_agents
                 WHERE agent_key = ?1 AND target_id IN (
                    SELECT id FROM deploy_targets WHERE scope = 'global' AND root_key = ?2
                 )",
                params![record.key, previous_key],
            )?;
            attach_target(
                &transaction,
                &record.key,
                Path::new(&record.global_skills_path),
                DeployScope::Global,
                None,
            )?;
            delete_orphan_targets(&transaction)?;
        }
        transaction.commit()?;
        Ok(())
    }

    /// Removes a custom Agent with its Target associations and orphan Targets.
    pub fn delete_agent(&self, key: &str) -> Result<()> {
        let conn = self.conn()?;
        let transaction = conn.unchecked_transaction()?;
        let affected = transaction.execute("DELETE FROM agents WHERE key = ?1", [key])?;
        if affected == 0 {
            return Err(agent_not_found());
        }
        transaction.execute("DELETE FROM target_agents WHERE agent_key = ?1", [key])?;
        delete_orphan_targets(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn list_presets(&self) -> Result<Vec<PresetRecord>> {
        let conn = self.conn()?;
        let mut statement = conn.prepare(
            "SELECT id, name, name_key, icon, sort_order, created_at, updated_at
             FROM presets ORDER BY sort_order, created_at, id",
        )?;
        let presets = statement
            .query_map([], map_preset)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(presets)
    }

    pub fn preset(&self, id: &str) -> Result<Option<PresetRecord>> {
        let conn = self.conn()?;
        let preset = conn
            .query_row(
                "SELECT id, name, name_key, icon, sort_order, created_at, updated_at
                 FROM presets WHERE id = ?1",
                [id],
                map_preset,
            )
            .optional()?;
        Ok(preset)
    }

    pub fn insert_preset(&self, name: &str, name_key: &str) -> Result<PresetRecord> {
        let conn = self.conn()?;
        let transaction = conn.unchecked_transaction()?;
        let sort_order: i64 = transaction.query_row(
            "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM presets",
            [],
            |row| row.get(0),
        )?;
        let now = now_millis();
        let record = PresetRecord {
            id: Uuid::new_v4().to_string(),
            name: name.to_owned(),
            name_key: name_key.to_owned(),
            icon: None,
            sort_order,
            created_at: now,
            updated_at: now,
        };
        transaction
            .execute(
                "INSERT INTO presets (id, name, name_key, icon, sort_order, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    record.id,
                    record.name,
                    record.name_key,
                    record.icon,
                    record.sort_order,
                    record.created_at,
                    record.updated_at,
                ],
            )
            .map_err(map_preset_name_conflict)?;
        transaction.commit()?;
        Ok(record)
    }

    pub fn rename_preset(&self, id: &str, name: &str, name_key: &str) -> Result<PresetRecord> {
        let affected = self
            .conn()?
            .execute(
                "UPDATE presets SET name = ?2, name_key = ?3, updated_at = ?4 WHERE id = ?1",
                params![id, name, name_key, now_millis()],
            )
            .map_err(map_preset_name_conflict)?;
        if affected == 0 {
            return Err(preset_not_found());
        }
        self.preset(id)?.ok_or_else(preset_not_found)
    }

    /// Removes a Preset. Deployments stay as they are.
    pub fn delete_preset(&self, id: &str) -> Result<()> {
        let conn = self.conn()?;
        ensure_preset_exists(&conn, id)?;
        conn.execute("DELETE FROM presets WHERE id = ?1", [id])?;
        Ok(())
    }

    pub fn preset_skill_ids(&self, preset_id: &str) -> Result<Vec<String>> {
        let conn = self.conn()?;
        query_column(
            &conn,
            "SELECT skill_id FROM preset_skills WHERE preset_id = ?1
             ORDER BY sort_order, skill_id",
            preset_id,
        )
    }

    pub fn add_preset_skill(&self, preset_id: &str, skill_id: &str) -> Result<bool> {
        let conn = self.conn()?;
        let transaction = conn.unchecked_transaction()?;
        ensure_preset_exists(&transaction, preset_id)?;
        ensure_skill_exists(&transaction, skill_id)?;
        let sort_order: i64 = transaction.query_row(
            "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM preset_skills WHERE preset_id = ?1",
            [preset_id],
            |row| row.get(0),
        )?;
        let affected = transaction.execute(
            "INSERT OR IGNORE INTO preset_skills (preset_id, skill_id, sort_order)
             VALUES (?1, ?2, ?3)",
            params![preset_id, skill_id, sort_order],
        )?;
        if affected > 0 {
            transaction.execute(
                "UPDATE presets SET updated_at = ?2 WHERE id = ?1",
                params![preset_id, now_millis()],
            )?;
        }
        transaction.commit()?;
        Ok(affected > 0)
    }

    pub fn remove_preset_skill(&self, preset_id: &str, skill_id: &str) -> Result<bool> {
        let conn = self.conn()?;
        let transaction = conn.unchecked_transaction()?;
        ensure_preset_exists(&transaction, preset_id)?;
        ensure_skill_exists(&transaction, skill_id)?;
        let affected = transaction.execute(
            "DELETE FROM preset_skills WHERE preset_id = ?1 AND skill_id = ?2",
            params![preset_id, skill_id],
        )?;
        if affected > 0 {
            transaction.execute(
                "UPDATE presets SET updated_at = ?2 WHERE id = ?1",
                params![preset_id, now_millis()],
            )?;
        }
        transaction.commit()?;
        Ok(affected > 0)
    }

    pub fn preset_targets(&self, preset_id: &str) -> Result<Vec<String>> {
        let conn = self.conn()?;
        query_column(
            &conn,
            "SELECT target_id FROM target_presets WHERE preset_id = ?1 ORDER BY target_id",
            preset_id,
        )
    }

    pub fn set_target_preset(&self, target_id: &str, preset_id: &str, enabled: bool) -> Result<()> {
        let conn = self.conn()?;
        if enabled {
            ensure_preset_exists(&conn, preset_id)?;
            conn.execute(
                "INSERT OR IGNORE INTO target_presets (target_id, preset_id) VALUES (?1, ?2)",
                params![target_id, preset_id],
            )?;
        } else {
            conn.execute(
                "DELETE FROM target_presets WHERE target_id = ?1 AND preset_id = ?2",
                params![target_id, preset_id],
            )?;
        }
        Ok(())
    }

    pub fn global_target_for_agent(&self, agent_key: &str) -> Result<Option<DeployTargetRecord>> {
        let conn = self.conn()?;
        let target = conn
            .query_row(
                "SELECT t.id, t.scope, t.root_path, t.root_key, t.project_path
                 FROM deploy_targets t
                 JOIN target_agents ta ON ta.target_id = t.id
                 WHERE ta.agent_key = ?1 AND t.scope = 'global'
                 ORDER BY t.id
                 LIMIT 1",
                [agent_key],
                map_target,
            )
            .optional()?;
        Ok(target)
    }

    pub fn deploy_targets(&self) -> Result<Vec<DeployTargetRecord>> {
        let conn = self.conn()?;
        let mut statement = conn.prepare(
            "SELECT id, scope, root_path, root_key, project_path FROM deploy_targets ORDER BY id",
        )?;
        let targets = statement
            .query_map([], map_target)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(targets)
    }

    pub fn deploy_target(&self, id: &str) -> Result<Option<DeployTargetRecord>> {
        let conn = self.conn()?;
        let target = conn
            .query_row(
                "SELECT id, scope, root_path, root_key, project_path
                 FROM deploy_targets WHERE id = ?1",
                [id],
                map_target,
            )
            .optional()?;
        Ok(target)
    }

    pub fn target_agents(&self, target_id: &str) -> Result<Vec<String>> {
        let conn = self.conn()?;
        let mut statement = conn.prepare(
            "SELECT agent_key FROM target_agents WHERE target_id = ?1 ORDER BY agent_key",
        )?;
        let agents = statement
            .query_map([target_id], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(agents)
    }

    /// Deployment directory keys grouped by their target root's normalized path key.
    pub fn deployment_dir_keys_by_root(&self) -> Result<HashMap<String, HashSet<String>>> {
        let conn = self.conn()?;
        let mut statement = conn.prepare(
            "SELECT d.dir_key, t.root_path
             FROM deployments d
             JOIN deploy_targets t ON t.id = d.target_id",
        )?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut grouped: HashMap<String, HashSet<String>> = HashMap::new();
        for (dir_key, root_path) in rows {
            grouped
                .entry(super::agents::paths::path_key(Path::new(&root_path)))
                .or_default()
                .insert(dir_key);
        }
        Ok(grouped)
    }

    /// Deployments whose target is the given directory. Reading only.
    pub fn deployments_for_root(&self, root: &Path) -> Result<Vec<AgentDeploymentRecord>> {
        let conn = self.conn()?;
        let mut statement = conn.prepare(
            "SELECT d.skill_id, d.dir_name, d.dir_key, d.mode, t.root_path
             FROM deployments d
             JOIN deploy_targets t ON t.id = d.target_id",
        )?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut deployments = Vec::new();
        for (skill_id, dir_name, dir_key, mode, root_path) in rows {
            if super::agents::paths::same_path(Path::new(&root_path), root) {
                deployments.push(AgentDeploymentRecord {
                    skill_id,
                    dir_name,
                    dir_key,
                    mode: DeployMode::parse(&mode)?,
                });
            }
        }
        Ok(deployments)
    }

    /// The Target for one real Skills directory, associated with the Agent.
    ///
    /// Creating the row is the first deployment's responsibility; detection and scanning
    /// never reach this. It runs in the deployment's own transaction so a
    /// failure leaves neither the Target nor its association behind.
    pub fn ensure_target(
        &self,
        agent_key: &str,
        root_path: &Path,
        scope: DeployScope,
        project_root: Option<&str>,
    ) -> Result<DeployTargetRecord> {
        let conn = self.conn()?;
        let transaction = conn.unchecked_transaction()?;
        let target = attach_target(&transaction, agent_key, root_path, scope, project_root)?;
        transaction.commit()?;
        Ok(target)
    }

    /// Every project Target an Agent is associated with, in id order.
    pub fn project_targets_for_agent(&self, agent_key: &str) -> Result<Vec<DeployTargetRecord>> {
        let conn = self.conn()?;
        let mut statement = conn.prepare(
            "SELECT t.id, t.scope, t.root_path, t.root_key, t.project_path
             FROM deploy_targets t
             JOIN target_agents ta ON ta.target_id = t.id
             WHERE ta.agent_key = ?1 AND t.scope = 'project'
             ORDER BY t.id",
        )?;
        let targets = statement
            .query_map([agent_key], map_target)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(targets)
    }

    /// Stops associating one Agent with a Target.
    pub fn unlink_target_agent(&self, agent_key: &str, target_id: &str) -> Result<()> {
        self.conn()?.execute(
            "DELETE FROM target_agents WHERE target_id = ?1 AND agent_key = ?2",
            params![target_id, agent_key],
        )?;
        Ok(())
    }

    pub fn deployment_records_for_target(&self, target_id: &str) -> Result<Vec<DeploymentRecord>> {
        let conn = self.conn()?;
        let mut statement = conn.prepare(
            "SELECT d.target_id, t.root_path, d.skill_id, d.dir_name, d.dir_key, d.mode,
                    d.deployed_hash
             FROM deployments d
             JOIN deploy_targets t ON t.id = d.target_id
             WHERE d.target_id = ?1
             ORDER BY d.dir_key",
        )?;
        let rows = statement
            .query_map([target_id], map_deployment)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn deployment_records_for_skill(&self, skill_id: &str) -> Result<Vec<DeploymentRecord>> {
        let conn = self.conn()?;
        let mut statement = conn.prepare(
            "SELECT d.target_id, t.root_path, d.skill_id, d.dir_name, d.dir_key, d.mode,
                    d.deployed_hash
             FROM deployments d
             JOIN deploy_targets t ON t.id = d.target_id
             WHERE d.skill_id = ?1
             ORDER BY d.target_id",
        )?;
        let rows = statement
            .query_map([skill_id], map_deployment)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn deployment_record(
        &self,
        target_id: &str,
        skill_id: &str,
    ) -> Result<Option<DeploymentRecord>> {
        let conn = self.conn()?;
        let record = conn
            .query_row(
                "SELECT d.target_id, t.root_path, d.skill_id, d.dir_name, d.dir_key, d.mode,
                        d.deployed_hash
                 FROM deployments d
                 JOIN deploy_targets t ON t.id = d.target_id
                 WHERE d.target_id = ?1 AND d.skill_id = ?2",
                params![target_id, skill_id],
                map_deployment,
            )
            .optional()?;
        Ok(record)
    }

    /// Whether a Skill still has a deployment anywhere.
    pub fn skill_is_deployed(&self, skill_id: &str) -> Result<bool> {
        let conn = self.conn()?;
        let deployed: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM deployments WHERE skill_id = ?1)",
            [skill_id],
            |row| row.get(0),
        )?;
        Ok(deployed)
    }

    /// Which Agents each Skill is recorded as deployed to, ordered by key.
    pub fn deployment_summary(&self) -> Result<Vec<(String, String)>> {
        let conn = self.conn()?;
        let mut statement = conn.prepare(
            "SELECT d.skill_id, ta.agent_key
             FROM deployments d
             JOIN target_agents ta ON ta.target_id = d.target_id
             ORDER BY d.skill_id, ta.agent_key",
        )?;
        let rows = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Records one deployment and clears its pending marker.
    pub fn commit_deployment_add(&self, record: &DeploymentRecord, pending_id: &str) -> Result<()> {
        let conn = self.conn()?;
        let transaction = conn.unchecked_transaction()?;
        transaction.execute(
            "INSERT INTO deployments
                (target_id, skill_id, dir_name, dir_key, mode, deployed_hash, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
             ON CONFLICT(target_id, skill_id) DO UPDATE SET
                dir_name = excluded.dir_name,
                dir_key = excluded.dir_key,
                mode = excluded.mode,
                deployed_hash = excluded.deployed_hash,
                updated_at = excluded.updated_at",
            params![
                record.target_id,
                record.skill_id,
                record.dir_name,
                record.dir_key,
                record.mode.as_str(),
                record.deployed_hash,
                now_millis(),
            ],
        )?;
        transaction.execute(
            "DELETE FROM pending_deployments WHERE id = ?1",
            [pending_id],
        )?;
        transaction.commit()?;
        Ok(())
    }

    /// Commits a taken-over Skill (when new) and its Deployment record in one
    /// local transaction.
    pub fn commit_takeover(
        &self,
        skill: Option<(&InstalledSkill, Option<&GitVerification>)>,
        record: &DeploymentRecord,
    ) -> Result<()> {
        let conn = self.conn()?;
        let transaction = conn.unchecked_transaction()?;
        if let Some((skill, verification)) = skill {
            insert_skill_on(&transaction, skill, verification)?;
        }
        transaction.execute(
            "INSERT INTO deployments
                (target_id, skill_id, dir_name, dir_key, mode, deployed_hash, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![
                record.target_id,
                record.skill_id,
                record.dir_name,
                record.dir_key,
                record.mode.as_str(),
                record.deployed_hash,
                now_millis(),
            ],
        )?;
        transaction.commit()?;
        Ok(())
    }

    /// Removes one deployment and clears its pending marker.
    pub fn commit_deployment_remove(
        &self,
        target_id: &str,
        skill_id: &str,
        pending_id: &str,
    ) -> Result<()> {
        let conn = self.conn()?;
        let transaction = conn.unchecked_transaction()?;
        transaction.execute(
            "DELETE FROM deployments WHERE target_id = ?1 AND skill_id = ?2",
            params![target_id, skill_id],
        )?;
        transaction.execute(
            "DELETE FROM pending_deployments WHERE id = ?1",
            [pending_id],
        )?;
        transaction.commit()?;
        Ok(())
    }

    /// Removes a deployment record without a file change, for a missing entry.
    pub fn clear_deployment(&self, target_id: &str, skill_id: &str) -> Result<()> {
        let conn = self.conn()?;
        let transaction = conn.unchecked_transaction()?;
        transaction.execute(
            "DELETE FROM deployments WHERE target_id = ?1 AND skill_id = ?2",
            params![target_id, skill_id],
        )?;
        transaction.commit()?;
        Ok(())
    }

    /// Drops a Target no Agent is linked to, along with its deployments and Presets.
    pub fn forget_target(&self, target_id: &str) -> Result<()> {
        let conn = self.conn()?;
        let transaction = conn.unchecked_transaction()?;
        transaction.execute(
            "DELETE FROM target_presets WHERE target_id = ?1
             AND NOT EXISTS (SELECT 1 FROM target_agents WHERE target_id = ?1)",
            [target_id],
        )?;
        transaction.execute(
            "DELETE FROM deployments WHERE target_id = ?1
             AND NOT EXISTS (SELECT 1 FROM target_agents WHERE target_id = ?1)",
            [target_id],
        )?;
        transaction.execute(
            "DELETE FROM deploy_targets WHERE id = ?1
             AND NOT EXISTS (SELECT 1 FROM target_agents WHERE target_id = ?1)",
            [target_id],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn insert_pending(&self, pending: &PendingDeployment) -> Result<()> {
        self.conn()?.execute(
            "INSERT INTO pending_deployments
                (id, operation, agent_key, target_id, skill_id, dir_name, mode,
                 final_path, staging_path, backup_path, recovery_failed, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                pending.id,
                pending.operation.as_str(),
                pending.agent_key,
                pending.target_id,
                pending.skill_id,
                pending.dir_name,
                pending.mode.as_str(),
                pending.final_path,
                pending.staging_path,
                pending.backup_path,
                pending.recovery_failed as i64,
                pending.created_at,
            ],
        )?;
        Ok(())
    }

    pub fn delete_pending(&self, id: &str) -> Result<()> {
        self.conn()?
            .execute("DELETE FROM pending_deployments WHERE id = ?1", [id])?;
        Ok(())
    }

    /// Records that this site could not be restored; the Agent stays closed.
    pub fn mark_pending_recovery_failed(&self, id: &str) -> Result<()> {
        self.conn()?.execute(
            "UPDATE pending_deployments SET recovery_failed = 1 WHERE id = ?1",
            [id],
        )?;
        Ok(())
    }

    /// Every marker left for one Deploy Target.
    pub fn pending_deployments_for_target(
        &self,
        target_id: &str,
    ) -> Result<Vec<PendingDeployment>> {
        Ok(self
            .pending_deployments(None)?
            .into_iter()
            .filter(|marker| marker.target_id == target_id)
            .collect())
    }

    /// Every marker, or the ones left for one Agent.
    pub fn pending_deployments(&self, agent_key: Option<&str>) -> Result<Vec<PendingDeployment>> {
        let conn = self.conn()?;
        let mut statement = conn.prepare(
            "SELECT id, operation, agent_key, target_id, skill_id, dir_name, mode,
                    final_path, staging_path, backup_path, recovery_failed, created_at
             FROM pending_deployments",
        )?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, Option<String>>(8)?,
                    row.get::<_, Option<String>>(9)?,
                    row.get::<_, i64>(10)?,
                    row.get::<_, i64>(11)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut pending = Vec::new();
        for (
            id,
            operation,
            key,
            target_id,
            skill_id,
            dir_name,
            mode,
            final_path,
            staging,
            backup,
            recovery_failed,
            created,
        ) in rows
        {
            if agent_key.is_some_and(|wanted| wanted != key) {
                continue;
            }
            pending.push(PendingDeployment {
                id,
                operation: PendingOperation::parse(&operation)?,
                agent_key: key,
                target_id,
                skill_id,
                dir_name,
                mode: DeployMode::parse(&mode)?,
                final_path,
                staging_path: staging,
                backup_path: backup,
                recovery_failed: recovery_failed != 0,
                created_at: created,
            });
        }
        Ok(pending)
    }
}

fn insert_skill_on(
    conn: &Connection,
    skill: &InstalledSkill,
    verification: Option<&GitVerification>,
) -> Result<()> {
    let (source_type, source_key, source_json) = source_columns(skill.source.as_ref())?;
    conn.execute(
        "INSERT INTO skills (
            id, display_name, root_relpath, root_key,
            source_type, source_key, source_json, installed_revision, remote_revision,
            baseline_hash, current_hash, local_state, update_state, update_checked_at,
            created_at, updated_at, last_error, git_verification
        ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
            ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18
        )",
        params![
            skill.id,
            skill.display_name,
            skill.root_relpath,
            skill.root_key,
            source_type,
            source_key,
            source_json,
            skill.installed_revision,
            skill.remote_revision,
            skill.baseline_hash,
            skill.current_hash,
            skill.local_state.as_str(),
            skill.update_state.as_str(),
            skill.update_checked_at,
            skill.created_at,
            skill.updated_at,
            skill.last_error,
            verification.map(serde_json::to_string).transpose()?,
        ],
    )?;
    Ok(())
}

fn skill_not_found() -> AppError {
    AppError::new(ErrorCode::NotFound, "skill was not found")
}

fn source_columns(
    source: Option<&SkillSource>,
) -> Result<(Option<&str>, Option<&str>, Option<String>)> {
    source.map_or(Ok((None, None, None)), |source| {
        Ok((
            Some(source.source_type.as_str()),
            Some(source.source_key.as_str()),
            Some(serde_json::to_string(source)?),
        ))
    })
}

fn map_agent(row: &Row<'_>) -> rusqlite::Result<AgentRecord> {
    Ok(AgentRecord {
        key: row.get(0)?,
        display_name: row.get(1)?,
        global_skills_path: row.get(2)?,
        project_skills_path: row.get(3)?,
    })
}

fn map_deployment(row: &Row<'_>) -> rusqlite::Result<DeploymentRecord> {
    let mode: String = row.get(5)?;
    Ok(DeploymentRecord {
        target_id: row.get(0)?,
        target_root: row.get(1)?,
        skill_id: row.get(2)?,
        dir_name: row.get(3)?,
        dir_key: row.get(4)?,
        mode: DeployMode::parse(&mode).map_err(|error| invalid_text_column(5, error))?,
        deployed_hash: row.get(6)?,
    })
}

fn map_target(row: &Row<'_>) -> rusqlite::Result<DeployTargetRecord> {
    let scope: String = row.get(1)?;
    Ok(DeployTargetRecord {
        id: row.get(0)?,
        scope: DeployScope::parse(&scope).map_err(|error| invalid_text_column(1, error))?,
        root_path: row.get(2)?,
        root_key: row.get(3)?,
        project_root: row.get(4)?,
    })
}

/// Finds or creates a Target and links it to the Agent.
fn attach_target(
    conn: &Connection,
    agent_key: &str,
    root_path: &Path,
    scope: DeployScope,
    project_root: Option<&str>,
) -> Result<DeployTargetRecord> {
    let root_path = super::agents::paths::display(root_path);
    let root_key = super::agents::paths::path_key(Path::new(&root_path));
    let target = conn
        .query_row(
            "SELECT id, scope, root_path, root_key, project_path
             FROM deploy_targets WHERE root_key = ?1",
            [&root_key],
            map_target,
        )
        .optional()?;
    let target = match target {
        Some(target) => {
            if target.scope != scope {
                return Err(AppError::new(
                    ErrorCode::Conflict,
                    "the directory is already used by a target in another scope",
                )
                .with_details(serde_json::json!({
                    "field": if scope == DeployScope::Project { "project_root" } else { "global" },
                    "reason": "scope_mismatch",
                    "scope": target.scope.as_str(),
                })));
            }
            target
        }
        None => {
            let target = DeployTargetRecord {
                id: uuid::Uuid::new_v4().to_string(),
                scope,
                root_path,
                root_key,
                project_root: project_root.map(str::to_owned),
            };
            conn.execute(
                "INSERT INTO deploy_targets (id, scope, root_path, root_key, project_path, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    target.id,
                    target.scope.as_str(),
                    target.root_path,
                    target.root_key,
                    target.project_root,
                    now_millis(),
                ],
            )?;
            target
        }
    };
    conn.execute(
        "INSERT OR IGNORE INTO target_agents (target_id, agent_key) VALUES (?1, ?2)",
        params![target.id, agent_key],
    )?;
    Ok(target)
}

/// Drops Targets that no Agent uses and no Deployment refers to.
fn delete_orphan_targets(conn: &Connection) -> Result<()> {
    conn.execute(
        "DELETE FROM deploy_targets
         WHERE id NOT IN (SELECT target_id FROM target_agents)
           AND id NOT IN (SELECT target_id FROM deployments)",
        [],
    )?;
    Ok(())
}

fn query_column(conn: &Connection, sql: &str, value: &str) -> Result<Vec<String>> {
    let mut statement = conn.prepare(sql)?;
    let rows = statement
        .query_map([value], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(rows)
}

fn ensure_preset_exists(conn: &Connection, id: &str) -> Result<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM presets WHERE id = ?1)",
        [id],
        |row| row.get(0),
    )?;
    if exists {
        Ok(())
    } else {
        Err(preset_not_found())
    }
}

fn ensure_skill_exists(conn: &Connection, id: &str) -> Result<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM skills WHERE id = ?1)",
        [id],
        |row| row.get(0),
    )?;
    if exists {
        Ok(())
    } else {
        Err(skill_not_found())
    }
}

fn preset_not_found() -> AppError {
    AppError::new(ErrorCode::NotFound, "preset was not found")
}

fn map_preset_name_conflict(error: rusqlite::Error) -> AppError {
    if error.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation) {
        return AppError::new(ErrorCode::Conflict, "preset name is already used")
            .with_details(serde_json::json!({ "reason": "preset_name_taken" }));
    }
    error.into()
}

fn map_preset(row: &Row<'_>) -> rusqlite::Result<PresetRecord> {
    Ok(PresetRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        name_key: row.get(2)?,
        icon: row.get(3)?,
        sort_order: row.get(4)?,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

fn agent_not_found() -> AppError {
    AppError::new(ErrorCode::NotFound, "agent was not found")
}

fn map_skill(row: &Row<'_>) -> rusqlite::Result<InstalledSkill> {
    let source_type: Option<String> = row.get(4)?;
    let source_key: Option<String> = row.get(5)?;
    let source_json: Option<String> = row.get(6)?;
    let local_state: String = row.get(11)?;
    let update_state: String = row.get(12)?;

    let source = match (source_type, source_key, source_json) {
        (Some(_), Some(_), Some(json)) => {
            Some(serde_json::from_str(&json).map_err(|error| invalid_text_column(6, error))?)
        }
        _ => None,
    };

    Ok(InstalledSkill {
        id: row.get(0)?,
        display_name: row.get(1)?,
        root_relpath: row.get(2)?,
        root_key: row.get(3)?,
        source,
        installed_revision: row.get(7)?,
        remote_revision: row.get(8)?,
        baseline_hash: row.get(9)?,
        current_hash: row.get(10)?,
        local_state: LocalState::parse(&local_state)
            .map_err(|error| invalid_text_column(11, error))?,
        update_state: UpdateState::parse(&update_state)
            .map_err(|error| invalid_text_column(12, error))?,
        update_checked_at: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
        last_error: row.get(16)?,
    })
}

fn invalid_text_column(
    index: usize,
    error: impl std::error::Error + Send + Sync + 'static,
) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, Box::new(error))
}

fn now_millis() -> i64 {
    Utc::now().timestamp_millis()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::error::ErrorCode;
    use crate::core::model::{SourceType, Theme};
    use crate::core::test_support::TempDir;

    fn skill(id: &str, root_key: &str, source_key: Option<&str>) -> InstalledSkill {
        InstalledSkill {
            id: id.to_owned(),
            display_name: id.to_owned(),
            root_relpath: root_key.to_owned(),
            root_key: root_key.to_owned(),
            source: source_key.map(|key| SkillSource {
                marketplace_skill_id: None,
                source_type: SourceType::GitHub,
                source_key: key.to_owned(),
                repository: Some("owner/repo".to_owned()),
                git_ref: Some("main".to_owned()),
                subpath: Some("skills/demo".to_owned()),
                url: None,
                path: None,
                digest: None,
            }),
            installed_revision: Some("abc123".to_owned()),
            remote_revision: None,
            baseline_hash: Some("hash".to_owned()),
            current_hash: Some("hash".to_owned()),
            local_state: LocalState::Clean,
            update_state: UpdateState::Unknown,
            update_checked_at: None,
            created_at: 100,
            updated_at: 200,
            last_error: None,
        }
    }

    #[test]
    fn skill_round_trip_preserves_lineage_and_state() {
        let store = Store::in_memory().unwrap();
        let expected = skill("one", "demo", Some("github:owner/repo:skills/demo"));
        store.insert_skill(&expected).unwrap();

        assert_eq!(store.skill("one").unwrap(), Some(expected.clone()));
        assert_eq!(store.list_skills().unwrap(), [expected]);
    }

    #[test]
    fn root_and_source_are_unique_across_the_library() {
        let store = Store::in_memory().unwrap();
        store
            .insert_skill(&skill("one", "demo", Some("source-one")))
            .unwrap();

        let duplicate_root = skill("two", "demo", Some("source-two"));
        assert!(store.insert_skill(&duplicate_root).is_err());
        let duplicate_source = skill("three", "other", Some("source-one"));
        assert!(store.insert_skill(&duplicate_source).is_err());

        let local_duplicate_root = skill("four", "demo", None);
        assert!(store.insert_skill(&local_duplicate_root).is_err());
        let local = skill("five", "local-demo", None);
        store.insert_skill(&local).unwrap();
        let another_local = skill("six", "local-other", None);
        store.insert_skill(&another_local).unwrap();
        assert_eq!(store.skill("five").unwrap().unwrap().source, None);
    }

    #[test]
    fn settings_default_and_survive_reopening() {
        let temp = TempDir::new();
        let path = temp.path().join("skills-manager.db");
        {
            let store = Store::open_database(&path).unwrap();
            assert_eq!(store.settings().unwrap(), Settings::default());
            let settings = Settings {
                theme: Theme::Dark,
                ..Settings::default()
            };
            store.save_settings(&settings).unwrap();
        }

        let store = Store::open_database(path).unwrap();
        assert_eq!(store.settings().unwrap().theme, Theme::Dark);
    }

    #[test]
    fn local_state_and_rename_updates_leave_lineage_untouched() {
        let store = Store::in_memory().unwrap();
        let original = skill("one", "demo", Some("source-one"));
        store.insert_skill(&original).unwrap();

        store
            .update_local_state("one", None, LocalState::Missing, 300)
            .unwrap();
        let current = store.skill("one").unwrap().unwrap();
        assert_eq!(current.local_state, LocalState::Missing);
        assert_eq!(current.current_hash, None);
        assert_eq!(current.baseline_hash, original.baseline_hash);
        assert_eq!(current.updated_at, 300);

        store
            .update_skill_rename("one", "renamed", "scope/renamed", "scope/renamed", 400)
            .unwrap();
        let current = store.skill("one").unwrap().unwrap();
        assert_eq!(current.display_name, "renamed");
        assert_eq!(current.root_relpath, "scope/renamed");
        assert_eq!(current.root_key, "scope/renamed");
        assert_eq!(current.source, original.source);
        assert_eq!(current.installed_revision, original.installed_revision);
        assert_eq!(current.created_at, original.created_at);
    }

    #[test]
    fn update_checks_and_applied_updates_persist_their_state() {
        let store = Store::in_memory().unwrap();
        let original = skill("one", "demo", Some("source-one"));
        store.insert_skill(&original).unwrap();

        let matched = store
            .update_update_check(&UpdateCheckRecord {
                id: "one",
                expected_baseline_hash: Some("hash"),
                expected_source_key: Some("source-one"),
                remote_revision: Some("remote-rev"),
                update_state: UpdateState::Available,
                checked_at: 500,
                last_error: None,
                verification: None,
            })
            .unwrap();
        assert!(matched);
        let checked = store.skill("one").unwrap().unwrap();
        assert_eq!(checked.remote_revision.as_deref(), Some("remote-rev"));
        assert_eq!(checked.update_state, UpdateState::Available);
        assert_eq!(checked.update_checked_at, Some(500));
        assert_eq!(checked.installed_revision, original.installed_revision);
        assert_eq!(checked.baseline_hash, original.baseline_hash);

        let stale_lineage = store
            .update_update_check(&UpdateCheckRecord {
                id: "one",
                expected_baseline_hash: Some("old-hash"),
                expected_source_key: Some("source-one"),
                remote_revision: Some("stale-rev"),
                update_state: UpdateState::UpToDate,
                checked_at: 550,
                last_error: None,
                verification: None,
            })
            .unwrap();
        assert!(!stale_lineage);
        let unchanged = store.skill("one").unwrap().unwrap();
        assert_eq!(unchanged.remote_revision.as_deref(), Some("remote-rev"));
        assert_eq!(unchanged.update_checked_at, Some(500));

        let stale_source = store
            .update_update_check(&UpdateCheckRecord {
                id: "one",
                expected_baseline_hash: Some("hash"),
                expected_source_key: Some("source-other"),
                remote_revision: Some("stale-rev"),
                update_state: UpdateState::UpToDate,
                checked_at: 550,
                last_error: None,
                verification: None,
            })
            .unwrap();
        assert!(!stale_source);

        let failed_match = store
            .update_update_check(&UpdateCheckRecord {
                id: "one",
                expected_baseline_hash: Some("hash"),
                expected_source_key: Some("source-one"),
                remote_revision: Some("remote-rev"),
                update_state: UpdateState::CheckFailed,
                checked_at: 600,
                last_error: Some("offline"),
                verification: None,
            })
            .unwrap();
        assert!(failed_match);
        let failed = store.skill("one").unwrap().unwrap();
        assert_eq!(failed.update_state, UpdateState::CheckFailed);
        assert_eq!(failed.last_error.as_deref(), Some("offline"));

        store
            .update_skill_after_update(
                "one",
                Some("remote-rev"),
                Some("remote-rev"),
                "next",
                700,
                None,
            )
            .unwrap();
        let updated = store.skill("one").unwrap().unwrap();
        assert_eq!(updated.installed_revision.as_deref(), Some("remote-rev"));
        assert_eq!(updated.remote_revision.as_deref(), Some("remote-rev"));
        assert_eq!(updated.baseline_hash.as_deref(), Some("next"));
        assert_eq!(updated.current_hash.as_deref(), Some("next"));
        assert_eq!(updated.local_state, LocalState::Clean);
        assert_eq!(updated.update_state, UpdateState::UpToDate);
        assert_eq!(updated.update_checked_at, Some(700));
        assert_eq!(updated.last_error, None);
    }

    #[test]
    fn missing_records_report_not_found_instead_of_silently_succeeding() {
        let store = Store::in_memory().unwrap();
        assert_eq!(
            store
                .update_local_state("missing", None, LocalState::Missing, 1)
                .unwrap_err()
                .code,
            ErrorCode::NotFound
        );
        assert_eq!(
            store
                .update_skill_rename("missing", "name", "name", "name", 1)
                .unwrap_err()
                .code,
            ErrorCode::NotFound
        );
        assert_eq!(
            store.delete_skill_record("missing").unwrap_err().code,
            ErrorCode::NotFound
        );
        assert_eq!(
            store
                .update_update_check(&UpdateCheckRecord {
                    id: "missing",
                    expected_baseline_hash: None,
                    expected_source_key: None,
                    remote_revision: None,
                    update_state: UpdateState::UpToDate,
                    checked_at: 1,
                    last_error: None,
                    verification: None,
                })
                .unwrap_err()
                .code,
            ErrorCode::NotFound
        );
    }
}
