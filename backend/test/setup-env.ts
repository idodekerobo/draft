// Unit tests import modules that read the backend config at load time.
// Give them inert values so they run without a .env file, and never need a
// real Supabase or GitHub App. Real values (e.g. DB integration runs that
// pass --env-file) are left alone.
const defaults: Record<string, string> = {
  SUPABASE_URL: "https://supabase.test.invalid",
  SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
  SUPABASE_SECRET_KEY: "test-secret-key",
  GITHUB_APP_ID: "1",
  GITHUB_APP_SLUG: "test-app",
  GITHUB_APP_PRIVATE_KEY: "test-private-key",
  GITHUB_APP_WEBHOOK_SECRET: "test-webhook-secret",
};

for (const [name, value] of Object.entries(defaults)) {
  process.env[name] ??= value;
}
