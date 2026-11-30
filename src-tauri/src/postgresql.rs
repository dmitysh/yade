use crate::{core::Core, store::Result};
use futures_util::{pin_mut, TryStreamExt};
use native_tls::{Certificate, TlsConnector};
use postgres_native_tls::MakeTlsConnector;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    error::Error,
    net::IpAddr,
    ops::Deref,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::State;
use tokio::sync::oneshot;
use tokio_postgres::{config::SslMode, Client, Config, SimpleQueryMessage};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const PAGE_SIZE: usize = 100;
const RESULT_ROWS: usize = 1_000;
const RESULT_BYTES: usize = 4 * 1024 * 1024;
const RESULT_CELLS: usize = 40_000;
const PROFILE_FIELDS: &str = "id,name,host,port,database_name,username,tls,ca_pem,keychain_id";

#[derive(Default)]
pub struct DatabaseState {
    passwords: Mutex<HashMap<String, String>>,
    running: Mutex<HashMap<String, Option<oneshot::Sender<()>>>>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    id: String,
    name: String,
    host: String,
    port: u16,
    database: String,
    username: String,
    tls: bool,
    ca_pem: String,
    remember_password: bool,
}

impl Profile {
    fn validate(&self) -> Result<()> {
        if [&self.name, &self.host, &self.database, &self.username]
            .iter()
            .any(|field| field.trim().is_empty() || field.contains('\0'))
            || self.host.contains(['/', '\\'])
            || self.port == 0
        {
            return Err("укажите имя подключения, адрес, порт, базу данных и пользователя".into());
        }
        if !self.tls
            && !self.host.eq_ignore_ascii_case("localhost")
            && !self.host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
        {
            return Err("для удалённого подключения требуется TLS".into());
        }
        Ok(())
    }

    fn same_endpoint(&self, other: &Self) -> bool {
        self.host == other.host
            && self.port == other.port
            && self.database == other.database
            && self.username == other.username
            && self.tls == other.tls
            && self.ca_pem == other.ca_pem
    }
}

fn profile_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<(Profile, Option<String>)> {
    let key: Option<String> = row.get(8)?;
    Ok((
        Profile {
            id: row.get(0)?,
            name: row.get(1)?,
            host: row.get(2)?,
            port: row.get(3)?,
            database: row.get(4)?,
            username: row.get(5)?,
            tls: row.get(6)?,
            ca_pem: row.get(7)?,
            remember_password: key.is_some(),
        },
        key,
    ))
}

