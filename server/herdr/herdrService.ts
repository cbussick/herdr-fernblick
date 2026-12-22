import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { SessionCatalog, SavedChatError } from "../pi/sessionCatalog.js";
import type { ChatArtifacts } from "../pi/chatArtifacts.js";
import type { SessionIndex } from "../pi/sessionIndex.js";
import {
  agentSchema,
  savedChatSchema,
  shellTabSchema,
  terminalOutputSchema,
  workspaceSchema,
} from "../../src/shared/api/contracts.js";
import type {
  Agent,
  KeyName,
  TerminalReadSource,
  savedChatsResponseSchema,
} from "../../src/shared/api/contracts.js";
import { getDefaultPiAgentName } from "../../src/shared/agentNaming.js";
import type { HerdrClient } from "./HerdrClient.js";
import { HerdrRequestError } from "./HerdrClient.js";

const extensionJsPath = fileURLToPath(
  new URL("../../packages/pi-live-chat/index.js", import.meta.url),
);
const extensionTsPath = fileURLToPath(
  new URL("../../packages/pi-live-chat/index.ts", import.meta.url),
);
const fernblickExtensionPath = existsSync(extensionJsPath) ? extensionJsPath : extensionTsPath;
// Users who installed the standalone package globally can opt out of explicit loading.
const extensionArgs = () =>
  process.env.FERNBLICK_PI_ISOLATED === "1"
    ? [
        "--no-extensions",
        "--extension",
        fernblickExtensionPath,
        ...(process.env.FERNBLICK_HERDR_EXTENSION
          ? ["--extension", process.env.FERNBLICK_HERDR_EXTENSION]
          : []),
      ]
    : process.env.FERNBLICK_PI_GLOBAL === "1"
      ? []
      : ["--extension", fernblickExtensionPath];
