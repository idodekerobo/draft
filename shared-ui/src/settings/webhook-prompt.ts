import type { CreatedRoomWebhook } from "draft-core/rooms";

// Copied from a new webhook, for the coding agent that works on the person's own server.
export const webhookSetupPrompt = ({ channel, url, secret }: CreatedRoomWebhook): string => [
  `Set up my server to post messages into the #${channel} channel in Draft, using an incoming webhook.`,
  "",
  "Background: Draft (https://draftai.us) is the company brain for teams that build with AI. It is a shared workspace where people and their AI agents work from the same context about the company, product and priorities. Its channels are Draft's own team chat, not Slack. An incoming webhook lets a server post into one channel. It can only post: it cannot read messages or anything else in Draft.",
  "",
  `URL: ${url}`,
  `Secret: ${secret}`,
  "",
  "1. Store them as DRAFT_WEBHOOK_URL and DRAFT_WEBHOOK_SECRET in the server's environment. Never commit or log the secret.",
  "2. Find where this code sends messages or results now. If it is not clear which of them belong in Draft, ask me.",
  "3. Send each one as:",
  "   POST $DRAFT_WEBHOOK_URL",
  "   Authorization: Bearer $DRAFT_WEBHOOK_SECRET",
  "   Content-Type: application/json",
  '   {"text": "...", "id": "<uuid>", "threadRootId": "<optional>"}',
  "   - text: Markdown, up to 20,000 characters.",
  "   - id: a new UUID for each message. Send the same one again on a retry, so nothing posts twice.",
  '   - Success is 201 {"ok": true, "messageId": "..."}. To reply in a thread, send that messageId as threadRootId.',
  "   - Retry on 429 (wait for Retry-After) and 5xx. Do not retry other errors.",
  "4. Send one test message, then tell me what you changed.",
].join("\n");
