CREATE TABLE postgresql_profiles (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    database_name TEXT NOT NULL,
    username TEXT NOT NULL,
    tls INTEGER NOT NULL,
    ca_pem TEXT NOT NULL,
    keychain_id TEXT
);
CREATE INDEX postgresql_profiles_project ON postgresql_profiles(project_id);
