// SPDX-License-Identifier: GPL-3.0-or-later
import { useQuery } from "@tanstack/react-query";
import type { ModelProfile } from "@opendots/contracts";
import { qk } from "./keys.ts";
import type { ListPage } from "./keys.ts";
import { useServices } from "./services.ts";

export function useModelProfiles() {
  const { api } = useServices();
  return useQuery({ queryKey: qk.modelProfiles(), queryFn: () => api.get<ListPage<ModelProfile>>("/model-profiles") });
}
