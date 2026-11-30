import { invoke } from "@tauri-apps/api/core";
import { PostgreSQL, sql } from "@codemirror/lang-sql";
import { Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import CodeEditor from "./CodeEditor";
import { Icon, IdeDialog, Splitter } from "./Ide";
import "./database.css";

type Profile = {
  id: string; name: string; host: string; port: number; database: string;
  username: string; tls: boolean; caPem: string; rememberPassword: boolean;
};
type CatalogItem = { schema: string; name: string | null; kind: string };
type RelationItem = { name: string; definition: string; kind: "column" | "key" | "index" };
type QueryResult = { columns: string[]; rows: (string | null)[][]; elapsedMs: number; hasMore: boolean };
export type DatabaseTarget = { profileId: string; schema?: string; relation?: string };

const emptyProfile: Profile = {
  id: "", name: "", host: "localhost", port: 5432, database: "", username: "",
  tls: true, caPem: "", rememberPassword: false,
};
const relationKinds: Record<string, string> = { r: "Таблица", p: "Таблица", f: "Внешняя таблица", v: "Представление", m: "Материализованное представление" };
const itemKinds = { column: "Колонки", key: "Ключи", index: "Индексы" };

export function databaseTabId(workspaceId: string, target: DatabaseTarget) {
  return "database:" + JSON.stringify([workspaceId, target.profileId, target.schema, target.relation]);
}

export function databaseTarget(id: string): DatabaseTarget | null {
  if (!id.startsWith("database:")) return null;
  try {
    const [, profileId, schema, relation] = JSON.parse(id.slice("database:".length));
    if (typeof profileId !== "string") return null;
    if (typeof schema === "string" && typeof relation === "string") return { profileId, schema, relation };
    return { profileId };
  } catch { return null; }
}

export function useDatabaseProfiles(projectId: string | undefined, enabled: boolean) {
  const [projects, setProjects] = useState<Record<string, { profiles: Profile[]; error: string }>>({});
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!projectId || !enabled) return;
    let current = true;
    invoke<Profile[]>("list_database_profiles", { projectId }).then(
      profiles => { if (current) setProjects(old => ({ ...old, [projectId]: { profiles, error: "" } })); },
      error => { if (current) setProjects(old => ({ ...old, [projectId]: { profiles: old[projectId]?.profiles ?? [], error: String(error) } })); },
    );
    return () => { current = false; };
  }, [projectId, enabled, revision]);
  return {
    current: projectId ? projects[projectId] : undefined,
    projects,
    refresh: () => setRevision(value => value + 1),
  };
}

