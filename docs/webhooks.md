# Room webhooks

A room webhook lets your own server post messages into one Draft channel. It can only post: it cannot read messages or anything else in Draft.

## Create one

Use any of these. Each shows the secret once.

- **App:** Settings → Webhooks. You can also copy a prompt that tells your coding agent how to connect your server.
- **Agent:** ask it to make a webhook. See [MCP: Room webhooks](./mcp.md#room-webhooks).
- **CLI:** `draft webhooks create --room <channel id> --name <name>`. See [CLI: Webhooks](./cli.md#webhooks).

The name is shown as the author of its messages. To replace a secret, create a new webhook, update your server, then revoke the old one.

## Post a message

```sh
curl -X POST "$DRAFT_WEBHOOK_URL" \
  -H "Authorization: Bearer $DRAFT_WEBHOOK_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"text": "The analysis is ready."}'
```

Keep the secret in your server's environment. Never commit or log it.

| Field | Required | Meaning |
|---|---|---|
| `text` | Yes | Markdown, up to 20,000 characters. |
| `id` | No | A UUID for this message. Send the same one on a retry so it posts once. |
| `threadRootId` | No | The `messageId` of a top-level message in the channel, to reply in its thread. |

Success is `201` with `{"ok": true, "messageId": "..."}`.

| Status | Meaning |
|---|---|
| `400` | The body is not valid. |
| `401` | The URL or secret is wrong, or the webhook was revoked. |
| `404` | The thread was not found. |
| `409` | The channel is archived, or the `id` belongs to another message. |
| `429` | More than 30 messages in a minute. Wait for `Retry-After` seconds. |
| `500` | Draft failed. Retry with the same `id`. |

## Self-hosting

The URL is built from `DRAFT_API_BASE_URL`, so your server must be able to reach that address.
