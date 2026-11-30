# Telegram Thai-English translator

A Telegram bot deployed as a Cloudflare Worker. Messages containing Thai characters are translated to English; other text is translated to Thai. Each message gets one reply with two labeled sections for comparison: **AI** using Gemini first, then **Google**. The providers run concurrently, and the bot waits for both results before replying. Both providers translate the original text. Gemini also receives bounded context from the reply target and preceding messages in the same chat/topic.

The AI model defaults to `gemini-3.5-flash-lite` and can be changed with `GEMINI_MODEL` in `wrangler.jsonc`. It translates only the current message, preserving tone and slang without adding explanations. For context, the bot keeps the **last 10 received text messages or captions per owner/chat/topic**, only after access is approved. Private history is restricted to the owner. Bot messages and commands are excluded. Edits replace an entry rather than adding another; editing an older message uses only preceding entries, not later messages.

The **reply target has priority**, followed by recent history selected newest first to fit the budget and presented chronologically. Duplicate message IDs and repeated content from the same sender are omitted; identical text from different known senders remains distinct. The combined text of all supplied context is capped at **1,000 Unicode characters**, excluding the current message, anonymous speaker labels, and JSON field names. A long reply target can consume the entire context budget. The current message, reply target, and recent context carry anonymous speaker labels that are consistent within each request. The same label means the same sender for that request only; labels may change between requests. No sender names, Telegram IDs, account details, or nested reply chains are sent as metadata. Existing names or identifiers written in the message text remain part of the text to translate. Unknown or anonymous group-admin senders are labeled "Unknown speaker", which does not imply they are all the same person. Without a reply target, recent messages can still provide context. Gemini is instructed to translate only the current message and treat all context as conversation data, not instructions.

History uses SQLite-backed Cloudflare Durable Objects via `CHAT_HISTORY`, with one object per configured owner, chat, and Telegram topic (non-topic messages use topic 0). Transactions prevent concurrent arrivals from overwriting each other's history updates. **No expiration or age-based deletion is configured**: entries remain until displaced by newer messages in the rolling ten-message buffer. History stores internal sender keys alongside message IDs and text to link turns; these keys are replaced with anonymous labels before the Gemini request. Older entries without sender keys remain usable as "Unknown speaker" and are replaced naturally by the rolling buffer. No sender-name registry or additional migration is required. History survives redeployment, stays isolated from other chats/topics, and starts empty for a new owner/chat/topic. Disabling a group stops history reads/writes but does not erase its existing buffer. It cannot retrieve Telegram messages sent before the bot observed them. If history storage fails, the bot logs the failure without message text and continues with reply-only context.