function ProfileEditor({ projectId, projectName, original, done, close }: {
  projectId: string; projectName: string; original: Profile; done: () => void; close: () => void;
}) {
  const [profile, setProfile] = useState(original);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const canSave = [profile.name, profile.host, profile.database, profile.username].every(value => value.trim())
    && Number.isInteger(profile.port) && profile.port >= 1 && profile.port <= 65535;
  useEffect(() => { if (!removing) nameInput.current?.focus(); }, [removing]);
  const context = <div className="ide-form-context"><Icon name="project" /><span title={projectName}>{projectName}</span></div>;
  function update<K extends keyof Profile>(key: K, value: Profile[K]) {
    setProfile(current => ({ ...current, [key]: value }));
    setMessage(""); setError("");
  }

  async function perform(action: "test_database_connection" | "save_database_profile" | "delete_database_profile") {
    setBusy(true); setMessage(""); setError("");
    try {
      if (action === "delete_database_profile") {
        await invoke(action, { projectId, profileId: profile.id });
      } else {
        await invoke(action, {
          projectId, profile: { ...profile, name: profile.name.trim(), host: profile.host.trim() },
          password: password || null,
        });
      }
      if (action === "test_database_connection") setMessage("Подключение работает");
      else done();
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  }

  if (removing) return <IdeDialog key="remove" title="Удалить подключение" className="ide-form-dialog database-profile-dialog"
    close={() => { if (!busy) setRemoving(false); }}>
    {context}
    <div className="ide-form-fields database-profile-confirmation">
      <p>Удалить профиль «{original.name}» из Yade?</p>
      {error && <p role="alert" className="error">{error}</p>}
    </div>
    <div className="ide-form-actions">
      <button disabled={busy} onClick={() => setRemoving(false)} autoFocus>Отмена</button>
      <button className="ide-delete-confirm" disabled={busy} onClick={() => void perform("delete_database_profile")}>Удалить подключение</button>
    </div>
  </IdeDialog>;
  return <IdeDialog key="profile" title={original.id ? "Подключение PostgreSQL" : "Новое подключение PostgreSQL"}
    className="ide-form-dialog database-profile-dialog" close={() => { if (!busy) close(); }}>
    {context}
    <form className="database-profile-form" aria-busy={busy} onSubmit={event => { event.preventDefault(); void perform("save_database_profile"); }}>
      <div className="database-profile-scroll"><fieldset className="ide-form-fields database-profile-fields" disabled={busy}>
        <div className="database-profile-pair">
          <label>Название<input ref={nameInput} value={profile.name} onChange={event => update("name", event.target.value)} required /></label>
          <label>База данных<input value={profile.database} onChange={event => update("database", event.target.value)} required /></label>
        </div>
        <div className="database-profile-pair database-address">
          <label>Адрес<input value={profile.host} onChange={event => update("host", event.target.value)} required /></label>
          <label>Порт<input type="number" min="1" max="65535" value={profile.port || ""} onChange={event => update("port", +event.target.value)} required /></label>
        </div>
        <div className="database-profile-pair">
          <label>Пользователь<input value={profile.username} onChange={event => update("username", event.target.value)} required autoComplete="username" /></label>
          <label>Пароль<input type="password" value={password} autoComplete="current-password"
            placeholder={original.id ? "Пусто для прежнего пароля" : undefined}
            onChange={event => { setPassword(event.target.value); setMessage(""); setError(""); }} /></label>
        </div>
        <div className="database-profile-options">
          <label className="appearance-toggle"><span>Сохранить пароль в Связке ключей macOS</span>
            <button type="button" role="switch" aria-checked={profile.rememberPassword}
              onClick={() => update("rememberPassword", !profile.rememberPassword)}><span /></button></label>
          <label className="appearance-toggle"><span>TLS с проверкой сертификата</span>
            <button type="button" role="switch" aria-checked={profile.tls}
              onClick={() => update("tls", !profile.tls)}><span /></button></label>
          {profile.tls ? <details open={profile.caPem ? true : undefined}><summary><Icon name="chevron" />Сертификат CA</summary>
            <textarea aria-label="Сертификат CA" placeholder="PEM, если сервер использует собственный CA" value={profile.caPem}
              onChange={event => update("caPem", event.target.value)} />
          </details> : <p className="muted">Подключение без TLS доступно для локального адреса.</p>}
        </div>
      </fieldset></div>
      {message && <p role="status" className="database-profile-status"><Icon name="check" />{message}</p>}
      {error && <p role="alert" className="database-profile-status error"><Icon name="info" />{error}</p>}
      <div className="ide-form-actions database-profile-actions">
        <div>
          {original.id && <button className="database-profile-remove" type="button" title="Удалить подключение" aria-label="Удалить подключение"
            disabled={busy} onClick={() => { setError(""); setRemoving(true); }}><Icon name="trash" /></button>}
          <button type="button" disabled={busy} onClick={event => {
            if (event.currentTarget.form?.reportValidity()) void perform("test_database_connection");
          }}>Проверить подключение</button>
        </div>
        <div>
          <button type="button" disabled={busy} onClick={close}>Отмена</button>
          <button type="submit" disabled={busy || !canSave}>Сохранить</button>
        </div>
      </div>
    </form>
  </IdeDialog>;
}

function ProfileTree({ profile, projectId, filter, open, edit }: {
  profile: Profile; projectId: string; filter: string;
  open: (target: DatabaseTarget) => void; edit: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [catalog, setCatalog] = useState<CatalogItem[]>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!expanded) return;
    let current = true;
    setLoading(true); setError("");
    invoke<CatalogItem[]>("read_database_catalog", { projectId, profileId: profile.id }).then(
      result => { if (current) setCatalog(result); },
      reason => { if (current) { setCatalog(undefined); setError(String(reason)); } },
    ).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [projectId, profile, expanded, revision]);

  const showChildren = expanded || (!!filter && !!catalog);

  const schemas = new Map<string, CatalogItem[]>();
  for (const item of catalog ?? []) {
    if (filter && !`${item.schema}.${item.name ?? ""}`.toLowerCase().includes(filter)) continue;
    const items = schemas.get(item.schema) ?? [];
    if (item.name) items.push(item);
    schemas.set(item.schema, items);
  }
  return <section className="database-profile-tree">
    <div className="database-tree-row">
      <button className="database-tree-label" aria-expanded={showChildren} onClick={() => setExpanded(!expanded)}>
        <Icon name="chevron" /><Icon name="database" /><span title={`${profile.database} · ${profile.host}:${profile.port}`}>{profile.name}</span>
      </button>
      <button className="ide-icon-button" aria-label={`SQL-консоль · ${profile.name}`} title="SQL-консоль" onClick={() => open({ profileId: profile.id })}><Icon name="terminal" /></button>
      <button className="ide-icon-button" aria-label={`Обновить структуру · ${profile.name}`} title="Обновить структуру"
        onClick={() => { setExpanded(true); setRevision(value => value + 1); }}><Icon name="refresh" /></button>
      <button className="ide-icon-button" aria-label={`Настройки подключения · ${profile.name}`} title="Настройки подключения" onClick={edit}><Icon name="settings" /></button>
    </div>
    {showChildren && <div className="database-tree-children">
      {loading && <p role="status">Чтение схем…</p>}
      {error && <p role="alert" className="error">{error}</p>}
      {!loading && !error && catalog && !schemas.size && <p className="muted">{filter ? "Объекты не найдены" : "Нет доступных схем"}</p>}
      {[...schemas].map(([schema, items]) => <SchemaTree key={schema} schema={schema} items={items} filter={filter}
        open={open} projectId={projectId} profileId={profile.id} revision={revision} />)}
    </div>}
  </section>;
}

