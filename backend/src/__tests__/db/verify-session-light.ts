// Staging check for the light session view: its fields and approvals, a same-count approval swap, its access checks,
// and that the full view still works. Run: bun --env-file=.env.staging run backend/src/__tests__/db/verify-session-light.ts
import { createClient } from '@supabase/supabase-js';
import { strict as assert } from 'node:assert';
const url=process.env.SUPABASE_URL!;
if (!url.includes('zpmnbwvpasxbgiifbeti')) throw new Error('Staging only');
const db=createClient(url,process.env.SUPABASE_SECRET_KEY!,{auth:{persistSession:false}});
const suffix=crypto.randomUUID();const users:string[]=[];let org:string|undefined;
async function row(table:string, values:Record<string,unknown>) { const r=await db.from(table).insert(values).select().single();if(r.error)throw r.error;return r.data; }
async function user(tag:string) { const c=await db.auth.admin.createUser({email:`light-${tag}-${suffix}@example.test`,email_confirm:true,password:suffix+"-Test1!"});if(c.error)throw c.error;users.push(c.data.user.id);return c.data.user; }
const light=(ws:string,s:string,viewer:string|null,after:number|null=null)=>db.rpc('read_session_light',{p_workspace_id:ws,p_session_id:s,p_viewer_user_id:viewer,p_after:after,p_limit:200});
const append=(s:string,ws:string,events:unknown[])=>db.rpc('append_session_events',{p_session_id:s,p_workspace_id:ws,p_host_id:'light-test',p_events:events});
const ask=(id:string)=>({source_id:'ask-'+id,kind:'permission_request',payload:{requestId:id,tool:'Bash'}});
const answer=(id:string)=>({source_id:'ans-'+id,kind:'permission_resolved',payload:{requestId:id,behavior:'allow'}});
try {
 const owner=await user('owner');const mate=await user('mate');
 org=(await row('organizations',{slug:'light-'+suffix,name:'Session light test'})).id;
 const team=await row('teams',{organization_id:org,slug:'light-'+suffix,name:'Test'});
 const workspace=await row('workspaces',{organization_id:org,team_id:team.id,slug:'light-'+suffix,name:'Test'});
 const other=await row('workspaces',{organization_id:org,team_id:team.id,slug:'light2-'+suffix,name:'Other'});
 const session=await row('sessions',{workspace_id:workspace.id,owner_user_id:owner.id,host_id:'light-test',execution_target:'host',adapter_id:'claude-terminal'});
 const home=await row('sessions',{workspace_id:workspace.id,owner_user_id:owner.id,host_id:'light-test',execution_target:'host',adapter_id:'claude-terminal',is_home:true});

 let r=await append(session.id,workspace.id,[{source_id:'u1',kind:'user_message',payload:{text:'hi'}},ask('a'),{source_id:'t1',kind:'turn_settled',payload:{}}]);assert.ifError(r.error);
 let v=await light(workspace.id,session.id,mate.id);assert.ifError(v.error);
 assert.equal(v.data.page.events.length,3);assert.equal(v.data.snapshot,undefined);
 assert.deepEqual(Object.keys(v.data.light.session).sort(),['harness_version','id','last_event_at','last_failure','last_seq','last_turn_settled_seq','open_approval_count','raw_uploaded_at','status','waking']);
 assert.equal(v.data.light.session.last_seq,3);assert.equal(v.data.light.session.last_turn_settled_seq,3);
 assert.deepEqual(v.data.light.approvals.map((e:any)=>e.payload.requestId),['a']);

 // A same-count swap: one approval resolves and another opens. The light view shows the new one.
 r=await append(session.id,workspace.id,[answer('a'),ask('b')]);assert.ifError(r.error);
 v=await light(workspace.id,session.id,mate.id,3);assert.ifError(v.error);
 assert.deepEqual(v.data.page.events.map((e:any)=>e.seq),[4,5]);
 assert.deepEqual(v.data.light.approvals.map((e:any)=>e.payload.requestId),['b']);

 // Access: wrong workspace and someone else's Home are not found; the owner reads their Home.
 assert.match((await light(other.id,session.id,mate.id)).error!.message,/session_not_found/);
 assert.match((await light(workspace.id,home.id,mate.id)).error!.message,/session_not_found/);
 assert.match((await light(workspace.id,home.id,null)).error!.message,/session_not_found/);
 assert.ifError((await light(workspace.id,home.id,owner.id)).error);

 // Only the service role may call it.
 const anon=createClient(url,process.env.SUPABASE_PUBLISHABLE_KEY!,{auth:{persistSession:false}});
 assert((await anon.rpc('read_session_light',{p_workspace_id:workspace.id,p_session_id:session.id,p_viewer_user_id:owner.id})).error);
 const signIn=await anon.auth.signInWithPassword({email:owner.email!,password:suffix+"-Test1!"});assert.ifError(signIn.error);
 assert((await anon.rpc('read_session_light',{p_workspace_id:workspace.id,p_session_id:session.id,p_viewer_user_id:owner.id})).error);

 // The full view still works and still carries its snapshot.
 const full=await db.rpc('read_session_view',{p_workspace_id:workspace.id,p_session_id:session.id,p_viewer_user_id:mate.id});assert.ifError(full.error);
 assert.equal(full.data.snapshot.session.id,session.id);

 // A /clear successor in the same workspace inserts cleanly (it signals its predecessor).
 await row('sessions',{workspace_id:workspace.id,owner_user_id:owner.id,host_id:'light-test',execution_target:'host',adapter_id:'claude-terminal',previous_session_id:session.id});
 // A failure change, a raw upload and a version change update cleanly (each now signals).
 const u=await db.from('sessions').update({last_failure:{code:'x'},raw_uploaded_at:new Date().toISOString(),harness_version:'9.9.9'}).eq('id',session.id);assert.ifError(u.error);
 console.log('read_session_light checks passed');
} finally {
 if(org)await db.from('organizations').delete().eq('id',org);
 for(const u of users)await db.auth.admin.deleteUser(u);
}
