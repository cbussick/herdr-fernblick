import overviewStyles from "./agentOverview.module.css";
import a11yStyles from "../../styles/accessibility.module.css";
import { useCallback, useId, useRef, useState } from "react";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useSidebarDock } from "../../shared/ui/useSidebarDock";
import { SidebarResizeHandle } from "../../shared/ui/SidebarResizeHandle";
import type { Agent, ShellTab, Workspace } from "../../shared/api/contracts";
import { IconButton, SearchField, SegmentedTabs, SpeedDial } from "../../shared/ui";
import { SettingsIcon } from "../../shared/ui/Icons";
import { FlatAgentList, WorkspaceList } from "./AgentOverview";
import { FernblickMark } from "../../shared/ui/FernblickMark";
import { PastChats } from "./PastChats";
import { Snackbar } from "../../shared/ui/Snackbar";
import { ConnectionStatus } from "../../shared/ui/ConnectionStatus";

interface AgentListProps {
  docked?: boolean;
  agents: Array<Agent>;
  connected: boolean;
  onOpenSettings: () => void;
  onCreate: (workspaceId?: string) => void;
  onCreateTab: () => void;
  onCreateWorkspace: () => void;
  onSelect: (agent: Agent) => void;
  onOpenSession?: (sessionId: string) => void;
  navigationKey?: string;
  onResumed: (agent: Agent) => void;
  onSelectTab: (tab: ShellTab) => void;
  selectedPaneId: string | null;
  tabs: Array<ShellTab>;
  workspaces: Array<Workspace>;
}
type OverviewView = "workspaces" | "agents" | "history";
const options = [
  { value: "workspaces", label: "Workspaces" },
  { value: "agents", label: "Agents" },
  { value: "history", label: "Past sessions" },
] as const;

export function AgentList({
  docked = false,
  agents,
  connected,
  onOpenSettings,
  onCreate,
  onCreateTab,
  onCreateWorkspace,
  onSelect,
  onOpenSession,
  navigationKey,
  onResumed,
  onSelectTab,
  selectedPaneId,
  tabs,
  workspaces,
}: AgentListProps) {
  const [view, setView] = useState<OverviewView>("workspaces");
  const [query, setQuery] = useState("");
  const panel = useRef<HTMLElement>(null);
  const dock = useSidebarDock("left", docked, panel);
  const listId = useId();
  const toggleLabel = dock.collapsed
    ? "Expand workspace navigation"
    : "Collapse workspace navigation";
  const header = useRef<HTMLElement>(null);
  function clearSearch() {
    setQuery("");
    header.current?.querySelector("input")?.focus();
  }
  const [removalNotice, setRemovalNotice] = useState(0);
  const dismissNotice = useCallback(() => setRemovalNotice(0), []);
  const actions = [
    {
      id: "agent",
      label: "New Agent",
      description: "Start Pi in a workspace",
      kind: "agent" as const,
      onSelect: () => onCreate(),
    },
    {
      id: "shell",
      label: "New Shell Tab",
      description: "Open a regular terminal",
      kind: "shell" as const,
      onSelect: onCreateTab,
    },
    {
      id: "workspace",
      label: "New Workspace",
      description: "Add another project",
      kind: "workspace" as const,
      onSelect: onCreateWorkspace,
    },
  ].filter((action) => workspaces.length > 0 || action.id === "workspace");
  return (
    <nav
      ref={panel}
      style={{ width: dock.width }}
      data-rail={dock.collapsed || undefined}
      className={overviewStyles["agent-list"]}
      data-testid="agent-list"
      data-ui="agent-list"
      aria-label="Herdr Web overview"
    >
      <header
        ref={header}
        className={overviewStyles["overview-header"]}
        data-testid="overview-header"
      >
        <div className={overviewStyles["overview-header__title"]}>
          <div className={overviewStyles["overview-brand"]}>
            <FernblickMark />
            <h1>
              <span className={a11yStyles["sr-only"]}>Fernblick</span>
              <img
                className={overviewStyles["overview-wordmark"]}
                src="/icons/scout-wordmark.svg"
                width={564}
                height={126}
                alt=""
                aria-hidden="true"
              />
            </h1>
          </div>
          <div className={overviewStyles["overview-actions"]}>
            <ConnectionStatus connected={connected} />
            <IconButton
              type="button"
              label="Open settings"
              aria-haspopup="dialog"
              onClick={onOpenSettings}
            >
              <SettingsIcon />
            </IconButton>
          </div>
        </div>
        <SegmentedTabs
          label="Overview"
          value={view}
          options={options}
          onChange={(next) => {
            setView(next);
            setQuery("");
          }}
        />
        <div className={overviewStyles["search-row"]}>
          <SearchField
            label={
              view === "history"
                ? "Search past sessions"
                : view === "workspaces"
                  ? "Search workspaces"
                  : "Search agents"
            }
            placeholder={
              view === "history"
                ? "Search past sessions"
                : view === "workspaces"
                  ? "Search workspaces"
                  : "Search agents"
            }
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {docked && (
            <button
              className={overviewStyles["dock-toggle"]}
              type="button"
              aria-label={toggleLabel}
              title={toggleLabel}
              aria-controls={listId}
              aria-expanded={!dock.collapsed}
              onClick={dock.toggle}
            >
              {dock.collapsed ? <PanelLeftOpen size={20} /> : <PanelLeftClose size={20} />}
            </button>
          )}
        </div>
      </header>
      <div className={overviewStyles["overview-content"]} id={listId}>
        {view === "history" ? (
          <PastChats
            query={query}
            onOpenSession={onOpenSession}
            navigationKey={navigationKey}
            onClearSearch={clearSearch}
            workspaces={workspaces}
            onResumed={onResumed}
            onRemoved={() => setRemovalNotice((notice) => notice + 1)}
          />
        ) : view === "workspaces" ? (
          <WorkspaceList
            agents={agents}
            tabs={tabs}
            workspaces={workspaces}
            selectedPaneId={selectedPaneId}
            onCreateAgent={onCreate}
            onSelectAgent={onSelect}
            onSelectTab={onSelectTab}
            query={query}
            onClearSearch={clearSearch}
          />
        ) : (
          <FlatAgentList
            agents={agents}
            selectedPaneId={selectedPaneId}
            onSelect={onSelect}
            query={query}
            onClearSearch={clearSearch}
          />
        )}
      </div>
      <SpeedDial actions={actions} />
      {dock.resize && (
        <SidebarResizeHandle
          {...dock.resize}
          controls={listId}
          label="Resize workspace navigation"
        />
      )}
      {removalNotice > 0 && (
        <Snackbar key={removalNotice} message="Session removed" onDismiss={dismissNotice} />
      )}
    </nav>
  );
}
