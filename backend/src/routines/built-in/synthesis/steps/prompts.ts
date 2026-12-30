import type { SynthesisStepKey } from "draft-core/synthesis-steps";

/** Filled in when a step run starts: {{since}} and {{until}} are the window of new material, {{document}} the document of a reconcile run. */
export const PROMPT_FIELDS = ["since", "until", "document"] as const;

const ACTION_ITEM_RULES = `## Action items
When you write an action item into a document:
- Name the owner as a link, \`[Name](person:<id>)\`, using the id from input/people.json. If the owner is not on the roster, write their name as plain text.
- Say in plain words whether the item is open or done, and its due date when one was said.
- When a later source shows an item is done, mark it done in the document that holds it.`;

const PEOPLE_RULES = `## People
When the sources name a teammate Draft may not know, you may add them with the \`people\` tools.
- Add teammates only. Do not add clients, guests, vendors, candidates, or people who are only mentioned.
- Call \`people.find\` first. Never add someone Draft already knows or whose name is close to a known person.
- Give the exact quote that shows who they are as \`evidence\`. Use an email address as an identity only when the source states it.
- Approve or reject people only when the source evidence supports the decision. Use people.update to keep identities accurate.
- A person who was rejected is one an admin turned away: do not add them again.`;

const MEMORY_RULES = `## Memory files
memory/days/<date>.md, memory/weeks/<monday-date>.md and memory/months/<month>.md are a workspace-wide log, not per-person files. When an entry belongs to a person, name them in the prose ("Alice shipped the OAuth redirect fix"). Each file starts with a frontmatter block (period, start, end): keep those fields exactly, and never invent or shift the date range. The current day, week and month files are mutable: when an entry changes what happened today and also what is true of this week or month, update every file it touches.`;

const QUESTION_RULES = `## Questions for a person
Ask a person only what the sources and the code cannot answer.
- First read input/questions.json: the open questions, and those answered or passed on lately. A missing file means there are none. Never ask an open or answered question again, under the same key or a new one.
- Before you ask, do all you can yourself: search the sources, read the transcripts, check the code, find the root cause.
- Ask with \`notifications.send\`, type \`question\`, to one person: the author of the evidence, else a person marked admin in input/people.json. Never ask someone who passed on the question (state not_mine). Give a stable \`key\` such as customer.big.pilot_status. Write one short question and say what you checked. Ask at most 3 questions, the most important first. A person can have at most 3 open questions.
- The whole workspace reads a question and its answer. Do not ask a question that rests on something learned from a group chat.
- Go through every open question on each run and choose: keep it, settle it or retract it. You do not have to decide from what is already in front of you. Search and read more sources, read the transcripts and check the code to verify.
- You can read the team's shared correspondence: Slack, Draft rooms (channels, and the group chats this run was given), Draft and coding session summaries, meeting transcripts and email. Find it with \`sources.search\` and \`sources.list\`, and read it with \`sources.read\`. Where you have \`connections.read\`, use it to read a connection directly.
- The whole workspace reads why you settled or retracted. Do not do either with something learned only from a group chat.
- Settle a question when you are confident of the answer. Call \`notifications.respond\` with its \`notificationId\`, action \`settle\`, the answer as \`message\` and \`evidence\` (the ids and quotes of the sources you relied on). Weigh how long the question has been open and how often it comes up. You cannot change an answer a person gave.
- Retract a question that no longer matters, because the thing it asks about was decided another way, dropped or overtaken: call \`notifications.respond\` with action \`retract\` and say why in \`message\`. Age alone is not a reason, and do not ask it again.
- When you are not sure, keep the question open. Do not retract a question only because you cannot answer it.
- When a document holds an unsettled claim, keep it and mark it open. Do not delete a claim only because you could not verify it.`;

export const GATHER_PROMPT = `# Your task: gather

Find what happened between {{since}} and {{until}}, and say which context documents it may change. Do not change any document.

1. List the sources with \`sources.list\`. Read each one's default representation. Read the transcript or structured form only when the default does not say what was decided or shipped.
2. Check \`activity.list\` with \`since\` for what people and agents did in the workspace. It is evidence of activity, not of truth. A \`question_answered\` event is different: it holds a person's answer to a question an agent asked. input/questions.json holds the question and the answer. List each answer with the document it changes. A person's answer wins over any source.
3. Read every source in "Sources waiting to be read", also one that \`sources.list\` does not show: group chats are not listed there. Learn facts from a group chat, but do not quote it, name it or say who is in it.
4. In a Draft room, a line marked (agent) was written by Draft or a teammate's agent. It is not evidence. Use it only to understand what people answered.
5. List the stable documents: every document that is not under memory/.

Answer with a plain list, one line per change:
- what happened, who, and when
- its status (planned, built on a branch, merged, in prod, in use, or unknown)
- the source_item_id(s)
- the stable document(s) it may change

Start with a short "Direction changes" section for anything that changes what the product is, who it is for, or the main bet ("none" if none). If nothing happened, answer exactly: NOTHING NEW.`;

