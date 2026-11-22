// SPDX-License-Identifier: GPL-3.0-or-later
import { useQuery } from "@tanstack/react-query";
import type { SkillPackage } from "@opendots/contracts";
import { qk } from "./keys.ts";
import type { ListPage } from "./keys.ts";
import { useServices } from "./services.ts";

export function useSkillPackages() {
  const { api } = useServices();
  return useQuery({ queryKey: qk.skillPackages(), queryFn: () => api.get<ListPage<SkillPackage>>("/skills") });
}

export function useSkillPackage(id: string | null) {
  const { api } = useServices();
  return useQuery({ queryKey: qk.skillPackage(id ?? ""), queryFn: () => api.get<SkillPackage>(`/skills/${encodeURIComponent(id ?? "")}`), enabled: !!id });
}