fn stored_profile(
    db: &Connection,
    project: &str,
    id: &str,
) -> Result<Option<(Profile, Option<String>)>> {
    db.query_row(
        &format!("SELECT {PROFILE_FIELDS} FROM postgresql_profiles WHERE project_id=?1 AND id=?2"),
        params![project, id],
        profile_row,
    )
    .optional()
    .map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "Yade PostgreSQL";

#[cfg(target_os = "macos")]
fn keychain_get(id: &str) -> Result<Option<String>> {
    match security_framework::passwords::get_generic_password(KEYCHAIN_SERVICE, id) {
        Ok(bytes) => String::from_utf8(bytes)
            .map(Some)
            .map_err(|e| e.to_string()),
        Err(e) if e.code() == -25300 => Ok(None),
        Err(e) => Err(format!("не удалось прочитать пароль из Связки ключей: {e}")),
    }
}

#[cfg(target_os = "macos")]
fn keychain_save(id: &str, password: &str) -> Result<()> {
    security_framework::passwords::set_generic_password(KEYCHAIN_SERVICE, id, password.as_bytes())
        .map_err(|e| format!("не удалось сохранить пароль в Связке ключей: {e}"))
}

#[cfg(target_os = "macos")]
fn keychain_delete(id: &str) -> Result<()> {
    match security_framework::passwords::delete_generic_password(KEYCHAIN_SERVICE, id) {
        Err(e) if e.code() != -25300 => {
            Err(format!("не удалось удалить пароль из Связки ключей: {e}"))
        }
        _ => Ok(()),
    }
}

#[cfg(not(target_os = "macos"))]
fn keychain_get(_: &str) -> Result<Option<String>> {
    Err("Связка ключей доступна в macOS".into())
}
#[cfg(not(target_os = "macos"))]
fn keychain_save(_: &str, _: &str) -> Result<()> {
    Err("Связка ключей доступна в macOS".into())
}
#[cfg(not(target_os = "macos"))]
fn keychain_delete(_: &str) -> Result<()> {
    Ok(())
}

fn profile_password(state: &DatabaseState, id: &str, key: Option<&str>) -> Result<Option<String>> {
    let password = state
        .passwords
        .lock()
        .map_err(|e| e.to_string())?
        .get(id)
        .cloned();
    match (password, key) {
        (None, Some(key)) => keychain_get(key),
        (password, _) => Ok(password),
    }
}

#[tauri::command(async)]
pub fn list_database_profiles(
    core: State<'_, Arc<Mutex<Core>>>,
    project_id: String,
) -> Result<Vec<Profile>> {
    let core = core.lock().map_err(|e| e.to_string())?;
    let mut query = core
        .store
        .connection
        .prepare(&format!(
            "SELECT {PROFILE_FIELDS} FROM postgresql_profiles WHERE project_id=?1 ORDER BY name,id"
        ))
        .map_err(|e| e.to_string())?;
    let profiles = query
        .query_map([project_id], |row| {
            profile_row(row).map(|(profile, _)| profile)
        })
        .map_err(|e| e.to_string())?;
    profiles
        .collect::<rusqlite::Result<_>>()
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn save_database_profile(
    core: State<'_, Arc<Mutex<Core>>>,
    state: State<'_, DatabaseState>,
    project_id: String,
    profile: Profile,
    password: Option<String>,
) -> Result<Profile> {
    let core = core.lock().map_err(|e| e.to_string())?;
    save_profile(
        &core.store.connection,
        &state,
        &project_id,
        profile,
        password,
    )
}

fn save_profile(
    db: &Connection,
    state: &DatabaseState,
    project_id: &str,
    mut profile: Profile,
    password: Option<String>,
) -> Result<Profile> {
    config(&profile, None)?;
    let previous = if profile.id.is_empty() {
        profile.id = uuid::Uuid::new_v4().to_string();
        None
    } else {
        Some(stored_profile(db, project_id, &profile.id)?.ok_or("подключение не найдено")?)
    };
    let old_key = previous.as_ref().and_then(|(_, key)| key.as_deref());
    let same_endpoint = previous
        .as_ref()
        .is_some_and(|(old, _)| profile.same_endpoint(old));
    let mut session_password = password;
    let mut new_key = None;
    let key = if profile.remember_password
        && same_endpoint
        && session_password.is_none()
        && old_key.is_some()
    {
        old_key
    } else {
        if session_password.is_none() && same_endpoint {
            session_password = profile_password(state, &profile.id, old_key)?;
        }
        if profile.remember_password {
            let secret = session_password
                .as_deref()
                .filter(|value| !value.is_empty())
                .ok_or("введите пароль для сохранения в Связке ключей")?;
            let id = uuid::Uuid::new_v4().to_string();
            keychain_save(&id, secret)?;
            new_key = Some(id);
        }
        new_key.as_deref()
    };
    let saved = db.execute(
        "INSERT INTO postgresql_profiles(id,project_id,name,host,port,database_name,username,tls,ca_pem,keychain_id)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) ON CONFLICT(id) DO UPDATE SET
         name=excluded.name, host=excluded.host, port=excluded.port, database_name=excluded.database_name,
         username=excluded.username, tls=excluded.tls, ca_pem=excluded.ca_pem, keychain_id=excluded.keychain_id",
        params![profile.id,project_id,profile.name,profile.host,profile.port,profile.database,profile.username,profile.tls,profile.ca_pem,key],
    );
    if let Err(e) = saved {
        if let Some(id) = new_key {
            keychain_delete(&id)?;
        }
        return Err(e.to_string());
    }
    let mut passwords = state.passwords.lock().map_err(|e| e.to_string())?;
    passwords.remove(&profile.id);
    if let Some(password) = session_password.filter(|_| key.is_none()) {
        passwords.insert(profile.id.clone(), password);
    }
    if let Some(old) = old_key.filter(|old| Some(*old) != key) {
        keychain_delete(old).map_err(|e| format!("профиль сохранён, но {e}"))?;
    }
    Ok(profile)
}

#[tauri::command(async)]
pub fn delete_database_profile(
    core: State<'_, Arc<Mutex<Core>>>,
    state: State<'_, DatabaseState>,
    project_id: String,
    profile_id: String,
) -> Result<()> {
    let mut core = core.lock().map_err(|e| e.to_string())?;
    let tx = core
        .store
        .connection
        .transaction()
        .map_err(|e| e.to_string())?;
    let (_, key) =
        stored_profile(&tx, &project_id, &profile_id)?.ok_or("подключение не найдено")?;
    tx.execute(
        "DELETE FROM postgresql_profiles WHERE project_id=?1 AND id=?2",
        params![project_id, profile_id],
    )
    .map_err(|e| e.to_string())?;
    if let Some(id) = key {
        keychain_delete(&id)?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    state
        .passwords
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&profile_id);
    Ok(())
}

fn profile_connection(
    core: &Mutex<Core>,
    state: &DatabaseState,
    project: &str,
    id: &str,
) -> Result<(Profile, Option<String>)> {
    let core = core.lock().map_err(|e| e.to_string())?;
    let (profile, key) =
        stored_profile(&core.store.connection, project, id)?.ok_or("подключение не найдено")?;
    let password = profile_password(state, id, key.as_deref())?;
    Ok((profile, password))
}

fn config(profile: &Profile, password: Option<&str>) -> Result<(Config, MakeTlsConnector)> {
    profile.validate()?;
    let mut config = Config::new();
    config
        .host(&profile.host)
        .port(profile.port)
        .dbname(&profile.database)
        .user(&profile.username)
        .application_name("Yade")
        .connect_timeout(CONNECT_TIMEOUT)
        .ssl_mode(if profile.tls {
            SslMode::Require
        } else {
            SslMode::Disable
        });
    if let Some(password) = password {
        config.password(password);
    }
    let mut tls = TlsConnector::builder();
    if !profile.ca_pem.trim().is_empty() {
        tls.add_root_certificate(
            Certificate::from_pem(profile.ca_pem.as_bytes())
                .map_err(|e| format!("не удалось прочитать сертификат CA: {e}"))?,
        );
    }
    Ok((
        config,
        MakeTlsConnector::new(tls.build().map_err(|e| e.to_string())?),
    ))
}

fn postgres_error(error: tokio_postgres::Error) -> String {
    if let Some(details) = error.as_db_error() {
        return format!("{} ({})", details.message(), details.code().code());
    }
    error
        .source()
        .map_or_else(|| error.to_string(), |cause| format!("{error}: {cause}"))
}

struct DatabaseConnection(Client, tokio::task::JoinHandle<()>);

impl Deref for DatabaseConnection {
    type Target = Client;

    fn deref(&self) -> &Client {
        &self.0
    }
}

impl Drop for DatabaseConnection {
    fn drop(&mut self) {
        self.1.abort();
    }
}

async fn connect(config: Config, tls: MakeTlsConnector) -> Result<DatabaseConnection> {
    let (client, connection) = tokio::time::timeout(CONNECT_TIMEOUT, config.connect(tls))
        .await
        .map_err(|_| "истекло время ожидания подключения к PostgreSQL")?
        .map_err(postgres_error)?;
    Ok(DatabaseConnection(
        client,
        tokio::spawn(async move {
            let _ = connection.await;
        }),
    ))
}

#[tauri::command]
pub async fn test_database_connection(
    core: State<'_, Arc<Mutex<Core>>>,
    state: State<'_, DatabaseState>,
    project_id: String,
    profile: Profile,
    password: Option<String>,
) -> Result<()> {
    let password = if password.is_none() && !profile.id.is_empty() {
        let core = core.lock().map_err(|e| e.to_string())?;
        let (old, key) = stored_profile(&core.store.connection, &project_id, &profile.id)?
            .ok_or("подключение не найдено")?;
        if profile.same_endpoint(&old) {
            profile_password(&state, &profile.id, key.as_deref())?
        } else {
            None
        }
    } else {
        password
    };
    let (config, tls) = config(&profile, password.as_deref())?;
    let client = connect(config, tls).await?;
    tokio::time::timeout(CONNECT_TIMEOUT, client.simple_query("SELECT 1"))
        .await
        .map_err(|_| "истекло время проверки подключения к PostgreSQL")?
        .map_err(postgres_error)?;
    Ok(())
}

async fn open_profile(
    core: &Mutex<Core>,
    state: &DatabaseState,
    project: &str,
    id: &str,
) -> Result<(DatabaseConnection, MakeTlsConnector)> {
    let (profile, password) = profile_connection(core, state, project, id)?;
    let (config, tls) = config(&profile, password.as_deref())?;
    Ok((connect(config, tls.clone()).await?, tls))
}

async fn read_only(client: &Client) -> Result<()> {
    client
        .batch_execute("BEGIN READ ONLY; SET LOCAL statement_timeout = '30s'")
        .await
        .map_err(postgres_error)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogItem {
    schema: String,
    name: Option<String>,
    kind: String,
}

#[tauri::command]
pub async fn read_database_catalog(
    core: State<'_, Arc<Mutex<Core>>>,
    state: State<'_, DatabaseState>,
    project_id: String,
    profile_id: String,
) -> Result<Vec<CatalogItem>> {
    let (client, _) = open_profile(&core, &state, &project_id, &profile_id).await?;
    read_only(&client).await?;
    catalog(&client).await
}

async fn catalog(client: &Client) -> Result<Vec<CatalogItem>> {
    let rows = client.query(
        "SELECT n.nspname::text, c.relname::text, COALESCE(c.relkind::text, '')
         FROM pg_catalog.pg_namespace n
         LEFT JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relkind IN ('r','p','f','v','m')
         WHERE n.nspname NOT IN ('pg_catalog','information_schema')
            AND left(n.nspname, 3) <> 'pg_'
            AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
         ORDER BY n.nspname,c.relname", &[],
    ).await.map_err(postgres_error)?;
    Ok(rows
        .iter()
        .map(|row| CatalogItem {
            schema: row.get(0),
            name: row.get(1),
            kind: row.get(2),
        })
        .collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationItem {
    name: String,
    definition: String,
    kind: String,
}

#[tauri::command]
pub async fn read_database_relation(
    core: State<'_, Arc<Mutex<Core>>>,
    state: State<'_, DatabaseState>,
    project_id: String,
    profile_id: String,
    schema: String,
    relation: String,
) -> Result<Vec<RelationItem>> {
    let (client, _) = open_profile(&core, &state, &project_id, &profile_id).await?;
    read_only(&client).await?;
    relation_items(&client, &schema, &relation).await
}

async fn relation_items(
    client: &Client,
    schema: &str,
    relation: &str,
) -> Result<Vec<RelationItem>> {
    let rows = client.query(
        "WITH relation AS (
           SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
           WHERE n.nspname=$1 AND c.relname=$2
         )
         SELECT a.attname::text AS name, pg_catalog.format_type(a.atttypid,a.atttypmod) AS definition,
                'column' AS kind, a.attnum::integer AS position
         FROM pg_catalog.pg_attribute a JOIN relation r ON r.oid=a.attrelid
         WHERE a.attnum>0 AND NOT a.attisdropped
         UNION ALL
         SELECT c.conname::text, pg_catalog.pg_get_constraintdef(c.oid), 'key', 0
         FROM pg_catalog.pg_constraint c JOIN relation r ON r.oid=c.conrelid WHERE c.contype IN ('p','f')
         UNION ALL
         SELECT i.relname::text, pg_catalog.pg_get_indexdef(i.oid), 'index', 0
         FROM pg_catalog.pg_index x JOIN relation r ON r.oid=x.indrelid JOIN pg_catalog.pg_class i ON i.oid=x.indexrelid
         ORDER BY kind,position,name", &[&schema, &relation],
    ).await.map_err(postgres_error)?;
    Ok(rows
        .iter()
        .map(|row| RelationItem {
            name: row.get(0),
            definition: row.get(1),
            kind: row.get(2),
        })
        .collect())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResult {
    columns: Vec<String>,
    rows: Vec<Vec<Option<String>>>,
    elapsed_ms: u64,
    has_more: bool,
}

async fn read_result(client: &Client, sql: &str, limit: usize) -> Result<QueryResult> {
    let started = Instant::now();
    let stream = client.simple_query_raw(sql).await.map_err(postgres_error)?;
    pin_mut!(stream);
    let mut result = QueryResult {
        columns: vec![],
        rows: vec![],
        elapsed_ms: 0,
        has_more: false,
    };
    let mut bytes = 0;
    while let Some(message) = stream.try_next().await.map_err(postgres_error)? {
        match message {
            SimpleQueryMessage::RowDescription(columns) => {
                result.columns = columns
                    .iter()
                    .map(|column| column.name().to_owned())
                    .collect();
            }
            SimpleQueryMessage::Row(row) => {
                let cells = (0..row.len())
                    .map(|index| row.get(index))
                    .collect::<Vec<_>>();
                bytes += cells
                    .iter()
                    .map(|cell| cell.map_or(4, |value| value.len() + 4))
                    .sum::<usize>();
                if result.rows.len() == limit
                    || (result.rows.len() + 1) * cells.len() > RESULT_CELLS
                    || bytes > RESULT_BYTES
                {
                    result.has_more = true;
                    break;
                }
                result.rows.push(
                    cells
                        .into_iter()
                        .map(|cell| cell.map(str::to_owned))
                        .collect(),
                );
            }
            _ => {}
        }
    }
    result.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableRequest {
    schema: String,
    relation: String,
    offset: u32,
    sort: Option<String>,
    descending: bool,
    filter: Option<String>,
    filter_column: Option<String>,
}

fn identifier(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn literal(value: &str) -> String {
    format!("E'{}'", value.replace('\\', "\\\\").replace('\'', "''"))
}

async fn table_rows(client: &Client, request: TableRequest) -> Result<QueryResult> {
    let mut order = Vec::new();
    if let Some(sort) = request.sort {
        let direction = if request.descending { "DESC" } else { "ASC" };
        order.push(format!("{} {direction}", identifier(&sort)));
    }
    let keys = client
        .query(
            "SELECT a.attname::text FROM pg_catalog.pg_index i
         JOIN pg_catalog.pg_class c ON c.oid=i.indrelid
         JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
         CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(num,pos)
         JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.num
         WHERE i.indisprimary AND k.pos<=i.indnkeyatts AND n.nspname=$1 AND c.relname=$2
         ORDER BY k.pos",
            &[&request.schema, &request.relation],
        )
        .await
        .map_err(postgres_error)?;
    if keys.is_empty() {
        // Relations without a primary key still need a consistent order for OFFSET.
        order.push("(yade_row.*)::text COLLATE pg_catalog.\"C\"".into());
    } else {
        order.extend(keys.iter().map(|row| identifier(row.get(0))));
    }
    let filter = if let (Some(column), Some(value)) = (request.filter_column, request.filter) {
        format!(
            " WHERE pg_catalog.strpos(pg_catalog.lower({}::text),pg_catalog.lower({}))>0",
            identifier(&column),
            literal(&value)
        )
    } else {
        String::new()
    };
    let sql = format!(
        "SELECT * FROM {}.{} AS yade_row{filter} ORDER BY {} LIMIT {} OFFSET {}",
        identifier(&request.schema),
        identifier(&request.relation),
        order.join(", "),
        PAGE_SIZE + 1,
        request.offset
    );
    read_result(client, &sql, PAGE_SIZE).await
}

#[tauri::command]
pub async fn read_database_rows(
    core: State<'_, Arc<Mutex<Core>>>,
    state: State<'_, DatabaseState>,
    project_id: String,
    profile_id: String,
    request: TableRequest,
) -> Result<QueryResult> {
    let (client, _) = open_profile(&core, &state, &project_id, &profile_id).await?;
    read_only(&client).await?;
    table_rows(&client, request).await
}

struct RunningQuery<'a>(&'a DatabaseState, String);

impl Drop for RunningQuery<'_> {
    fn drop(&mut self) {
        if let Ok(mut running) = self.0.running.lock() {
            running.remove(&self.1);
        }
    }
}

async fn run_statement(client: &Client, sql: &str) -> Result<QueryResult> {
    read_only(client).await?;
    // PostgreSQL's extended protocol rejects batches. The simple protocol returns values as text.
    let statement = client.prepare(sql).await.map_err(postgres_error)?;
    if statement.columns().is_empty() {
        return Err("выражение должно возвращать строки".into());
    }
    if !statement.params().is_empty() {
        return Err("подставьте значения параметров перед запуском запроса".into());
    }
    read_result(client, sql, RESULT_ROWS).await
}

#[tauri::command]
pub async fn run_database_query(
    core: State<'_, Arc<Mutex<Core>>>,
    state: State<'_, DatabaseState>,
    project_id: String,
    profile_id: String,
    request_id: String,
    sql: String,
) -> Result<QueryResult> {
    let (send, mut cancelled) = oneshot::channel();
    {
        let mut running = state.running.lock().map_err(|e| e.to_string())?;
        match running.entry(request_id.clone()) {
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(Some(send));
            }
            std::collections::hash_map::Entry::Occupied(_) => {
                return Err("запрос уже выполняется".into())
            }
        }
    }
    let _running = RunningQuery(&state, request_id);
    let (client, tls) = tokio::select! {
        result = open_profile(&core, &state, &project_id, &profile_id) => result?,
        _ = &mut cancelled => return Err("запрос отменён".into()),
    };
    let result = tokio::select! {
        result = tokio::time::timeout(Duration::from_secs(35), run_statement(&client, &sql)) =>
            result.unwrap_or_else(|_| Err("истекло время выполнения запроса".into())),
        _ = &mut cancelled => {
            stop_query(&client, tls).await;
            return Err("запрос отменён".into());
        }
    };
    if result.as_ref().is_ok_and(|rows| rows.has_more) {
        stop_query(&client, tls).await;
    }
    result
}

async fn stop_query(client: &Client, tls: MakeTlsConnector) {
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        client.cancel_token().cancel_query(tls),
    )
    .await;
}

#[tauri::command(async)]
pub fn cancel_database_query(state: State<'_, DatabaseState>, request_id: String) -> Result<()> {
    let mut running = state.running.lock().map_err(|e| e.to_string())?;
    if let Some(sender) = running.get_mut(&request_id).and_then(Option::take) {
        let _ = sender.send(());
    }
    Ok(())
}

#[cfg(test)]
mod tests;
