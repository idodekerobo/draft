import AgentSetup from "@/components/AgentSetup";
import WebSignup from "@/components/WebSignup";

export default function StartOptions({ source }: { source: string }) {
  return (
    <div className="start-options">
      <WebSignup source={`web_signup_${source}`} />
      <p className="start-or">or</p>
      <AgentSetup source={source} />
    </div>
  );
}
