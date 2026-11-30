import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Icon, IdeDialog } from "./Ide";
import SettingsSelect from "./SettingsSelect";
import type { Project, Workspace } from "./types";

interface ProjectBranch { name: string; localName: string | null; checkedOut: boolean }

export default function NewWorkspace({ project, initialSourceRef = null, close, refresh }: {
  project: Project; initialSourceRef?: string | null; close: () => void; refresh: (created?: Workspace) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [selectedSource, setSelectedSource] = useState(initialSourceRef);
  const [branch, setBranch] = useState<string | null>(null);
  const [useExistingBranch, setUseExistingBranch] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [branches, setBranches] = useState<ProjectBranch[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(true);
  const [branchesError, setBranchesError] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const sourceRef = selectedSource ?? branches[0]?.name ?? "";
  const source = sourceRef.trim();
  const sourceBranch = findBranch(source);
  const availableBranch = sourceBranch?.checkedOut ? null : sourceBranch?.localName;
  const existingBranch = useExistingBranch && availableBranch;
  const headSelected = source === "HEAD";
  const branchName = branch ?? name;
  const canCreate = !working && !!name.trim() && !!source && !headSelected && (!!existingBranch || !!branchName.trim());

  useEffect(() => { nameInput.current?.focus(); }, []);
  useEffect(() => {
    let ignore = false;
    setBranches([]); setLoadingBranches(true); setBranchesError("");
    invoke<ProjectBranch[]>("project_branches", { projectId: project.id })
      .then(value => {
        if (ignore) return;
        const preferred = ["master", "main"];
        const priority = ({ name }: ProjectBranch) => preferred.includes(name) ? preferred.indexOf(name) : preferred.length;
        const sorted = [...value].sort((a, b) => priority(a) - priority(b));
        setBranches(sorted);
      })
      .catch(reason => { if (!ignore) setBranchesError(String(reason)); })
      .finally(() => { if (!ignore) setLoadingBranches(false); });
    return () => { ignore = true; };
  }, [project.id]);

  function cancel() { if (!working) close(); }

  function findBranch(reference: string) {
    return branches.find(item => item.name === reference || item.localName === reference);
  }

  function changeSource(value: string) {
    setSelectedSource(value);
    const next = findBranch(value.trim());
    if (!next?.localName || next.checkedOut) setUseExistingBranch(false);
  }

  async function create(event: React.FormEvent) {
    event.preventDefault();
    if (!canCreate) return;
    setWorking(true); setError("");
    let created: Workspace | undefined;
    try {
      const branchRequest = existingBranch
        ? { sourceRef: existingBranch, useExistingBranch: true }
        : { sourceRef: sourceBranch?.name ?? source, branch: branchName.trim() };
      created = await invoke<Workspace>("create_worktree", { request: { projectId: project.id, name: name.trim(), ...branchRequest } });
      close();
    } catch (reason) { setError(String(reason)); }
    finally {
      try { await refresh(created); } catch (reason) { setError(String(reason)); }
      setWorking(false);
    }
  }

  return <IdeDialog title="Новое пространство" className="new-workspace-dialog" close={cancel}>
    <div className="new-workspace-project"><Icon name="project" /><span title={project.path}>{project.name}</span></div>
    <form className="new-workspace-form" onSubmit={create} aria-busy={working}>
      <div className="new-workspace-fields">
        <label htmlFor="workspace-name">Название пространства
          <input id="workspace-name" ref={nameInput} value={name} onChange={event => setName(event.target.value)} placeholder="Например, delivery-fix" disabled={working} required />
        </label>
        <div className="new-workspace-field">
          <label htmlFor="workspace-source">Исходная ветка или коммит</label>
          <div className="new-workspace-source"><Icon name="git" /><input id="workspace-source" value={sourceRef} onChange={event => changeSource(event.target.value)} placeholder="Выберите ветку или введите коммит" aria-invalid={headSelected || undefined} aria-describedby={headSelected ? "workspace-source-error" : undefined} disabled={working} required />
            <div className="new-workspace-source-picker"><SettingsSelect label="Выбрать исходную ветку" hideLabel allowDefault={false} search="Найти ветку" value={sourceBranch?.name ?? null}
              choices={branches.map(({ name }) => ({ value: name, label: name }))}
              disabled={working || loadingBranches} title={loadingBranches ? "Загрузка веток…" : "Выбрать исходную ветку"} placeholder="Выбрать ветку" change={value => { if (value) changeSource(value); }} /></div>
          </div>
          {loadingBranches && <p role="status">Загрузка веток…</p>}
          {headSelected && <p id="workspace-source-error" className="error" role="alert">Выберите ветку или укажите хеш коммита вместо HEAD.</p>}
          {branchesError && <p className="error" role="alert">Не удалось загрузить ветки: {branchesError}. Введите ветку или коммит вручную.</p>}
        </div>
        <fieldset className="new-workspace-branch-mode" disabled={working}>
          <legend>Ветка рабочего дерева</legend>
          <label><input type="radio" name="workspace-branch-mode" checked={!!existingBranch} disabled={!availableBranch}
            aria-describedby={!availableBranch && !loadingBranches ? "workspace-existing-branch-hint" : undefined}
            onChange={() => setUseExistingBranch(true)} />Использовать существующую ветку</label>
          {!availableBranch && !loadingBranches && <p id="workspace-existing-branch-hint">{sourceBranch?.checkedOut
            ? "Эта ветка уже открыта в другом рабочем дереве."
            : "Выберите свободную локальную ветку."}</p>}
          <label><input type="radio" name="workspace-branch-mode" checked={!existingBranch} onChange={() => setUseExistingBranch(false)} />Создать новую ветку</label>
        </fieldset>
        {!existingBranch && <div className="new-workspace-field">
          <label htmlFor="workspace-branch">Новая ветка</label>
          <input id="workspace-branch" value={branchName} onChange={event => setBranch(event.target.value)} placeholder="Например, fix/delivery" aria-describedby="workspace-branch-hint" disabled={working} required />
          <div id="workspace-branch-hint" className="new-workspace-preview" aria-live="polite">
            <Icon name="layers" />
            <div>
              <strong>Будет создан отдельный worktree</strong>
              <p>{!sourceRef.trim() ? "Выберите исходную ветку или коммит." : branchName.trim()
                ? <>С новой веткой <code>{branchName.trim()}</code> от <code>{sourceRef.trim()}</code>.</>
                : "Укажите имя новой ветки."}</p>
            </div>
          </div>
        </div>}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
      <div className="new-workspace-actions">
        <button type="button" onClick={cancel} disabled={working}>Отмена</button>
        <button type="submit" disabled={!canCreate}>{working ? "Создание пространства…" : "Создать пространство"}</button>
      </div>
    </form>
  </IdeDialog>;
}
