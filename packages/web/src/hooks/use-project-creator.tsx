import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SourceConnect } from "@/components/sync/SourceConnect";
import { useChatLocations } from "@/hooks/use-chat-locations";
import { ChatApiError, createProject } from "@/lib/chat-api";
import type { ProjectOption } from "@/lib/chat-types";

interface ProjectCreatorOptions {
  /** The project selector's menu. Closing it drops a half-typed name. */
  menuOpen: boolean;
  /** Called with a project just created, which the caller then picks. */
  onCreated: (project: ProjectOption) => void;
  /** Ignores Create while the caller cannot change its pick, such as during an upload. */
  blocked?: () => boolean;
}

/**
 * The project selector's "Create project" form, the same for every place that
 * picks a project. Spread `selectorProps` on the selector, show `error` as its
 * error, and render `connectDialog`: it opens when the guardian asked to
 * connect a source to the new project.
 */
export function useProjectCreator({ menuOpen, onCreated, blocked }: ProjectCreatorOptions) {
  const { t } = useTranslation("chat");
  const { addProject } = useChatLocations(false);
  const [createFormOpen, setCreateFormOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [creatingProject, setCreatingProject] = useState(false);
  const [connectOnCreate, setConnectOnCreate] = useState(false);
  const [connectPath, setConnectPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (menuOpen) return;
    setCreateFormOpen(false);
    setNewProjectName("");
    setError(null);
  }, [menuOpen]);

  const onCreateProject = useCallback(async () => {
    if (blocked?.()) return;
    const name = newProjectName.trim();
    if (!name) {
      setError(t("project.errors.nameRequired"));
      return;
    }
    setCreatingProject(true);
    setError(null);
    try {
      const project = await createProject(name);
      addProject(project);
      setNewProjectName("");
      setCreateFormOpen(false);
      if (connectOnCreate) {
        setConnectPath(project.name);
        setConnectOnCreate(false);
      }
      onCreated(project);
    } catch (failure) {
      setError(
        failure instanceof ChatApiError && failure.message
          ? failure.message
          : t("project.errors.createFailed"),
      );
    } finally {
      setCreatingProject(false);
    }
  }, [blocked, newProjectName, t, addProject, connectOnCreate, onCreated]);

  return {
    error,
    selectorProps: {
      createFormOpen,
      setCreateFormOpen,
      newProjectName,
      setNewProjectName,
      creatingProject,
      connectOnCreate,
      setConnectOnCreate,
      onCreateProject: () => void onCreateProject(),
    },
    connectDialog: connectPath ? (
      <SourceConnect projectPath={connectPath} open onClose={() => setConnectPath(null)} />
    ) : null,
  };
}
