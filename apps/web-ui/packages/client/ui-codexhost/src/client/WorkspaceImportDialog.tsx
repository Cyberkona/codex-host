import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { HarnessId } from "@codexhost/shared-contracts";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  IconFolderCloseRegular,
  Modal,
  SelectField,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { SessionImportHostAdapter } from "./session-import-host-adapter.ts";
import {
  groupImportFamilies,
  importWorkspace,
  listImportWorkspaces,
  type ImportWorkspaces,
  type WorkspaceImportProgress,
} from "./workspace-import.ts";
import css from "./ImportPage.module.css";

type Props = PropsLocale<"codexhostImport"> & {
  adapter: SessionImportHostAdapter;
  harnessId: HarnessId;
  hostId: string | undefined;
  onClose: (changed: boolean) => void;
};

export function WorkspaceImportDialog({
  adapter,
  harnessId,
  hostId,
  onClose,
  t,
}: Props): ReactNode {
  const [folders, setFolders] = useState<ImportWorkspaces | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [cwd, setCwd] = useState("");
  const [family, setFamily] = useState("");
  const [progress, setProgress] = useState<WorkspaceImportProgress | null>(null);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    const lifetime = new AbortController();
    controller.current = lifetime;
    const { signal } = lifetime;
    void listImportWorkspaces(adapter, { harnessId, hostId, signal }).then(
      (result) => {
        if (!signal.aborted) setFolders(result);
      },
      () => {
        if (!signal.aborted) setLoadFailed(true);
      },
    );
    return () => lifetime.abort();
  }, [adapter, harnessId, hostId]);

  const rows = folders?.get(cwd);
  const families = useMemo(() => groupImportFamilies(rows ?? []), [rows]);
  const sessions = family ? (families.get(family)?.sessions ?? []) : (rows ?? []);
  const completed = progress ? progress.imported + progress.failed.length : 0;
  const running = progress !== null && completed < sessions.length;
  const close = (): void => {
    controller.current?.abort();
    onClose(progress !== null);
  };
  const start = (): void => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || progress || sessions.length === 0) return;
    setProgress({ imported: 0, failed: [] });
    void importWorkspace(adapter, { harnessId, hostId, signal }, sessions, setProgress);
  };

  return (
    <Modal
      open
      className={css.workspaceDialog}
      title={t("import.workspace")}
      description={t("import.workspaceHint")}
      onClose={close}
      closeLabel={t("close")}
      footer={
        <>
          <Button variant="outline" onClick={close}>
            {running ? t("import.workspaceStop") : t("close")}
          </Button>
          {!progress && (
            <Button variant="primary" disabled={sessions.length === 0} onClick={start}>
              {sessions.length > 0
                ? t("import.workspaceAction", { count: String(sessions.length) })
                : t("import")}
            </Button>
          )}
        </>
      }
    >
      {loadFailed ? (
        <div role="alert" className={css.callout} data-tone="error">
          {t("import.loadFailed")}
        </div>
      ) : !folders || folders.size === 0 ? (
        <div role="status">{folders ? t("empty") : t("loading")}</div>
      ) : (
        <SelectField
          value={cwd}
          ariaLabel={t("import.workspaceSelect")}
          placeholder={t("import.workspaceSelect")}
          searchPlaceholder={t("import.workspaceSelect")}
          searchEmptyMessage={t("import.noMatches")}
          searchable
          disabled={progress !== null}
          leadingIcon={<IconFolderCloseRegular size={16} />}
          options={Array.from(folders, ([path, candidates]) => ({
            value: path,
            label: t("import.workspaceCount", {
              folder: workspaceTitleOf(path) || path,
              count: String(candidates.length),
            }),
            description: path,
          }))}
          showSelectedDescription={false}
          onChange={(path) => {
            setFamily("");
            setCwd(path);
          }}
        />
      )}
      {cwd && <div className={css.workspacePath}>{cwd}</div>}
      {rows && families.size > 0 && (
        <div className={css.family}>
          <SelectField
            value={family || "all"}
            ariaLabel={t("import.family")}
            placeholder={t("import.family")}
            searchPlaceholder={t("import.family")}
            searchEmptyMessage={t("import.noMatches")}
            searchable
            disabled={progress !== null}
            options={[
              { value: "all", label: t("import.allInFolder", { count: String(rows.length) }) },
              ...Array.from(families, ([id, group]) => ({
                value: id,
                label: group.title,
                description: t("import.familySize", { count: String(group.sessions.length) }),
              })),
            ]}
            showSelectedDescription={false}
            onChange={(id) => setFamily(id === "all" ? "" : id)}
          />
          {family && !progress && (
            <ul className={css.familyPreview}>
              {sessions.map((session) => (
                <li key={session.nativeSessionId} title={session.title || session.nativeSessionId}>
                  {session.title || session.nativeSessionId}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {progress && (
        <div role="status" className={css.workspaceStatus}>
          {running
            ? t("import.workspaceProgress", {
                count: String(completed),
                total: String(sessions.length),
              })
            : t("import.workspaceResult", {
                count: String(progress.imported),
                failed: String(progress.failed.length),
              })}
          {!running && progress.failed.length > 0 && (
            <ul className={css.workspaceFailures}>
              {progress.failed.map((session) => (
                <li key={session.nativeSessionId} title={session.nativeSessionId}>
                  {session.title || session.nativeSessionId}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Modal>
  );
}
