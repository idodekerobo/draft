import { expect, test } from "bun:test";
import { setupDbIntegrationTest } from "./support";

// Security definer functions skip row-level security, so a signed-in or anonymous key must not reach them.
// Changes nothing: the one function it creates is rolled back.
const { describeWithDatabase, db } = setupDbIntegrationTest("function grants", "function-grants");

const POLICY_HELPERS = ["current_user_org_id", "current_user_person_id", "current_user_team_id"];

const reachable = async (role: "anon" | "authenticated") =>
  (await db()<{ proname: string }[]>`
    select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prosecdef and p.prorettype <> 'trigger'::regtype
      and has_function_privilege(${role}, p.oid, 'execute')
    order by 1
  `).map((row) => row.proname);

describeWithDatabase("function grants", () => {
  test("anon can call no security definer function", async () => {
    expect(await reachable("anon")).toEqual([]);
  });

  test("a signed-in user can call only the helpers that policies use", async () => {
    expect(await reachable("authenticated")).toEqual(POLICY_HELPERS);
  });

  test("a new function starts closed", async () => {
    const rollback = new Error("rollback");
    let grants: unknown;
    await db().begin(async (tx) => {
      await tx`create function public.draft_grant_probe() returns int language sql security definer as 'select 1'`;
      [grants] = await tx`select has_function_privilege('anon', 'public.draft_grant_probe()', 'execute') as anon,
        has_function_privilege('authenticated', 'public.draft_grant_probe()', 'execute') as signed_in,
        has_function_privilege('service_role', 'public.draft_grant_probe()', 'execute') as backend`;
      throw rollback;
    }).catch((error) => { if (error !== rollback) throw error; });
    expect(grants).toEqual({ anon: false, signed_in: false, backend: true });
  });
});