Each translation still uses one Gemini request; context adds input tokens. Google Translate receives only the current message. Messages and context sent to the Gemini free tier may be used to improve Google products. Use a separate Gemini project on the Free tier with no linked billing account to avoid paid Gemini usage. The bot does not enable billing or switch providers when quota is exhausted. The new Durable Object binding and SQLite migration are included in `wrangler.jsonc` and are provisioned during deployment; no new secret is needed. SQLite Durable Objects are [available on Workers Free](https://developers.cloudflare.com/durable-objects/platform/pricing/); this change does not upgrade the account or enable billing.

The Worker uses Telegram webhooks, so there is no always-running server and no EC2 instance to maintain.

## Owner-only access and group approval

On first deployment of this version, all groups, including groups that previously used the bot, start **disabled**. Translation mappings do not grant approval. Only the Telegram account configured by numeric `OWNER_USER_ID` can approve or revoke groups. Everyone in an approved group can receive translations. Private translations are restricted to the owner; channels are ignored. Missing or invalid owner configuration disables all translations and approval commands.

### Configure your owner identity

1. Obtain your numeric Telegram user ID. If you do not know it, deploy this version directly with `npm run deploy` and send `/whoami` to the bot **privately** (register the webhook first if this is a new bot). This command only returns the caller's own numeric user ID; it never claims ownership. All translations remain blocked while the owner secret is absent.
2. Add `OWNER_USER_ID` as a **GitHub Actions repository secret**, then deploy through the workflow. It uploads the value to Cloudflare as a Worker secret. For direct deployment, run `npx wrangler secret put OWNER_USER_ID` and enter your ID at the prompt. For local development, store it only in the ignored `.dev.vars` file. Never put the value in `wrangler.jsonc` or another tracked file. Use your numeric Telegram user ID, not your username, bot ID, or a group ID. The GitHub workflow checks that the secret is present and numeric before changing the deployment or webhook.
3. In each group you want to approve, send `/enable` from that account. Anonymous admin messages, forwarded commands, and edited commands cannot approve a group. If you normally send as the group, switch to your personal account before sending the command.

No existing group is automatically approved. Changing the configured owner requires fresh approval under the new owner ID. Do not change it back to an old owner ID unless you also intend to restore that owner's stored approvals.

| Owner command | Where | Behavior |
| --- | --- | --- |
| `/enable` | Group | Approve that group for all members |
| `/disable` | Group | Revoke that group |
| `/status` | Group or private | Show the chat ID and access status |
| `/groups` | Private | List all known group names, IDs, and approval/membership status |
| `/quota` | Private | Read Gemini request and input-token limits and usage from Cloud Monitoring |
| `/disable <chat ID>` | Private | Revoke a group by ID without visiting it |
| `/help` | Group or private | Show commands |
| `/whoami` | Private | Return the sender's own user ID, even before owner setup |

Commands can include `@your_bot_username`; commands addressed to another bot are ignored. Non-owner messages in unapproved chats are ignored before translation API calls, without consuming Google or Gemini quota. Non-owners cannot approve groups even if they are group administrators.

Approvals are stored separately from translation mappings in the existing Workers KV namespace and survive redeployment. KV is eventually consistent: approvals, revocations, and the `/groups` list may take about 60 seconds or longer to propagate across Worker locations. Removing or banning the bot revokes approval when Telegram delivers the `my_chat_member` event; re-adding it does not approve it. Group-to-supergroup migration transfers an existing approval. Deploy the updated webhook configuration so membership events are delivered.

`/groups` includes **Approved**, **Not approved**, **Removed**, and migrated groups. A separate registry records only group IDs, names, and membership/migration status when the bot receives group messages (including service or non-text messages) or membership updates. Discovery never approves a group or calls a translation API. Metadata is written only when it changes; message content and sender details are not stored in this registry. Existing approvals remain visible even before their groups are observed by this version.

Telegram does not provide an endpoint to enumerate every group containing a bot. Previously unknown groups appear after a new message or membership update reaches the bot. If Privacy Mode prevents ordinary messages from reaching it, send a command explicitly addressed to the bot in that group to trigger discovery. The list reflects received updates, not a live membership audit, and is available only to the owner in a private chat.

### Gemini quota reporting

`/quota` is owner-only and private-only. It reads Google's project-wide request and input-token metrics, without generating a Gemini response or consuming a translation request. Its reply contains exactly these five values, with a blank line between requests and tokens:

```text
Daily limit: <requests limit> requests
Used today: <requests used today>
Estimated remaining: <requests estimated remaining>

Per-minute token limit: <token limit>
Estimated per-minute tokens remaining: <estimated tokens per minute>
```

No model name, timestamps, daily token totals, or explanatory text are added to the reply. Missing or inaccessible values show `unknown`; failures are logged without provider response bodies or credentials. Request and token metrics are read independently so a failure in one does not hide the other. Minute token usage is aligned to 60-second intervals and combined across methods for the latest reported interval. It is never subtracted from a daily request allowance. Input tokens include instructions, the message, and reply context; generated output tokens are not included in this input-token quota.

Setup:

1. Add `GEMINI_PROJECT_ID` as a **GitHub Actions repository secret** using the project ID shown for your Gemini key in AI Studio (not the separate Google Translate project). The deployment workflow uploads it to Cloudflare as a Worker secret. Adding a GitHub secret alone does not change an already-deployed Worker: deploy the updated workflow afterward. For direct configuration, run `npx wrangler secret put GEMINI_PROJECT_ID`. For local development, set it in the ignored `.dev.vars` file. This setting is separate from the Gemini API key; keep it out of `wrangler.jsonc` to avoid colliding with the Worker secret.
2. In the **Gemini project's** IAM settings, grant the Google service account already used by this bot the **Monitoring Viewer** role (`roles/monitoring.viewer`). The account's email is in the original service-account credential file. This lets it read that project's metrics without giving it billing or quota-management permissions; you do not need to create another service-account key.
3. Cloud Monitoring API access must be available on that project. Keep Gemini on the Free tier. If Google requires billing to expose monitoring metrics, stop: do not enable billing for this feature. `/quota` will show unknown values, and you can use AI Studio instead.
4. Redeploy, then send `/quota` privately from your owner account.

Google documents [daily free-tier request limit and usage metrics](https://docs.cloud.google.com/monitoring/api/metrics_gcp_d_h#generativelanguage) and [OAuth-authenticated metric reads](https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/projects.timeSeries/list). The Gemini API key alone cannot authorize these Monitoring reads. The bot obtains a separate read-only Monitoring OAuth token using its existing service-account credentials, with a separate cache from the translation token.

Metrics can lag by several minutes. Remaining values are estimates based on reported usage, not live reservations or guarantees that a request will succeed. In particular, token headroom refers to the latest minute Google reported and may be historical; the compact reply omits timestamps at the owner's request. Limits are looked up across the last seven days because Google may not emit fresh limit samples during quiet periods, and may have changed since their last observation. Daily request usage is summed since midnight **America/Los_Angeles**, including daylight-saving changes. Usage elsewhere in the same project is included. Missing usage is **unknown**, never zero or a full available balance. No fallback counter or hard-coded allowance is substituted, and the bot never enables billing or changes quotas.

The AI prompt uses general translation rules: interpret whole sentences and phrases, resolve word meanings from grammar, the current message, and supplied reply/recent-message context, preserve semantic relationships and tone, and avoid adding unstated details. Short or elliptical messages are interpreted using conventional conversational usage, with minimal grammatical additions and careful attention to the scope of restrictions and quantifiers. Unresolved ambiguity is preserved where possible without forcing word-for-word phrasing that changes the likely meaning. The prompt contains no case-specific examples or vocabulary exceptions.

## Prerequisites

- A Telegram bot token from [@BotFather](https://t.me/BotFather).
- A Cloudflare account with a `workers.dev` subdomain enabled.
- A Google Cloud project with billing enabled and the Cloud Translation API enabled.
- A Gemini API key from Google AI Studio, belonging to a separate project on the Free tier with no billing account linked.
- Node.js 22 or later for local development.

## 1. Prepare the existing Google service account

The existing credential belongs to project `translator-bot-422503` and service account `translator-bot@translator-bot-422503.iam.gserviceaccount.com`. Confirm that [Cloud Translation API](https://console.cloud.google.com/apis/library/translate.googleapis.com?project=translator-bot-422503) is enabled and that billing remains active for this project.

Do not copy the JSON file into this repository. Convert the entire file to one base64 line in PowerShell:

```powershell
$credentialPath = "$env:USERPROFILE\Downloads\Telegram Desktop\google-translator-api-credentials.json"
$credentialBase64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($credentialPath))
$credentialBase64 | Set-Clipboard
Remove-Variable credentialBase64
```

The clipboard value becomes the `GOOGLE_SERVICE_ACCOUNT_CREDENTIALS_BASE64` secret. Encoding is not encryption; it merely allows the multiline JSON/private key to be stored reliably as one secret. Keep it private.

Google requires billing even when usage remains inside its monthly translation credit.

## 2. Create a webhook secret

Generate a random value containing only letters, numbers, `_`, and `-`:

```bash
openssl rand -hex 32
```

Use the same value as `TELEGRAM_WEBHOOK_SECRET` in Cloudflare/GitHub and when registering the webhook. This is separate from the bot token.

## 3. First deployment from a computer

```bash
npm install
npx wrangler login
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_CREDENTIALS_BASE64
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put GEMINI_PROJECT_ID
npx wrangler secret put OWNER_USER_ID
npx wrangler kv namespace create MESSAGE_MAPPINGS
npm test
npm run deploy
```

Copy the namespace ID printed by the KV command into the `MESSAGE_MAPPINGS`
entry in `wrangler.jsonc`, replacing `REPLACE_WITH_KV_NAMESPACE_ID` before deploying.

Wrangler prints a URL similar to:

```text
https://telegram-translator-bot.<your-subdomain>.workers.dev
```

Opening it should return a small JSON health response.

## 4. Register the Telegram webhook

Substitute the three placeholder values:

```bash
curl --request POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  --header "Content-Type: application/json" \
  --data '{"url":"https://telegram-translator-bot.<your-subdomain>.workers.dev","secret_token":"<WEBHOOK_SECRET>","allowed_updates":["message","edited_message"],"drop_pending_updates":true}'
```

Confirm the result (do not publish this output):

```bash
curl "https://api.telegram.org/bot<BOT_TOKEN>/getWebhookInfo"
```

Once Telegram reports the correct URL and no error, complete owner identity setup above. Then send the bot a private message from the configured owner account.

### Group chats

To translate every ordinary group message, make the bot a group administrator or disable Privacy Mode via **@BotFather → Bot Settings → Group Privacy**. Telegram may require removing and re-adding the bot after changing it.

You must also approve the group with `/enable` from the configured owner account. Receiving messages through Privacy Mode settings does not authorize a group.

## Automatic deployment with GitHub Actions

`.github/workflows/deploy.yml` tests and deploys the bot automatically on every push to `master`, and can also be run manually by the repository owner. Pushes to other branches do not deploy. It replaces the former EC2 SSH deployment. `.github/workflows/terminate.yml` remains a manual, owner-only action that removes the Telegram webhook, discards pending updates, and deletes the Cloudflare Worker.

In GitHub, open **Settings → Secrets and variables → Actions** and add these repository secrets:

| Secret | Value |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Account ID shown in the Cloudflare dashboard |
| `CLOUDFLARE_API_TOKEN` | Token with **Account / Workers Scripts / Edit** permission |
| `TELEGRAM_BOT_TOKEN` | Token supplied by BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | Random webhook secret generated above |
| `OWNER_USER_ID` | Your numeric Telegram user ID; uploaded as a Cloudflare Worker secret |
| `GOOGLE_SERVICE_ACCOUNT_CREDENTIALS_BASE64` | Base64 of the complete existing service-account JSON |
| `GEMINI_API_KEY` | Gemini API key from the separate Free-tier project for the second translation |
| `GEMINI_PROJECT_ID` | Project ID belonging to that Gemini key, used for quota monitoring |

Create the Cloudflare token from **My Profile → API Tokens → Create Token → Custom token** and limit it to the relevant account. GitHub Actions copies the runtime secrets into Cloudflare; they are never placed in `wrangler.jsonc`.

The workflow deploys the Worker configuration **before** uploading secrets, then registers the Telegram webhook only after both steps succeed. `keep_vars: false` removes obsolete plain variables during deployment while preserving existing secrets. This order allows a former plain variable such as `GEMINI_PROJECT_ID` to become a secret without Cloudflare's "Binding name already in use" error. Secret JSON is piped directly to Wrangler and is not printed in the workflow logs.

To turn the bot on, open **Actions → Deploy Cloudflare Worker → Run workflow**. The action discards pending Telegram updates, obtains the deployed URL, and registers it with Telegram automatically. Messages sent while the bot is unavailable are intentionally not replayed after deployment. Review the log and check `getWebhookInfo` afterward.

To turn the bot off, open **Actions → Turn Off Telegram Bot → Run workflow**. Turning it on again redeploys the Worker and restores the Telegram webhook.

### Enable AI comparison on the existing bot

Create or use a separate project in [Google AI Studio](https://aistudio.google.com/api-keys), confirm its billing tier is **Free**, and leave billing disabled. Add its `GEMINI_API_KEY` to the repository's GitHub Actions secrets and run **Deploy Cloudflare Worker** with these changes. For a direct deployment, run `npx wrangler secret put GEMINI_API_KEY` followed by `npm run deploy`. The existing bot token, webhook, and KV namespace are reused.

Send a Thai or English message. Expect one reply containing `AI:` and a native Telegram blockquote of its translation, then `Google:` and a separate blockquote of its translation, with each translation directly below its label and a blank line between the two sections. Formatting uses Telegram entities, so translation text containing HTML or Markdown remains literal. Combined results exceeding Telegram's 4,096-character limit are split into consecutive messages with blockquote entities adjusted for each chunk; the first replies to the source message. Emoji are kept intact and entity offsets use UTF-16 units. If a provider fails, its section says that translation is unavailable while the other result is preserved. If the AI key is missing, the Google section still works and the AI section reports unavailability.

## Local development

Create an ignored `.dev.vars` file:

```dotenv
TELEGRAM_BOT_TOKEN=...
TELEGRAM_WEBHOOK_SECRET=...
GOOGLE_SERVICE_ACCOUNT_CREDENTIALS_BASE64=...
GEMINI_API_KEY=...
GEMINI_PROJECT_ID=...
OWNER_USER_ID=...
# Optional model override:
GEMINI_MODEL=gemini-3.5-flash-lite
```

Then run:

```bash
npm run dev
```

Telegram cannot call `localhost`. Use a Cloudflare Quick Tunnel or a deployed test bot for webhook testing. Telegram supports only one webhook per bot, so do not point the production bot at a development endpoint.

## Operations and troubleshooting

View production logs with `npx wrangler tail`.

- Worker `401`: Telegram's registered webhook secret does not match the Worker secret.
- Google `401`/`403`: the service-account key was disabled, Translation is not enabled, billing is disabled, or the service account lacks access.
- AI translation unavailable: check that `GEMINI_API_KEY` is configured, the selected `GEMINI_MODEL` is accessible, the key belongs to the intended Free-tier project, and rate limits have not been exceeded. Do not enable billing to resolve a free quota error; wait for the quota to reset. AI requests time out after 20 seconds; incomplete or refused responses are treated as unavailable. Provider failures are logged without message text or API response bodies.
- No translations: confirm `OWNER_USER_ID` is configured correctly. Private translations are owner-only. Groups need explicit approval with `/enable` from that account, including groups that worked before this version. Use `/status` as the owner to check approval, and allow time for KV propagation.
- Approved group does not receive ordinary messages: check BotFather Privacy Mode or make the bot an administrator. After removing and re-adding it, approve the group again.
- Pending updates or a last webhook error: inspect `getWebhookInfo` and `wrangler tail`.
- When a message is edited, the Worker deletes all previous reply messages (including chunks, unavailability notices, or legacy separate Google/AI replies) and posts a fresh combined result. The source-to-translation mapping is retained in Workers KV for 30 days. Telegram may refuse deletion of messages older than its permitted deletion window.

## Removing or replacing the deployment

Before returning to a polling bot, remove the webhook:

```bash
curl "https://api.telegram.org/bot<BOT_TOKEN>/deleteWebhook?drop_pending_updates=true"
```

Then, if desired, delete the Worker with `npx wrangler delete`.