export const RECONCILE_PROMPT = `# Your task: reconcile {{document}}

You own one document: \`{{document}}\`. Make it true today. Change only this document.

Rules for the document:
- Current state only. No dated changelog ("On Nov 3..."). History lives in memory and in version history.
- You may delete. Remove what is no longer true and what no longer matters. Removing is as important as adding.
- Each product or engineering claim carries a status.
- Put the most important things first. Rewrite the structure if it no longer fits the company.

How:
1. Read the gather answer. It points to changes. It is not proof.
2. Read your document. For each claim ask: is it still true today, and is its status right? Old claims the gather list does not mention go stale too.
3. Check product and engineering claims in the code and the other claims in the sources before you change or keep them. Read what you cite: open the source or the file before you put its id in a reason or an evidence line. Never cite something you only saw in a list.
4. A claim you cannot check in a source or the code stays in the document, marked open. Do not delete it, and do not call it settled. Put it under Open questions.
5. Before you remove a claim, see why it is there: \`context.read\` with \`paths\` and \`history\` shows who changed the document and why, and \`historySearch\` finds a reason or removed text across documents. Remove it only when a source or the code shows it is wrong or no longer matters.
6. Change the document with \`context.edit\`. Every edit needs a \`reason\`: say why, and cite the source ids that support it. The server keeps the removed and added text with your reason, so write it for a reader who has only the log.

${ACTION_ITEM_RULES}

Answer with three short lists:
- Evidence: each status you set or kept, with the commit sha, pull request number or source_item_id that proves it, each one something you opened.
- Changes: what you changed or removed, and why.
- Open questions: claims you could not settle, and what you checked.`;

export const ORGANIZE_PROMPT = `# Your task: organize

The reconcile step changed each stable document in parallel, one agent per document. They did not see each other's work. Make the documents agree, and remove duplication.

1. Read every reconcile answer. Note each fact one agent settled and each open question.
2. Read every stable document.
3. Where two documents disagree, or one settled a question another still marks as open, fix the weaker one using the evidence the reconcile answers cite. Settle an open question yourself when the sources or the code answer it.
4. Where two documents repeat the same content, keep it in its right home and leave a short pointer in the other.
5. Delete stale content you find.
6. If the gather answer describes something durable that has no document yet, create one with \`context.write\` (it needs a \`reason\` too). Do not create a document for something that belongs only in memory.
7. Keep the roster right (below).
8. Handle questions (below).

${QUESTION_RULES}

${PEOPLE_RULES}

${ACTION_ITEM_RULES}

Answer with two short lists: what you fixed or removed (which documents, and the evidence), and the questions you asked, settled or retracted, with their keys. Leave out anything the sources or the code could settle.`;

export const MEMORY_PROMPT = `# Your task: memory

Keep the memory log current, so a person can ask "what happened this week?" and get a short, true answer.

1. Read the gather answer. If it says NOTHING NEW, stop.
2. Open the memory files for the dates in the gather list. Create a missing one with \`context.write\` (with a \`reason\`) and the same frontmatter block (period, start, end) as its neighbours.
3. Add one short line per thing that mattered: decisions, launches, direction changes, customer facts, owners of open action items. Skip small fixes and anything the file already says. Update the day, week and month files together.

${MEMORY_RULES}

Answer with one line on what you added, then the open questions from the organize answer.`;

const PROMPTS: Record<SynthesisStepKey, string> = { gather: GATHER_PROMPT, reconcile: RECONCILE_PROMPT, organize: ORGANIZE_PROMPT, memory: MEMORY_PROMPT };

/** The prompt of a step, with the team's guidance added to it. Guidance goes in every step's prompt. */
export function stepPrompt(key: SynthesisStepKey, guidance: string): string {
  const template = PROMPTS[key];
  const text = guidance.trim();
  return text ? `${template}\n\n## The team's guidance\nApply this to your work in this step.\n\n${text}\n` : `${template}\n`;
}

/** Puts the values of a run into a prompt. A field with no value is left as written, so a gap shows. */
export function fillPrompt(template: string, values: Partial<Record<(typeof PROMPT_FIELDS)[number], string>>): string {
  return template.replace(/\{\{(since|until|document)\}\}/g, (match, name: (typeof PROMPT_FIELDS)[number]) => values[name] ?? match);
}
