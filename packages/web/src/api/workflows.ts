// SPDX-License-Identifier: GPL-3.0-or-later
import { useQuery } from "@tanstack/react-query";
import type { Workflow, WorkflowArtifact } from "@opendots/contracts";
import { qk } from "./keys.ts";
import type { ListPage } from "./keys.ts";
import { useServices } from "./services.ts";

export function useWorkflows(filter: { workOrderId?: string; dotId?: string } = {}) {
  const { api } = useServices();
  return useQuery({ queryKey: qk.workflows(filter), queryFn: () => api.get<ListPage<Workflow>>("/workflows", filter) });
}

export function useWorkflow(id: string | null) {
  const { api } = useServices();
  return useQuery({ queryKey: qk.workflow(id ?? ""), queryFn: () => api.get<Workflow>(`/workflows/${encodeURIComponent(id ?? "")}`), enabled: !!id });
}

export function useWorkflowArtifacts(workflowId: string) {
  const { api } = useServices();
  return useQuery({ queryKey: qk.workflowArtifacts(workflowId), queryFn: () => api.get<ListPage<WorkflowArtifact>>(`/workflows/${encodeURIComponent(workflowId)}/artifacts`) });
}

export function useWorkflowArtifact(id: string, enabled: boolean) {
  const { api } = useServices();
  return useQuery({ queryKey: qk.workflowArtifact(id), queryFn: () => api.get<WorkflowArtifact>(`/workflow-artifacts/${encodeURIComponent(id)}`), enabled, staleTime: Infinity });
}