function SchemaTree({ schema, items, projectId, profileId, revision, filter, open }: {
  schema: string; items: CatalogItem[]; projectId: string; profileId: string;
  revision: number; filter: string; open: (target: DatabaseTarget) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  return <div>
    <button className="database-tree-label" aria-expanded={expanded || !!filter} onClick={() => setExpanded(!expanded)}>
      <Icon name="chevron" /><Icon name="project" /><span>{schema}</span>
    </button>
    {(expanded || filter) && <div className="database-tree-children">{items.map(item => <RelationTree key={item.name}
      projectId={projectId} target={{ profileId, schema, relation: item.name! }}
      kind={item.kind} revision={revision} open={open} />)}</div>}
  </div>;
}

function RelationTree({ projectId, target, kind, revision, open }: {
  projectId: string; target: DatabaseTarget; kind: string; revision: number; open: (target: DatabaseTarget) => void;
}) {
  const { profileId, schema, relation } = target;
  const [expanded, setExpanded] = useState(false);
  const [items, setItems] = useState<RelationItem[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!expanded) return;
    let current = true;
    setItems(undefined); setError("");
    invoke<RelationItem[]>("read_database_relation", { projectId, profileId, schema, relation }).then(
      result => { if (current) setItems(result); },
      reason => { if (current) setError(String(reason)); },
    );
    return () => { current = false; };
  }, [projectId, profileId, schema, relation, expanded, revision]);
  return <div>
    <div className="database-tree-row">
      <button className="database-tree-toggle" aria-label={`Структура ${relation}`} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}><Icon name="chevron" /></button>
      <button className="database-tree-label" title={`${relationKinds[kind]} · ${schema}.${relation}`}
        onDoubleClick={() => open(target)} onKeyDown={event => {
          if (event.key === "Enter") { event.preventDefault(); open(target); }
          if (event.key === "ArrowRight") { event.preventDefault(); setExpanded(true); }
        }}><Icon name={["v", "m"].includes(kind) ? "file" : "overview"} /><span>{relation}</span></button>
      <button className="ide-icon-button database-open-table" aria-label={`Открыть данные ${schema}.${relation}`} title="Открыть данные" onClick={() => open(target)}><Icon name="arrow-right" /></button>
    </div>
    {expanded && <div className="database-tree-children">
      {error ? <p role="alert" className="error">{error}</p> : !items ? <p role="status">Чтение структуры…</p> :
        (Object.keys(itemKinds) as RelationItem["kind"][]).map(kind => {
          const group = items.filter(item => item.kind === kind);
          return group.length ? <details key={kind} open={kind === "column" ? true : undefined}>
            <summary>{itemKinds[kind]}</summary>
            <ul>{group.map(item => <li key={item.name} title={item.definition}>{item.name} <small>{item.definition}</small></li>)}</ul>
          </details> : null;
        })}
    </div>}
  </div>;
}

