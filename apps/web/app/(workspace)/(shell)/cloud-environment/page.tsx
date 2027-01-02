"use client";

import { CloudEnvironmentSections } from "draft-shared-ui";
import Link from "next/link";
import { useMemo } from "react";
import { cloudEnvironmentApi } from "@/lib/cloud-environment-api";
import { useWorkspace } from "@/lib/workspace";

export default function CloudEnvironmentPage() {
  const { workspaceId } = useWorkspace();
  const api = useMemo(() => cloudEnvironmentApi(workspaceId), [workspaceId]);

  return (
    <div className="ui-page">
      <nav className="ui-settings__parent" aria-label="Settings pages">
        <Link href="/settings" className="ui-link"><span aria-hidden="true">←</span> Settings</Link>
      </nav>
      <h1 className="ui-page__title">Cloud environment</h1>
      <CloudEnvironmentSections api={api} />
    </div>
  );
}
