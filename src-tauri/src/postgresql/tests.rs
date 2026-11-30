use super::*;

fn profile() -> Profile {
    Profile {
        id: String::new(),
        name: "Тестовое подключение".into(),
        host: "127.0.0.1".into(),
        port: 5432,
        database: "postgres".into(),
        username: "yade_test".into(),
        tls: false,
        ca_pem: String::new(),
        remember_password: false,
    }
}

#[test]
fn profiles_are_project_scoped_and_passwords_stay_out_of_sqlite() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("state.sqlite3");
    {
        let store = crate::store::Store::open(&path).unwrap();
        store.connection.execute_batch(
            "DROP TABLE postgresql_profiles;
             PRAGMA user_version=8;
             INSERT INTO projects(id,name,path,kind) VALUES ('one','One','/one','folder'),('two','Two','/two','folder');",
        ).unwrap();
    }
    let store = crate::store::Store::open(&path).unwrap();
    let db = &store.connection;
    let state = DatabaseState::default();
    let secret = "temporary-password-18";
    let mut saved = save_profile(db, &state, "one", profile(), Some(secret.into())).unwrap();
    assert!(stored_profile(db, "two", &saved.id).unwrap().is_none());
    assert!(save_profile(db, &state, "two", saved.clone(), None).is_err());
    assert_eq!(
        profile_password(&state, &saved.id, None)
            .unwrap()
            .as_deref(),
        Some(secret)
    );
    assert!(stored_profile(db, "one", &saved.id)
        .unwrap()
        .unwrap()
        .1
        .is_none());
    assert!(!std::fs::read(&path)
        .unwrap()
        .windows(secret.len())
        .any(|bytes| bytes == secret.as_bytes()));

    saved.port += 1;
    let saved = save_profile(db, &state, "one", saved, None).unwrap();
    assert!(profile_password(&state, &saved.id, None).unwrap().is_none());
    assert_eq!(
        stored_profile(db, "one", &saved.id)
            .unwrap()
            .unwrap()
            .0
            .port,
        5433
    );

    let mut remote = profile();
    remote.host = "database.example.test".into();
    assert!(config(&remote, None).is_err());
}

async fn test_connection(profile: &Profile) -> DatabaseConnection {
    let (config, tls) = config(profile, None).unwrap();
    connect(config, tls).await.unwrap()
}