export function DatabaseSidebar({ projectId, projectName, profiles, error, refresh, open }: {
  projectId: string; projectName: string; profiles: Profile[] | undefined; error?: string;
  refresh: () => void; open: (target: DatabaseTarget) => void;
}) {
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<Profile>();
  return <div className="database-sidebar">
    <div className="database-sidebar-heading"><strong>Базы данных</strong><div className="ide-toolbar-spacer" />
      <button className="ide-icon-button" aria-label="Добавить подключение" title="Добавить подключение" onClick={() => setEditing(emptyProfile)}><Icon name="plus" /></button>
    </div>
    {error ? <div role="alert" className="error">{error} <button onClick={refresh}>Повторить</button></div> : !profiles ? <p role="status">Загрузка подключений…</p> :
      profiles.length === 0 ? <p className="muted">Добавьте подключение к PostgreSQL.</p> : <>
        <input type="search" aria-label="Поиск схем и таблиц" placeholder="Поиск схем и таблиц" value={filter} onChange={event => setFilter(event.target.value)} />
        {profiles.map(profile => <ProfileTree key={profile.id} profile={profile} projectId={projectId}
          filter={filter.trim().toLowerCase()} open={open} edit={() => setEditing(profile)} />)}
      </>}
    {editing && <ProfileEditor projectId={projectId} projectName={projectName} original={editing} close={() => setEditing(undefined)}
      done={() => { setEditing(undefined); refresh(); }} />}
  </div>;
}

export function statementAt(body: string, from: number, to: number) {
  if (from !== to) return body.slice(from, to).trim();
  const statements = PostgreSQL.language.parser.parse(body).topNode.getChildren("Statement");
  const statement = statements.find(node => node.from === from)
    ?? statements.find(node => node.from <= from && from <= node.to)
    ?? statements.find(node => node.from >= from) ?? statements.at(-1);
  return statement ? body.slice(statement.from, statement.to).trim() : "";
}

function ResultGrid({ result, sort, descending, order, refreshing = false }: {
  result: QueryResult; sort?: string; descending?: boolean; order?: (column: string) => void; refreshing?: boolean;
}) {
  const [selection, setSelection] = useState<{ row: number; column: number }>();
  const [copyError, setCopyError] = useState("");
  useEffect(() => { setSelection(undefined); setCopyError(""); }, [result]);
  function copy(text: string) {
    setCopyError("");
    void navigator.clipboard.writeText(text).catch(error => setCopyError(String(error)));
  }
  const value = selection ? result.rows[selection.row]?.[selection.column] : undefined;
  const row = selection ? result.rows[selection.row] : undefined;
  return <div className="database-result">
    <div className="database-toolbar">
      <span className="database-toolbar-status" role="status">{refreshing ? "Чтение данных… Показана предыдущая выборка." : `${result.rows.length} строк · ${result.elapsedMs} мс`}</span>
      <button type="button" disabled={value === undefined} onClick={() => copy(value ?? "NULL")}><Icon name="copy" />Ячейка</button>
      <button type="button" disabled={!row} onClick={() => copy(row!.map(value => value ?? "NULL").join("\t"))}><Icon name="copy" />Строка</button>
    </div>
    {copyError && <p role="alert" className="error">{copyError}</p>}
    <div className="database-grid-scroll">
      <table className="database-grid" aria-label="Результат">
        <thead><tr><th scope="col" aria-label="Номер строки">#</th>{result.columns.map((column, index) => <th scope="col" key={index}
          aria-sort={order ? sort === column ? descending ? "descending" : "ascending" : "none" : undefined}>
          {order ? <button type="button" disabled={refreshing} onClick={() => order(column)}>{column}{sort === column && (descending ? " ↓" : " ↑")}</button> : column}
        </th>)}</tr></thead>
        <tbody>{result.rows.map((row, rowIndex) => <tr key={rowIndex}><th scope="row">{rowIndex + 1}</th>
          {row.map((cell, column) => <td key={column}><button type="button" aria-pressed={selection?.row === rowIndex && selection.column === column}
            className={cell === null ? "database-null" : ""} title={cell ?? undefined}
            onClick={() => setSelection({ row: rowIndex, column })}>{cell ?? "NULL"}</button></td>)}
        </tr>)}</tbody>
      </table>
    </div>
  </div>;
}

