"use client";

import { useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LabPicker, type LabOption } from "./LabPicker";

export interface ModelProviderView {
  provider: string;
  canEdit: boolean;
  providers: readonly LabOption[];
}

const modelProviderKey = ["model-provider"] as const;

/** Loads the workspace's AI lab and saves a change. Each app supplies how it reaches the backend. */
export function ModelProviderPicker({ load, save }: {
  load: () => Promise<ModelProviderView>;
  save: (provider: string) => Promise<void>;
}) {
  const client = useQueryClient();
  // A caller that passes a new function each render must not make it load again.
  const loadRef = useRef(load);
  loadRef.current = load;
  const { data: view } = useQuery({ queryKey: modelProviderKey, queryFn: () => loadRef.current(), retry: false });
  const choose = useMutation({
    mutationFn: (provider: string) => save(provider),
    // Show the choice at once, and put the earlier lab back if the save fails.
    onMutate: async (provider: string) => {
      await client.cancelQueries({ queryKey: modelProviderKey });
      const previous = client.getQueryData<ModelProviderView>(modelProviderKey);
      if (previous) client.setQueryData<ModelProviderView>(modelProviderKey, { ...previous, provider });
      return { previous };
    },
    onError: (_error, _provider, context) => {
      if (context?.previous) client.setQueryData(modelProviderKey, context.previous);
    },
  });

  // Without the answer there is nothing true to show, and the step works without it.
  if (!view) return null;
  const error = choose.isError ? "Could not save your choice. Try again." : null;
  return <LabPicker labs={view.providers} value={view.provider} canEdit={view.canEdit} saving={choose.isPending} error={error} onChange={(id) => choose.mutate(id)} />;
}
