//! Read-only gateway SQLite access (Plan §11 storage slice).
//!
//! Opens an existing `ctrl-z` database with `SQLITE_OPEN_READ_ONLY`.
//! Bun `ctrl-a` remains the only writer.

use crate::escape_json;
use rusqlite::{Connection, OpenFlags};
use std::path::{Path, PathBuf};

/// Must match `@involvex/ctrl-z` `SCHEMA_VERSION` (frozen).
pub const FROZEN_SCHEMA_VERSION: i64 = 6;

/// One workspace row (same columns as `Store.listWorkspaces`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceRow {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Successful `db check` payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DbCheckResult {
    pub schema_version: i64,
    pub workspaces: Vec<WorkspaceRow>,
}

/// Open `path` read-only, require frozen schema v6, list workspaces.
pub fn check_db(path: &Path) -> Result<DbCheckResult, String> {
    if !path.exists() {
        return Err(format!("database file not found: {}", path.display()));
    }

    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("open read-only failed: {e}"))?;

    let version_raw: String = conn
        .query_row(
            "SELECT value FROM meta WHERE key = ?1",
            ["schema_version"],
            |row| row.get(0),
        )
        .map_err(|e| format!("schema_version missing or unreadable: {e}"))?;

    let schema_version: i64 = version_raw
        .parse()
        .map_err(|_| format!("schema_version is not an integer: {version_raw}"))?;

    if schema_version != FROZEN_SCHEMA_VERSION {
        return Err(format!(
            "schema version {schema_version} is not frozen v{FROZEN_SCHEMA_VERSION}"
        ));
    }

    let mut stmt = conn
        .prepare(
            "SELECT id, name, created_at, updated_at FROM workspaces ORDER BY created_at DESC",
        )
        .map_err(|e| format!("prepare workspaces: {e}"))?;

    let rows = stmt
        .query_map([], |row| {
            Ok(WorkspaceRow {
                id: row.get(0)?,
                name: row.get(1)?,
                created_at: row.get(2)?,
                updated_at: row.get(3)?,
            })
        })
        .map_err(|e| format!("query workspaces: {e}"))?;

    let mut workspaces = Vec::new();
    for row in rows {
        workspaces.push(row.map_err(|e| format!("workspace row: {e}"))?);
    }

    Ok(DbCheckResult {
        schema_version,
        workspaces,
    })
}

/// One-line camelCase JSON for `agentd db check` stdout.
pub fn db_check_json(result: &DbCheckResult) -> String {
    let mut workspaces = String::from("[");
    for (i, ws) in result.workspaces.iter().enumerate() {
        if i > 0 {
            workspaces.push(',');
        }
        workspaces.push_str(&format!(
            "{{\"id\":\"{}\",\"name\":\"{}\",\"createdAt\":{},\"updatedAt\":{}}}",
            escape_json(&ws.id),
            escape_json(&ws.name),
            ws.created_at,
            ws.updated_at
        ));
    }
    workspaces.push(']');
    format!(
        "{{\"schemaVersion\":{},\"frozen\":true,\"readOnly\":true,\"workspaces\":{workspaces}}}",
        result.schema_version
    )
}

/// Parse `check --path <sqlite>` args after the `db` command.
pub fn parse_db_check_args(argv: &[String]) -> Result<PathBuf, String> {
    if argv.is_empty() {
        return Err("db requires a subcommand (check)".into());
    }
    if argv[0] != "check" {
        return Err(format!("unknown db subcommand: {}", argv[0]));
    }

    let mut path: Option<PathBuf> = None;
    let mut i = 1;
    while i < argv.len() {
        match argv[i].as_str() {
            "--path" => {
                i += 1;
                let p = argv
                    .get(i)
                    .ok_or_else(|| "--path requires a value".to_string())?;
                path = Some(PathBuf::from(p));
            }
            other => return Err(format!("unknown db check flag: {other}")),
        }
        i += 1;
    }

    path.ok_or_else(|| "db check requires --path <sqlite>".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn tmp_db(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("agentd-store-{nanos}-{name}"));
        let _ = fs::create_dir_all(&dir);
        dir.join("app.db")
    }

    fn write_fixture(path: &Path, schema_version: i64, workspaces: &[(&str, &str, i64, i64)]) {
        let conn = Connection::open(path).expect("create fixture");
        conn.execute_batch(
            "CREATE TABLE meta (
               key TEXT PRIMARY KEY NOT NULL,
               value TEXT NOT NULL
             );
             CREATE TABLE workspaces (
               id TEXT PRIMARY KEY NOT NULL,
               name TEXT NOT NULL,
               created_at INTEGER NOT NULL,
               updated_at INTEGER NOT NULL
             );",
        )
        .expect("schema");
        conn.execute(
            "INSERT INTO meta(key, value) VALUES ('schema_version', ?1)",
            [schema_version.to_string()],
        )
        .expect("meta");
        for (id, name, created, updated) in workspaces {
            conn.execute(
                "INSERT INTO workspaces(id, name, created_at, updated_at) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![id, name, created, updated],
            )
            .expect("workspace");
        }
    }

    #[test]
    fn v6_with_workspaces() {
        let path = tmp_db("v6-ws");
        write_fixture(
            &path,
            6,
            &[
                ("ws_a", "Alpha", 100, 110),
                ("ws_b", "Beta", 200, 210),
            ],
        );
        let result = check_db(&path).expect("check");
        assert_eq!(result.schema_version, 6);
        assert_eq!(result.workspaces.len(), 2);
        assert_eq!(result.workspaces[0].id, "ws_b");
        assert_eq!(result.workspaces[1].name, "Alpha");
        let json = db_check_json(&result);
        assert!(json.contains("\"schemaVersion\":6"));
        assert!(json.contains("\"frozen\":true"));
        assert!(json.contains("\"readOnly\":true"));
        assert!(json.contains("\"createdAt\":200"));
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn v6_empty_workspaces() {
        let path = tmp_db("v6-empty");
        write_fixture(&path, 6, &[]);
        let result = check_db(&path).expect("check");
        assert!(result.workspaces.is_empty());
        let json = db_check_json(&result);
        assert!(json.contains("\"workspaces\":[]"));
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn version_5_refused() {
        let path = tmp_db("v5");
        write_fixture(&path, 5, &[("ws_x", "Old", 1, 1)]);
        let err = check_db(&path).expect_err("must refuse");
        assert!(err.contains("not frozen"));
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn missing_file_refused() {
        let path = tmp_db("missing");
        let _ = fs::remove_file(&path);
        let err = check_db(&path).expect_err("must refuse");
        assert!(err.contains("not found"));
    }

    #[test]
    fn parse_requires_path() {
        let argv = vec!["check".into()];
        assert!(parse_db_check_args(&argv).is_err());
        let argv = vec!["check".into(), "--path".into(), "/tmp/app.db".into()];
        assert_eq!(
            parse_db_check_args(&argv).unwrap(),
            PathBuf::from("/tmp/app.db")
        );
    }
}