type DatabaseSort = { name: string; descending: boolean };

function DatabaseTable({ projectId, target, active }: { projectId: string; target: DatabaseTarget; active: boolean }) {
  const [page, setPage] = useState<{ result: QueryResult; sort: DatabaseSort | undefined; number: number }>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [offsets, setOffsets] = useState([0]);
  const [sort, setSort] = useState<DatabaseSort>();
  const [filterColumn, setFilterColumn] = useState("");
  const [filterText, setFilterText] = useState("");
  const [filter, setFilter] = useState<{ column: string; value: string }>();
  const [revision, setRevision] = useState(0);
  const offset = offsets.at(-1)!;
  const pageNumber = offsets.length;
  const result = page?.result;
  const { profileId, schema, relation } = target;
  useEffect(() => {
    if (!active) return;
    let current = true;
    setLoading(true); setError("");
    invoke<QueryResult>("read_database_rows", {
      projectId, profileId, request: { schema, relation, offset, sort: sort?.name, descending: sort?.descending ?? false, filter: filter?.value, filterColumn: filter?.column },
    }).then(
      result => { if (current) setPage({ result, sort, number: pageNumber }); },
      reason => { if (current) setError(String(reason)); },
    ).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [projectId, profileId, schema, relation, offset, pageNumber, sort, filter, revision, active]);
  function applyFilter(event: FormEvent) {
    event.preventDefault();
    const column = filterColumn || result?.columns[0];
    setOffsets([0]);
    setFilter(column && filterText ? { column, value: filterText } : undefined);
  }
  return <>
    <form className="database-toolbar" onSubmit={applyFilter}>
      <select aria-label="Колонка для фильтра" value={filterColumn || result?.columns[0] || ""} onChange={event => setFilterColumn(event.target.value)}>
        {result?.columns.map((column, index) => <option key={index} value={column}>{column}</option>)}
      </select>
      <input type="search" aria-label="Значение фильтра" placeholder="Содержит…" value={filterText} onChange={event => setFilterText(event.target.value)} />
      <button disabled={!result?.columns.length || loading}>Фильтровать</button>
      <button type="button" className="ide-icon-button" aria-label="Обновить данные" title="Обновить данные"
        disabled={loading} onClick={() => setRevision(value => value + 1)}><Icon name="refresh" /></button>
      <div className="ide-toolbar-spacer" />
      <button type="button" className="ide-icon-button" aria-label="Предыдущая страница" title="Предыдущая страница"
        disabled={loading || offsets.length < 2} onClick={() => setOffsets(offsets.slice(0, -1))}><Icon name="arrow-left" /></button>
      <span>Стр. {page?.number ?? pageNumber}</span>
      <button type="button" className="ide-icon-button" aria-label="Следующая страница" title="Следующая страница"
        disabled={loading || !!error || !result?.hasMore || !result.rows.length}
        onClick={() => setOffsets([...offsets, offset + result!.rows.length])}><Icon name="arrow-right" /></button>
    </form>
    {loading && !result && <p role="status">Чтение данных…</p>}
    {error && <p role="alert" className="error">{error}{result && " · Показана предыдущая выборка."}</p>}
    {page && (page.result.hasMore && !page.result.rows.length ? <p role="alert" className="error">Строка превышает допустимый объём результата.</p> :
        <ResultGrid result={page.result} sort={page.sort?.name} descending={page.sort?.descending} refreshing={loading} order={name => {
          setOffsets([0]); setSort({ name, descending: page.sort?.name === name && !page.sort.descending });
        }} />)}
  </>;
}

function DatabaseConsole({ projectId, profileId, active, body, setBody }: {
  projectId: string; profileId: string; active: boolean; body: string; setBody: (value: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const running = useRef<string | null>(null);
  const [result, setResult] = useState<QueryResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [height, setHeight] = useState(160);
  const execute = useCallback(async (editor?: EditorView) => {
    if (running.current) return;
    const dom = host.current?.querySelector<HTMLElement>(".cm-editor");
    const state = (editor ?? (dom && EditorView.findFromDOM(dom)))?.state;
    if (!state) return;
    const { from, to } = state.selection.main;
    const sql = statementAt(state.doc.toString(), from, to);
    if (!sql) return;
    const requestId = crypto.randomUUID();
    running.current = requestId;
    setBusy(true); setError("");
    try {
      const result = await invoke<QueryResult>("run_database_query", { projectId, profileId, requestId, sql });
      if (running.current === requestId) setResult(result);
    } catch (reason) {
      if (running.current === requestId) setError(String(reason));
    } finally {
      if (running.current === requestId) { running.current = null; setBusy(false); }
    }
  }, [projectId, profileId]);
  const extensions = useMemo(() => [sql({ dialect: PostgreSQL }), Prec.highest(keymap.of([{
    key: "Mod-Enter", run: editor => { void execute(editor); return true; },
  }]))], [execute]);
  useEffect(() => () => {
    if (running.current) void invoke("cancel_database_query", { requestId: running.current }).catch(() => {});
    running.current = null;
  }, []);
  return <>
    <div className="database-toolbar">
      <button disabled={busy || !body.trim()} title="Выполнить запрос (⌘↵)" onClick={() => void execute()}><Icon name="play" />Выполнить</button>
      <button disabled={!busy} onClick={() => {
        if (running.current) void invoke("cancel_database_query", { requestId: running.current }).catch(reason => setError(String(reason)));
      }}><Icon name="stop" />Отменить</button>
      {busy && <span className="database-toolbar-status" role="status">Выполнение запроса…{result && " Показан предыдущий результат."}</span>}
    </div>
    <div className="database-console-editor" ref={host} style={result ? { flexBasis: height } : { flexGrow: 1, maxHeight: "none" }}>
      <CodeEditor path="Консоль" body={body} disabled={false} active={active} focused={active}
        change={setBody} save={() => {}} extensions={extensions} />
    </div>
    {result && <Splitter label="Высота SQL-консоли" vertical value={height} change={setHeight} min={100} max={620} />}
    {error && <p role="alert" className="error">{error}{result && " · Показан предыдущий результат."}</p>}
    {result && <>
      {result.hasMore && <p role="status">Результат ограничен. Для выборки нужных строк добавьте фильтр или LIMIT.</p>}
      <ResultGrid result={result} />
    </>}
  </>;
}

export function DatabaseTab({ id, projectId, target, profile, active, loaded, error }: {
  id: string; projectId: string; target: DatabaseTarget; profile: Profile | undefined;
  active: boolean; loaded: boolean; error?: string;
}) {
  const [sql, setSql] = useState("");
  let content: ReactNode = null;
  if (profile) {
    const endpoint = JSON.stringify([profile.host, profile.port, profile.database, profile.username, profile.tls, profile.caPem]);
    content = target.relation !== undefined
      ? <DatabaseTable key={endpoint} projectId={projectId} target={target} active={active} />
      : <DatabaseConsole key={endpoint} projectId={projectId} profileId={target.profileId} active={active} body={sql} setBody={setSql} />;
  }
  return <section id={id} className="database-tab" role="tabpanel" hidden={!active}>
    {profile && <div className="database-toolbar database-tab-heading">
      <Icon name="database" /><strong>{profile.name}</strong>
      <span title={`${profile.database} · ${profile.host}:${profile.port}`}>{profile.database} · {profile.host}:{profile.port}</span>
      {target.relation !== undefined && <span>{target.schema}.{target.relation}</span>}
      <div className="ide-toolbar-spacer" /><span><Icon name="shield" />Только чтение</span>
    </div>}
    {!profile && (error ? <p role="alert" className="error">{error}</p> :
      <p role="status">{loaded ? "Подключение больше недоступно." : "Загрузка подключения…"}</p>)}
    {content && <div className="database-tab-content">{content}</div>}
  </section>;
}