const delay = (milliseconds: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

const tabSchema = z.object({
  label: z.string(),
  tab_id: z.string(),
  workspace_id: z.string(),
});

const sessionSnapshotResultSchema = z.object({
  snapshot: z.object({
    agents: z.array(agentSchema),
    panes: z.array(
      z.object({
        pane_id: z.string(),
        revision: z.number(),
        tab_id: z.string(),
        workspace_id: z.string(),
      }),
    ),
    tabs: z.array(tabSchema),
    workspaces: z.array(workspaceSchema),
  }),
  type: z.literal("session_snapshot"),
});

const agentReadResultSchema = z.object({
  read: terminalOutputSchema,
  type: z.literal("pane_read"),
});

const agentInfoResultSchema = z.object({
  agent: agentSchema,
  type: z.literal("agent_info"),
});

const okResultSchema = z.object({ type: z.literal("ok") });

const tabCreatedResultSchema = z.object({
  root_pane: z.object({ pane_id: z.string(), revision: z.number() }),
  tab: tabSchema,
  type: z.literal("tab_created"),
});

const tabInfoResultSchema = z.object({
  tab: tabSchema,
  type: z.literal("tab_info"),
});

const agentStartedResultSchema = z.object({
  agent: agentSchema,
  type: z.literal("agent_started"),
});

const workspaceCreatedResultSchema = z.object({
  type: z.literal("workspace_created"),
  workspace: workspaceSchema,
});

type TabCreateParams = {
  workspace_id: string;
  focus: false;
  label?: string;
  cwd?: string;
};
type TerminalReadParams = {
  pane_id?: string;
  target?: string;
  format: "text";
  strip_ansi: true;
  source: TerminalReadSource;
  lines?: number;
};

export class HerdrService {
  private readonly resuming = new Map<string, Promise<Agent>>();
  private readonly sessionChanges = new Set<string>();
  private readonly deleting = new Map<
    string,
    Promise<{ sessionId: string | null; boardIds: Array<string> }>
  >();
  private cleanupQueue: Promise<void> = Promise.resolve();
  // Herdr can detect a new Pi process before its session-reporting extension catches up.
  private readonly recentlyResumed = new Map<string, { paneId: string; expires: number }>();

  constructor(
    private readonly client: Pick<HerdrClient, "request">,
    private readonly sessions = new SessionCatalog(),
    private readonly artifacts?: ChatArtifacts,
    private readonly sessionIndex?: SessionIndex,
  ) {}

  async getSavedChats() {
    const snapshot = this.sessionIndex?.snapshot();
    const [chats, dashboard] = await Promise.all([
      snapshot ? Promise.resolve(snapshot.chats) : this.sessions.list(),
      this.getDashboard(),
    ]);
    const result: z.infer<typeof savedChatsResponseSchema> = {
      chats: chats.map((chat) =>
        savedChatSchema.parse({
          ...chat,
          activePaneId: this.findActiveChat(chat.path, dashboard.agents)?.pane_id ?? null,
        }),
      ),
    };
    if (snapshot) {
      result.indexing = snapshot.indexing;
      result.indexError = snapshot.indexError;
    }
    return result;
  }

  async getSession(sessionId: string) {
    // Resolve real files, not the disposable index. Never resume as a side effect of a link.
    const [chats, dashboard] = await Promise.all([this.sessions.list(), this.getDashboard()]);
    // Live agents may use --session files outside the saved-session directory.
    const knownPaths = new Set(chats.map((chat) => resolve(chat.path)));
    for (const agent of dashboard.agents) {
      if (agent.agent !== "pi" || agent.agent_session?.kind !== "path") {
        continue;
      }
      const path = resolve(agent.agent_session.value);
      if (knownPaths.has(path)) {
        continue;
      }
      knownPaths.add(path);
      const active = await this.sessions.readActive(path);
      if (active) {
        chats.push(active);
      }
    }
    const matches = chats.filter((chat) => chat.sessionId === sessionId);
    if (matches.length > 1) {
      throw new SavedChatError(
        409,
        "More than one session file has this ID. Open it from Past sessions instead.",
      );
    }
    const chat = matches[0];
    // A resumed pane exists before Pi reports its session. Use the same bounded
    // startup tracking as the history list so polling does not flash "inactive".
    const activeChat = chat ? this.findActiveChat(chat.path, dashboard.agents) : null;
    const agents = dashboard.agents.filter(
      (agent) =>
        agent.agent === "pi" &&
        (agent === activeChat ||
          (agent.agent_session?.kind === "id" && agent.agent_session.value === sessionId) ||
          (chat &&
            agent.agent_session?.kind === "path" &&
            resolve(agent.agent_session.value) === chat.path)),
    );
    if (agents.length > 1) {
      throw new SavedChatError(409, "This conversation is running in more than one pane.");
    }
    const agent = agents[0] ?? null;
    return {
      agent,
      chat: chat
        ? savedChatSchema.parse({
            ...chat,
            activePaneId: agent?.pane_id ?? null,
          })
        : null,
    };
  }

  private findActiveChat(path: string, agents: Array<Agent>) {
    for (const [key, value] of this.recentlyResumed) {
      if (value.expires <= Date.now()) {
        this.recentlyResumed.delete(key);
      }
    }
    return agents.find(
      (agent) =>
        agent.agent === "pi" &&
        (agent.agent_session?.kind === "path"
          ? resolve(agent.agent_session.value) === path
          : !agent.agent_session && this.recentlyResumed.get(path)?.paneId === agent.pane_id),
    );
  }

  deleteChat(id: string) {
    if (this.resuming.has(id)) {
      return Promise.reject(
        new SavedChatError(409, "This session is being resumed. Try again later."),
      );
    }
    const pending = this.deleting.get(id);
    if (pending) {
      return pending;
    }
    const operation = this.cleanupQueue.then(() => this.deleteSavedChat(id));
    this.cleanupQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    this.deleting.set(id, operation);
    void operation.finally(() => this.deleting.delete(id)).catch(() => {});
    return operation;
  }

  private async deleteSavedChat(id: string) {
    let chat;
    try {
      chat = await this.sessions.get(id);
    } catch (error) {
      if (error instanceof SavedChatError && error.status === 404) {
        const receipt = await this.sessions.deletionReceipt(id);
        if (receipt) {
          this.sessionIndex?.forget(id);
          return receipt;
        }
      }
      throw error;
    }
    const dashboard = await this.getDashboard();
    if (this.findActiveChat(chat.path, dashboard.agents)) {
      throw new SavedChatError(409, "This session is active. Close it before deleting it.");
    }
    if (
      dashboard.agents.some((agent) => agent.agent === "pi" && agent.agent_session?.kind !== "path")
    ) {
      throw new SavedChatError(
        409,
        "Cannot safely delete while a Pi agent has an unreported session. Wait for it to register or close it.",
      );
    }
    const result = await this.sessions.delete(id, async (current) =>
      this.artifacts
        ? this.artifacts.delete(current, await this.sessions.list(true))
        : { sessionId: current.sessionId, boardIds: [] },
    );
    this.sessionIndex?.forget(id);
    return result;
  }

  resumeChat(id: string, workspaceId: string) {
    if (this.deleting.has(id)) {
      return Promise.reject(
        new SavedChatError(409, "This session is being deleted. Refresh the list."),
      );
    }
    const pending = this.resuming.get(id);
    if (pending) {
      return pending;
    }
    const operation = this.resumeSavedChat(id, workspaceId);
    this.resuming.set(id, operation);
    void operation.finally(() => this.resuming.delete(id)).catch(() => {});
    return operation;
  }

  private async resumeSavedChat(id: string, workspaceId: string) {
    const chat = await this.sessions.get(id);
    const dashboard = await this.getDashboard();
    const active = this.findActiveChat(chat.path, dashboard.agents);
    if (active) {
      return { ...active, pi_session_id: chat.sessionId };
    }
    if (!dashboard.workspaces.some((workspace) => workspace.workspace_id === workspaceId)) {
      throw new SavedChatError(404, "Workspace no longer exists. Choose another workspace.");
    }
    const directory = await stat(chat.cwd).catch(() => null);
    if (!directory?.isDirectory()) {
      throw new SavedChatError(
        409,
        "The original project directory is unavailable. Restore it before resuming.",
      );
    }
    const agent = await this.createPiAgent(workspaceId, undefined, chat.title.slice(0, 80), {
      path: chat.path,
      cwd: chat.cwd,
    });
    this.recentlyResumed.set(chat.path, {
      paneId: agent.pane_id,
      expires: Date.now() + 30_000,
    });
    return { ...agent, pi_session_id: chat.sessionId };
  }

  private async withPiSessionId(agent: Agent): Promise<Agent> {
    const session = agent.agent_session;
    const id =
      agent.agent === "pi" && session
        ? session.kind === "id"
          ? session.value
          : await this.sessions.readActiveId(session.value)
        : null;
    return { ...agent, pi_session_id: id ?? undefined };
  }

  async getDashboard() {
    const result = await this.client.request("session.snapshot", {}, sessionSnapshotResultSchema);
    const tabLabels = new Map(result.snapshot.tabs.map((tab) => [tab.tab_id, tab.label]));
    const workspaceLabels = new Map(
      result.snapshot.workspaces.map((workspace) => [workspace.workspace_id, workspace.label]),
    );

    return {
      agents: await Promise.all(
        result.snapshot.agents.map(async (agent) => ({
          ...(await this.withPiSessionId(agent)),
          tab_label: tabLabels.get(agent.tab_id),
          workspace_label: workspaceLabels.get(agent.workspace_id),
        })),
      ),
      workspaces: result.snapshot.workspaces,
      // Include every shell pane, including splits beside agents in the same tab.
      tabs: result.snapshot.tabs.flatMap((tab) =>
        result.snapshot.panes
          .filter(
            (pane) =>
              pane.tab_id === tab.tab_id &&
              !result.snapshot.agents.some((agent) => agent.pane_id === pane.pane_id),
          )
          .map((pane) =>
            shellTabSchema.parse({
              label: tab.label,
              pane_id: pane.pane_id,
              revision: pane.revision,
              tab_id: tab.tab_id,
              workspace_id: tab.workspace_id,
              workspace_label: workspaceLabels.get(tab.workspace_id),
            }),
          ),
      ),
    };
  }

  async createPiAgent(
    workspaceId: string,
    name?: string,
    tabLabel?: string,
    session?: { path: string; cwd: string },
  ) {
    const params: TabCreateParams = { workspace_id: workspaceId, focus: false };
    if (tabLabel) {
      params.label = tabLabel;
    }
    if (session) {
      params.cwd = session.cwd;
    }
    const createdTab = await this.client.request("tab.create", params, tabCreatedResultSchema);
    const agentName = name ?? getDefaultPiAgentName(createdTab.root_pane.pane_id);
    const startParams = {
      name: agentName,
      kind: "pi",
      pane_id: createdTab.root_pane.pane_id,
      timeout_ms: 30_000,
      args: [...(session ? ["--session", session.path] : []), ...extensionArgs()],
    };
    const startedAgent = await (async () => {
      // tab.create can return while shell initialization still owns the foreground.
      // Herdr rejects this before sending input, so only this rejection is safe to
      // retry. Never replay a timeout/disconnect: Pi may already have launched.
      const deadline = Date.now() + 5000;
      while (true) {
        try {
          return await this.client.request("agent.start", startParams, agentStartedResultSchema);
        } catch (error) {
          if (
            !(error instanceof HerdrRequestError) ||
            error.code !== "agent_pane_busy" ||
            Date.now() >= deadline
          ) {
            throw error;
          }
          await delay(100);
        }
      }
    })();

    return this.withPiSessionId({
      ...startedAgent.agent,
      agent: "pi",
      tab_label: createdTab.tab.label,
    });
  }

  async moveWorkspace(workspaceId: string, beforeWorkspaceId: string | null) {
    // Relative placement avoids racing a changing numeric workspace index.
    await this.client.request(
      "workspace.move_block",
      {
        workspace_ids: [workspaceId],
        before_workspace_id: beforeWorkspaceId,
      },
      z.unknown(),
    );
  }

  async createWorkspace(label: string, cwd: string) {
    const result = await this.client.request(
      "workspace.create",
      { label, cwd, focus: false },
      workspaceCreatedResultSchema,
    );
    return result.workspace;
  }

  async createTab(workspaceId: string, label?: string) {
    const params: TabCreateParams = { workspace_id: workspaceId, focus: false };
    if (label) {
      params.label = label;
    }
    const result = await this.client.request("tab.create", params, tabCreatedResultSchema);
    return shellTabSchema.parse({
      label: result.tab.label,
      pane_id: result.root_pane.pane_id,
      revision: result.root_pane.revision,
      tab_id: result.tab.tab_id,
      workspace_id: result.tab.workspace_id,
    });
  }

  async renameAgent(target: string, name: string) {
    await this.client.request("agent.rename", { target, name }, z.unknown());
  }

  async restartPiAgent(target: string, requestShutdown: (agent: Agent) => Promise<void>) {
    return this.changePiSession(target, requestShutdown, true);
  }

  async exitPiAgent(target: string, requestShutdown: (agent: Agent) => Promise<void>) {
    await this.changePiSession(target, requestShutdown, false);
  }

  private async changePiSession(
    target: string,
    requestShutdown: (agent: Agent) => Promise<void>,
    restart: true,
  ): Promise<Agent>;
  private async changePiSession(
    target: string,
    requestShutdown: (agent: Agent) => Promise<void>,
    restart: false,
  ): Promise<void>;
  private async changePiSession(
    target: string,
    requestShutdown: (agent: Agent) => Promise<void>,
    restart: boolean,
  ): Promise<Agent | void> {
    const { agent } = await this.client.request("agent.get", { target }, agentInfoResultSchema);
    if (agent.agent !== "pi" || agent.agent_session?.kind !== "path") {
      throw new HerdrRequestError(
        "unsupported_agent",
        "Only Pi agents with a saved session can be restarted or exited safely",
      );
    }
    if (agent.agent_status !== "idle" && agent.agent_status !== "done") {
      throw new HerdrRequestError(
        "agent_busy",
        "Wait for the agent to finish before restarting or exiting it",
      );
    }

    if (this.sessionChanges.has(agent.pane_id)) {
      throw new HerdrRequestError(
        "agent_busy",
        "A restart or exit is already in progress for this pane",
      );
    }
    this.sessionChanges.add(agent.pane_id);
    try {
      const name = agent.name ?? getDefaultPiAgentName(agent.pane_id);
      // Never type into the terminal: an editor draft would become a user prompt.
      // The live peer validates identity, idle state and editor contents itself.
      await requestShutdown(agent);

      const deadline = Date.now() + 10_000;
      let exited = false;
      while (Date.now() < deadline) {
        await delay(100);
        const dashboard = await this.getDashboard();
        if (!dashboard.agents.some((candidate) => candidate.pane_id === agent.pane_id)) {
          exited = true;
          break;
        }
      }
      if (!exited) {
        throw new HerdrRequestError("shutdown_timeout", "Pi did not exit in time");
      }
      if (!restart) {
        return;
      }

      await delay(150);
      const restarted = await this.client.request(
        "agent.start",
        {
          name,
          kind: "pi",
          pane_id: agent.pane_id,
          timeout_ms: 30_000,
          args: ["--session", agent.agent_session.value, ...extensionArgs()],
        },
        agentStartedResultSchema,
      );
      return restarted.agent;
    } finally {
      this.sessionChanges.delete(agent.pane_id);
    }
  }

  async renameTab(tabId: string, label: string) {
    await this.client.request("tab.rename", { tab_id: tabId, label }, tabInfoResultSchema);
  }

  async closePane(paneId: string) {
    await this.client.request("pane.close", { pane_id: paneId }, okResultSchema);
  }

  async closeTab(tabId: string) {
    await this.client.request("tab.close", { tab_id: tabId }, okResultSchema);
  }

  async readPane(paneId: string, lines: number, source: TerminalReadSource = "visible") {
    if (source === "recent_unwrapped") {
      const dashboard = await this.getDashboard();
      const agent = dashboard.agents.find((candidate) => candidate.pane_id === paneId);
      if (agent) {
        this.requireIdleHistory(agent.agent_status);
      }
    }
    return this.readTerminal("pane.read", { pane_id: paneId }, lines, source);
  }

  private requireIdleHistory(status: string) {
    if (status !== "idle" && status !== "done") {
      throw new HerdrRequestError("agent_busy", "Load history when the agent is idle.");
    }
  }

  private async readTerminal(
    method: "pane.read" | "agent.read",
    target: { pane_id: string } | { target: string },
    lines: number,
    source: TerminalReadSource,
  ) {
    const params: TerminalReadParams = {
      ...target,
      format: "text",
      strip_ansi: true,
      source,
    };
    if (source === "recent_unwrapped") {
      params.lines = lines;
    }
    const result = await this.client.request(method, params, agentReadResultSchema);
    return result.read;
  }

  async sendPaneInput(paneId: string, text: string) {
    await this.client.request(
      "pane.send_input",
      { pane_id: paneId, text, keys: ["enter"] },
      okResultSchema,
    );
  }

  async sendPaneKey(paneId: string, key: KeyName) {
    await this.client.request("pane.send_keys", { pane_id: paneId, keys: [key] }, okResultSchema);
  }

  async hasForegroundProcess(agent: Agent, pid: number) {
    const result = await this.client.request(
      "pane.process_info",
      { pane_id: agent.pane_id },
      z.object({
        type: z.literal("pane_process_info"),
        process_info: z.object({
          pane_id: z.string(),
          foreground_processes: z.array(z.object({ pid: z.number().int().positive() })),
        }),
      }),
    );
    return (
      result.process_info.pane_id === agent.pane_id &&
      result.process_info.foreground_processes.some((process) => process.pid === pid)
    );
  }

  async getAgent(target: string) {
    const { agent } = await this.client.request("agent.get", { target }, agentInfoResultSchema);
    return agent;
  }

  async readAgent(target: string, lines: number, source: TerminalReadSource = "visible") {
    if (source === "recent_unwrapped") {
      const agent = await this.getAgent(target);
      this.requireIdleHistory(agent.agent_status);
      // Pin the history read to the checked pane, even if the agent is renamed.
      return this.readTerminal("pane.read", { pane_id: agent.pane_id }, lines, source);
    }
    return this.readTerminal("agent.read", { target }, lines, source);
  }

  async sendKey(target: string, key: KeyName) {
    await this.client.request("agent.send_keys", { target, keys: [key] }, okResultSchema);
  }
}
