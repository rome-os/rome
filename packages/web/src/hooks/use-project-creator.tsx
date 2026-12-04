import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SourceConnect } from "@/components/sync/SourceConnect";
import { useChatLocations } from "@/hooks/use-chat-locations";
import { ChatApiError, createProject } from "@/lib/chat-api";
import { DEFAULT_PROJECT_NAME } from "@/lib/chat-constants";
import type { ChatLocations, ProjectOption } from "@/lib/chat-types";

/**
 * Whether the places have loaded with nothing in them to pick: no project but
 * the default one, which is no folder, and no device.
 */
export function nothingToPick(places: ChatLocations | undefined): boolean {
  return (
    places !== undefined &&
    !places.projects.projects.some((project) => project.name !== DEFAULT_PROJECT_NAME) &&
    (places.devices?.length ?? 0) === 0
  );
}

interface ProjectCreatorOptions {
  /** The project selector's menu. Closing it drops a half-typed name. */
  menuOpen: boolean;
  /** Called with a project just created, which the caller then picks. */
  onCreated: (project: ProjectOption) => void;
  /** Ignores Create while the caller cannot change its pick, such as during an upload. */
  blocked?: () => boolean;
  /**
   * Opens the menu on the form, for a guardian with no project to pick yet:
   * creating one is then all the menu offers.
   */
  startOnForm?: boolean;
}

/**
 * The project selector's "Create project" form, the same for every place that
 * picks a project. Spread `selectorProps` on the selector, show `error` as its
 * error, and render `connectDialog`: it opens when the guardian asked to
 * connect a source to the new project.
 */
export function useProjectCreator({
  menuOpen,
  onCreated,
  blocked,
  startOnForm = false,
}: ProjectCreatorOptions) {
  const { t } = useTranslation("chat");
  const { addProject } = useChatLocations(false);
  const [createFormOpen, setCreateFormOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [creatingProject, setCreatingProject] = useState(false);
  const [connectOnCreate, setConnectOnCreate] = useState(false);
  const [connectPath, setConnectPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Read as the menu opens, so places arriving while it is open move nothing.
  const startOnFormRef = useRef(startOnForm);
  startOnFormRef.current = startOnForm;

  useEffect(() => {
    if (menuOpen) {
      if (startOnFormRef.current) setCreateFormOpen(true);
      return;
    }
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
