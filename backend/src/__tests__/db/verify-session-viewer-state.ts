// Staging check for unread sessions: the finished-turn marker, the seen-through cursor and its guards, RLS, and the
// workspace signal payload. Run: bun --env-file=.env.staging run backend/src/__tests__/db/verify-session-viewer-state.ts
import { createClient } from '@supabase/supabase-js';
import { strict as assert } from 'node:assert';
const url=process.env.SUPABASE_URL!;
if (!url.includes('zpmnbwvpasxbgiifbeti')) throw new Error('Staging only');
const db=createClient(url,process.env.SUPABASE_SECRET_KEY!,{auth:{persistSession:false}});
const suffix=crypto.randomUUID();const users:string[]=[];let org:string|undefined;
async function row(table:string, values:Record<string,unknown>) { const r=await db.from(table).insert(values).select().single();if(r.error)throw r.error;return r.data; }
async function user(tag:string) { const c=await db.auth.admin.createUser({email:`seen-${tag}-${suffix}@example.test`,email_confirm:true,password:suffix+"-Test1!"});if(c.error)throw c.error;users.push(c.data.user.id);return c.data.user; }
const seen=(u:string,ws:string,s:string,seq:number)=>db.rpc('mark_session_seen',{p_user_id:u,p_workspace_id:ws,p_session_id:s,p_seq:seq});
const append=(s:string,ws:string,events:unknown[])=>db.rpc('append_session_events',{p_session_id:s,p_workspace_id:ws,p_host_id:'seen-test',p_events:events});
try {
 const owner=await user('owner');const mate=await user('mate');
 org=(await row('organizations',{slug:'seen-'+suffix,name:'Session seen test'})).id;
 const team=await row('teams',{organization_id:org,slug:'seen-'+suffix,name:'Test'});
 const workspace=await row('workspaces',{organization_id:org,team_id:team.id,slug:'seen-'+suffix,name:'Test'});
 const other=await row('workspaces',{organization_id:org,team_id:team.id,slug:'seen2-'+suffix,name:'Other'});
 const session=await row('sessions',{workspace_id:workspace.id,owner_user_id:owner.id,host_id:'seen-test',execution_target:'host',adapter_id:'claude-terminal'});
 const home=await row('sessions',{workspace_id:workspace.id,owner_user_id:owner.id,host_id:'seen-test',execution_target:'host',adapter_id:'claude-terminal',is_home:true});

 // Only turn_settled moves the marker; a user message or tool call does not.
 let r=await append(session.id,workspace.id,[{source_id:'u1',kind:'user_message',payload:{text:'hi'}},{source_id:'a1',kind:'assistant_text',payload:{text:'yo'}}]);assert.ifError(r.error);
 let s=(await db.from('sessions').select('last_seq,last_turn_settled_seq').eq('id',session.id).single()).data!;
 assert.equal(s.last_seq,2);assert.equal(s.last_turn_settled_seq,0);
 r=await append(session.id,workspace.id,[{source_id:'t1',kind:'turn_settled',payload:{}},{source_id:'a2',kind:'assistant_text',payload:{text:'more'}}]);assert.ifError(r.error);
 s=(await db.from('sessions').select('last_seq,last_turn_settled_seq').eq('id',session.id).single()).data!;
 assert.equal(s.last_seq,4);assert.equal(s.last_turn_settled_seq,3);

 // The cursor is capped at the marker, never moves back, and seq 0 records a first open.
 let m=await seen(mate.id,workspace.id,session.id,0);assert.ifError(m.error);assert.equal(m.data,0);
 m=await seen(mate.id,workspace.id,session.id,99);assert.ifError(m.error);assert.equal(m.data,3);
 m=await seen(mate.id,workspace.id,session.id,1);assert.ifError(m.error);assert.equal(m.data,3);
 assert.match((await seen(mate.id,workspace.id,session.id,-1)).error!.message,/invalid_seq/);

 // Wrong workspace, Home and deleted sessions are refused.
 assert.match((await seen(mate.id,other.id,session.id,1)).error!.message,/session_not_found/);
 assert.match((await seen(owner.id,workspace.id,home.id,0)).error!.message,/session_not_found/);

 // The payload names a listed session, and is empty for Home.
 const listed=await db.rpc('listed_session_activity',{p_session_id:session.id});assert.ifError(listed.error);
 assert.deepEqual({id:listed.data.session_id,seq:listed.data.last_seq,settled:listed.data.last_turn_settled_seq},{id:session.id,seq:4,settled:3});
 const hidden=await db.rpc('listed_session_activity',{p_session_id:home.id});assert.ifError(hidden.error);assert.deepEqual(hidden.data,{});

 // RLS: a person reads only their own rows.
 const anon=createClient(url,process.env.SUPABASE_PUBLISHABLE_KEY!,{auth:{persistSession:false}});
 const signIn=await anon.auth.signInWithPassword({email:owner.email!,password:suffix+"-Test1!"});assert.ifError(signIn.error);
 const mine=await anon.from('session_viewer_state').select('user_id');assert.ifError(mine.error);
 assert(mine.data!.every((x:any)=>x.user_id===owner.id));

 // Pins are personal. A pin alone leaves seen_through_seq null, keeps the first pin time, and unpin clears it.
 const pin=(u:string,ws:string,sid:string,on:boolean)=>db.rpc('set_session_pinned',{p_user_id:u,p_workspace_id:ws,p_session_id:sid,p_pinned:on});
 const second=await row('sessions',{workspace_id:workspace.id,owner_user_id:owner.id,host_id:'seen-test',execution_target:'host',adapter_id:'claude-terminal'});
 const first=await pin(owner.id,workspace.id,second.id,true);assert.ifError(first.error);assert(first.data);
 const again=await pin(owner.id,workspace.id,second.id,true);assert.ifError(again.error);assert.equal(new Date(again.data).getTime(),new Date(first.data).getTime());
 let state=(await db.from('session_viewer_state').select('seen_through_seq,first_opened_at,pinned_at').eq('user_id',owner.id).eq('session_id',second.id).single()).data!;
 assert.equal(state.seen_through_seq,null);assert.equal(state.first_opened_at,null);assert(state.pinned_at);
 assert.equal((await db.from('session_viewer_state').select('user_id').eq('user_id',mate.id).eq('session_id',second.id)).data!.length,0);
 m=await seen(owner.id,workspace.id,second.id,0);assert.ifError(m.error);
 state=(await db.from('session_viewer_state').select('seen_through_seq,first_opened_at,pinned_at').eq('user_id',owner.id).eq('session_id',second.id).single()).data!;
 assert.equal(state.seen_through_seq,0);assert(state.first_opened_at);assert(state.pinned_at);
 const off=await pin(owner.id,workspace.id,second.id,false);assert.ifError(off.error);assert.equal(off.data,null);
 assert.equal((await db.from('session_viewer_state').select('pinned_at').eq('user_id',owner.id).eq('session_id',second.id).single()).data!.pinned_at,null);
 assert.match((await pin(owner.id,workspace.id,home.id,true)).error!.message,/session_not_found/);
 assert.match((await pin(owner.id,other.id,second.id,true)).error!.message,/session_not_found/);

 // A mark leaves the cursor alone, and any later "seen" call clears it.
 const mark=(u:string,ws:string,sid:string)=>db.rpc('mark_session_unread',{p_user_id:u,p_workspace_id:ws,p_session_id:sid});
 const flag=async()=>(await db.from('session_viewer_state').select('seen_through_seq,marked_unread').eq('user_id',mate.id).eq('session_id',session.id).single()).data!;
 assert.ifError((await mark(mate.id,workspace.id,session.id)).error);
 assert.deepEqual(await flag(),{seen_through_seq:3,marked_unread:true});
 assert.ifError((await seen(mate.id,workspace.id,session.id,0)).error);
 assert.deepEqual(await flag(),{seen_through_seq:3,marked_unread:false});
 assert.match((await mark(owner.id,workspace.id,home.id)).error!.message,/session_not_found/);
 assert.match((await mark(mate.id,other.id,session.id)).error!.message,/session_not_found/);

 await db.from('sessions').update({deleted_at:new Date().toISOString()}).eq('id',session.id);
 assert.match((await seen(mate.id,workspace.id,session.id,3)).error!.message,/session_not_found/);
 console.log('session_viewer_state checks passed');
} finally {
 if(org)await db.from('organizations').delete().eq('id',org);
 for(const u of users)await db.auth.admin.deleteUser(u);
}
