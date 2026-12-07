//! Guard for `POST /api/sql`: only a single read-only statement gets through.
//! Mirrors `executeSql` in `packages/api/src/lib/database.ts`. The query also
//! runs on a read-only connection, so these checks are not the only barrier.

pub const ONLY_SELECT: &str = "Only SELECT queries are allowed";
pub const SINGLE_STATEMENT: &str = "Only a single statement is allowed";
pub const DISALLOWED_KEYWORD: &str = "Query contains disallowed keyword";

/// Rows returned at most when the query has no LIMIT of its own.
const DEFAULT_LIMIT: usize = 10_000;

/// Remove `-- line` and `/* block */` comments.
fn strip_comments(sql: &str) -> String {
    let mut out = String::with_capacity(sql.len());
    let mut rest = sql;

    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix("--") {
            rest = after.find('\n').map_or("", |end| &after[end..]);
        } else if let Some(end) = rest.strip_prefix("/*").and_then(|after| after.find("*/")) {
            rest = &rest[end + 4..];
        } else {
            let ch = rest.chars().next().expect("non-empty");

            out.push(ch);
            rest = &rest[ch.len_utf8()..];
        }
    }

    out
}

/// The identifier-like words of the statement, uppercased.
fn words(sql: &str) -> impl Iterator<Item = String> + '_ {
    sql.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|word| !word.is_empty())
        .map(str::to_ascii_uppercase)
}

/// Things reachable from a SELECT that read files or other databases.
fn is_disallowed(word: &str) -> bool {
    matches!(
        word,
        "ATTACH" | "DETACH" | "PRAGMA" | "LOAD_EXTENSION" | "SQLITE_MASTER"
    ) || word.starts_with("PRAGMA_")
}

/// Check the statement and return the SQL to run, with a LIMIT added if it has none.
pub fn prepare(sql: &str) -> Result<String, &'static str> {
    let stripped = strip_comments(sql);
    let stripped = stripped.trim();

    match words(stripped).next().as_deref() {
        Some("SELECT" | "WITH") if stripped.starts_with(|c: char| c.is_ascii_alphabetic()) => {}
        _ => return Err(ONLY_SELECT),
    }

    // One trailing semicolon is fine.
    let statement = stripped.strip_suffix(';').map_or(stripped, str::trim_end);

    if statement.contains(';') {
        return Err(SINGLE_STATEMENT);
    }

    if words(statement).any(|word| is_disallowed(&word)) {
        return Err(DISALLOWED_KEYWORD);
    }

    if words(statement).any(|word| word == "LIMIT") {
        Ok(statement.to_owned())
    } else {
        Ok(format!("{statement} LIMIT {DEFAULT_LIMIT}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_a_select_and_adds_a_limit() {
        assert_eq!(
            prepare("SELECT * FROM logs;").unwrap(),
            "SELECT * FROM logs LIMIT 10000"
        );
        assert_eq!(prepare("  select 1 limit 5 ").unwrap(), "select 1 limit 5");
        assert_eq!(
            prepare("-- newest\nWITH x AS (SELECT 1) /* inline */ SELECT * FROM x").unwrap(),
            "WITH x AS (SELECT 1)  SELECT * FROM x LIMIT 10000"
        );
    }

    #[test]
    fn rejects_anything_that_is_not_one_read_only_statement() {
        assert_eq!(prepare("DELETE FROM logs"), Err(ONLY_SELECT));
        assert_eq!(prepare(""), Err(ONLY_SELECT));
        assert_eq!(prepare("/* x */ DROP TABLE logs"), Err(ONLY_SELECT));
        assert_eq!(prepare("SELECT 1; DELETE FROM logs"), Err(SINGLE_STATEMENT));
        assert_eq!(prepare("SELECT * FROM sqlite_master"), Err(DISALLOWED_KEYWORD));
        assert_eq!(
            prepare("SELECT * FROM pragma_table_info('logs')"),
            Err(DISALLOWED_KEYWORD)
        );
        assert_eq!(prepare("SELECT load_extension('x')"), Err(DISALLOWED_KEYWORD));
        assert_eq!(prepare("select 1 where 'a' = 'attach'"), Err(DISALLOWED_KEYWORD));
    }

    #[test]
    fn a_column_that_merely_contains_a_keyword_is_fine() {
        assert!(prepare("SELECT attachment, limits FROM logs")
            .unwrap()
            .ends_with("LIMIT 10000"));
    }
}
