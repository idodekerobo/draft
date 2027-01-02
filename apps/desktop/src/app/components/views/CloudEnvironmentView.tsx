import { CloudEnvironmentSections, createCloudEnvironmentApi, type CloudEnvironmentRequest } from "draft-shared-ui";
import { rpc } from "../../rpc";

const request: CloudEnvironmentRequest = async <T,>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown) => {
  const result = await rpc.request.cloudEnvironmentRequest({ method, path, body });
  if (!result.ok) throw new Error(result.error);
  return result.body as T;
};
const api = createCloudEnvironmentApi(request);

export function CloudEnvironmentView({ onBack }: { onBack: () => void }) {
  return (
    <div className="ui-page connections">
      <nav className="ui-settings__parent" aria-label="Settings pages">
        <button type="button" className="ui-link" onClick={onBack}><span aria-hidden="true">←</span> Settings</button>
      </nav>
      <h1 className="ui-page__title">Cloud environment</h1>
      <CloudEnvironmentSections api={api} />
    </div>
  );
}