#[tokio::test]
#[ignore = "requires a dedicated PostgreSQL instance with trust auth for yade_test"]
async fn live_postgresql_catalog_rows_read_only_and_cancellation() {
    let mut profile = profile();
    profile.port = std::env::var("YADE_TEST_POSTGRES_PORT")
        .unwrap()
        .parse()
        .unwrap();
    let admin = test_connection(&profile).await;
    let schema = format!("yade_\"{}", uuid::Uuid::new_v4().simple());
    let table = format!("{}.{}", identifier(&schema), identifier("Mixed Table"));
    let view = format!("{}.sample", identifier(&schema));
    admin.batch_execute(&format!(
        "CREATE SCHEMA {};
         CREATE TABLE {table}(id integer PRIMARY KEY, label text, parent integer REFERENCES {table}(id));
         CREATE INDEX label_index ON {table}(label);
         INSERT INTO {table} SELECT id, CASE WHEN id=125 THEN $$a'b\\c$$ ELSE 'row ' || id END, NULL FROM generate_series(1, 125) id;
         CREATE VIEW {view} AS SELECT id FROM {table} WHERE id < 3;",
        identifier(&schema),
    )).await.unwrap();

    let browser = test_connection(&profile).await;
    read_only(&browser).await.unwrap();
    let objects = catalog(&browser).await.unwrap();
    assert!(objects
        .iter()
        .any(|object| object.schema == schema && object.name.as_deref() == Some("Mixed Table")));
    let structure = relation_items(&browser, &schema, "Mixed Table")
        .await
        .unwrap();
    assert_eq!(
        structure
            .iter()
            .filter(|item| item.kind == "column")
            .count(),
        3
    );
    assert_eq!(
        structure.iter().filter(|item| item.kind == "key").count(),
        2
    );
    assert_eq!(
        structure.iter().filter(|item| item.kind == "index").count(),
        2
    );
    let request = |offset, sort, filter| TableRequest {
        schema: schema.clone(),
        relation: "Mixed Table".into(),
        offset,
        sort,
        descending: true,
        filter,
        filter_column: Some("label".into()),
    };
    let first = table_rows(&browser, request(0, None, None)).await.unwrap();
    assert!(first.has_more);
    assert_eq!(first.rows.len(), PAGE_SIZE);
    assert_eq!(
        first.rows[0],
        vec![Some("1".into()), Some("row 1".into()), None]
    );
    let tail = table_rows(&browser, request(100, Some("id".into()), None))
        .await
        .unwrap();
    assert!(!tail.has_more);
    assert_eq!(tail.rows[0][0].as_deref(), Some("25"));
    let filtered = table_rows(&browser, request(0, None, Some("A'b\\c".into())))
        .await
        .unwrap();
    assert_eq!(filtered.rows[0][0].as_deref(), Some("125"));
    let mut view_request = request(1, None, None);
    view_request.relation = "sample".into();
    assert_eq!(
        table_rows(&browser, view_request).await.unwrap().rows,
        vec![vec![Some("2".into())]]
    );
    drop(browser);

    let select = test_connection(&profile).await;
    let result = run_statement(
        &select,
        "SELECT NULL::text AS nil, 1 AS duplicate, '[1,2]'::jsonb AS duplicate;",
    )
    .await
    .unwrap();
    assert_eq!(result.columns, ["nil", "duplicate", "duplicate"]);
    assert_eq!(
        result.rows[0],
        vec![None, Some("1".into()), Some("[1, 2]".into())]
    );
    let empty = test_connection(&profile).await;
    assert_eq!(
        run_statement(&empty, "SELECT 1 AS kept WHERE false")
            .await
            .unwrap()
            .columns,
        ["kept"]
    );
    let limited = test_connection(&profile).await;
    assert!(
        run_statement(&limited, "SELECT generate_series(1, 1100)")
            .await
            .unwrap()
            .has_more
    );

    let write = test_connection(&profile).await;
    let error = run_statement(&write, &format!("DELETE FROM {table} RETURNING id"))
        .await
        .unwrap_err();
    assert!(error.contains("25006"), "{error}");
    let batch = test_connection(&profile).await;
    let error = run_statement(
        &batch,
        &format!("COMMIT; DELETE FROM {table} RETURNING id;"),
    )
    .await
    .unwrap_err();
    assert!(error.contains("42601"), "{error}");
    assert_eq!(
        admin
            .query_one(&format!("SELECT count(*) FROM {table}"), &[])
            .await
            .unwrap()
            .get::<_, i64>(0),
        125
    );

    let (config, tls) = config(&profile, None).unwrap();
    let slow = connect(config, tls.clone()).await.unwrap();
    let pid: i32 = slow
        .query_one("SELECT pg_backend_pid()", &[])
        .await
        .unwrap()
        .get(0);
    let (result, ()) = tokio::join!(run_statement(&slow, "SELECT pg_sleep(15)"), async {
        tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                let active: bool = admin.query_one(
                    "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND state='active' AND wait_event='PgSleep')", &[&pid],
                ).await.unwrap().get(0);
                if active { break; }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        }).await.expect("запрос не начал выполняться");
        stop_query(&slow, tls).await;
    });
    assert!(result.unwrap_err().contains("57014"));
    admin
        .batch_execute(&format!("DROP SCHEMA {} CASCADE", identifier(&schema)))
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires a dedicated PostgreSQL instance with a server certificate for localhost"]
async fn live_postgresql_tls_checks_certificate_and_hostname() {
    let mut profile = profile();
    profile.port = std::env::var("YADE_TEST_POSTGRES_PORT")
        .unwrap()
        .parse()
        .unwrap();
    profile.tls = true;
    profile.host = "localhost".into();
    let (untrusted, tls) = config(&profile, None).unwrap();
    assert!(connect(untrusted, tls).await.is_err());
    profile.ca_pem =
        std::fs::read_to_string(std::env::var("YADE_TEST_POSTGRES_CA").unwrap()).unwrap();
    let trusted = test_connection(&profile).await;
    let encrypted: bool = trusted
        .query_one(
            "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    assert!(encrypted);
    profile.host = "127.0.0.1".into();
    let (wrong_name, tls) = config(&profile, None).unwrap();
    assert!(connect(wrong_name, tls).await.is_err());
}
