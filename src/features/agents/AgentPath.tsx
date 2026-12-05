import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Target } from "../../../packages/pi-live-chat/protocol";
import { getAgentFile } from "../../shared/api/apiClient";
import type { AgentFileResult } from "../../shared/api/agentFiles";
import styles from "./AgentFiles.module.css";

export type FileScope = { pane: string; target: Target; cwd: string };

export function AgentPath({
  scope,
  path,
  children,
}: {
  scope: FileScope;
  path: string;
  children: (data: AgentFileResult) => ReactNode;
}) {
  const { pane, target, cwd } = scope;
  const result = useQuery({
    queryKey: ["agent-files", pane, target, cwd, path],
    queryFn: ({ signal }) => getAgentFile(pane, target, cwd, path, signal),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (result.isError) {
    return (
      <p className={styles.notice} role="alert">
        {result.error.message}{" "}
        <button
          type="button"
          onClick={() => {
            void result.refetch();
          }}
        >
          Retry
        </button>
      </p>
    );
  }
  if (result.isPending || result.isFetching) {
    return (
      <p className={styles.notice} role="status">
        Loading…
      </p>
    );
  }
  return children(result.data);
}
