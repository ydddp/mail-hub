import { toUtcIso } from './time.js';
import { Hono } from 'hono';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { config } from './config.js';
import { inboxRoutes } from './routes/inbox.js';
import { blockRoutes } from './routes/blocks.js';
import { providerRoutes } from './routes/providers.js';
import { outlookRoutes } from './routes/outlook.js';
import { keyRoutes } from './routes/keys.js';
import { yydsRoutes } from './routes/yyds.js';
import { imapRoutes } from './routes/imap.js';
import { icloudRoutes } from './routes/icloud.js';
import { serviceRoutes } from './routes/services.js';
import { templateProviderRoutes } from './routes/template-providers.js';
import { dispatchRoutes } from './routes/dispatch.js';
import { allRows, DEFAULT_SETTINGS, getDb, getRow, getSetting } from './db.js';
import { hashApiKey, secureCompare } from './crypto.js';
import { requireAdmin, type AdminEnv } from './routes/admin.js';
import { parseInboxEndTimestamp, parseStoredInbox, releaseClosedYydsInbox, releaseInboxResources, type StoredInboxRow } from './inbox-lifecycle.js';
import { checkToken } from './providers/outlook.js';
import {
  CREDENTIAL_COLUMNS, credentialContext, credentialsCurrent, purgeInvalidCredentialAccount,
  updateCredentialAccount, type OutlookCredentialRow,
} from './outlook-credentials.js';
import { reapOrphanedAddresses } from './providers/icloud.js';
import { createLogger } from './logger.js';
import { settingsRoutes } from './routes/settings.js';
import { batchJobRoutes } from './routes/batch-jobs.js';
import { runningBatchJob, runSynchronousBatch, SCHEDULED_OUTLOOK_SCOPE } from './batch-jobs.js';
import { todayDateString } from './utils.js';
import { APP_VERSION } from './version.js';
import { httpStatus, jsonStatus } from './errors.js';
import { loadPublicBundle, registerAssetRoutes, type PublicBundle } from './static-assets.js';
import { loadUserscript, registerUserscriptRoute } from './userscript-route.js';
import { requestLogger } from './request-logger.js';
import { inboundRoutes } from './routes/inbound.js';
import { purgeInboundMessages } from './inbound-mail.js';

const log = createLogger('cleanup');

// Real non-import bodies top out at a few KB (an iCloud cookie blob is ~3 KB, a
// template provider config ~1.4 KB); 1 MiB still fits bulk delete/check lists
// of tens of thousands of selected accounts.
export const REQUEST_BODY_LIMIT_BYTES = 1024 * 1024;
// Account imports are pasted as a single request. A real Outlook line with its
// refresh token is ~520 bytes, so this is roughly 30k accounts per paste.
export const IMPORT_BODY_LIMIT_BYTES = 16 * 1024 * 1024;
const IMPORT_PATHS = new Set(['/api/outlook/import', '/api/yyds/import']);

// Counts the bytes actually received and stops pulling the moment the body
// passes `limit`, resolving null; nothing past the limit is ever buffered.
async function readBodyWithinLimit(body: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
let cleanupRunning = false;
let extRoutes: Hono<AdminEnv> | undefined;
let publicBundle: PublicBundle = { indexHtml: '', assets: new Map() };
let cachedExtensionsJs = '';
/** Built browser assistant (userscript/), served at /userscript/mail-hub.user.js. */
let userscriptSource: string | null = null;

function preloadFiles(): void {
  publicBundle = loadPublicBundle(resolve(__dirname, 'public'));
  // src/ under tsx and dist/ after a build both sit next to userscript/.
  userscriptSource = loadUserscript(resolve(__dirname, '../userscript/mail-hub.user.js'));
  try {
    cachedExtensionsJs = readFileSync(resolve(__dirname, 'public/extensions.js'), 'utf-8');
  } catch {
    // extensions.js not present — optional
  }
}

try {
  const extModule = await import('./routes/extensions.js');
  extRoutes = extModule.extRoutes;
} catch {
  // extensions module not present — optional
}

const LLMS_TXT = `# Mail Hub — Temporary Email Aggregation API
> Version: ${APP_VERSION} | Base URL: https://mail.example.com

Mail Hub is a multi-provider temporary/disposable email aggregation service.
It creates inboxes from multiple email providers, polls for incoming messages,
and extracts verification codes — all through a unified REST API.

All API time-point fields use UTC ISO datetimes with milliseconds and Z.
Daily quotas use UTC days (reset at 00:00 UTC); the SPA displays browser-local time.

## Authentication

All /api/* endpoints require a Bearer token in the Authorization header:
  Authorization: Bearer <your-api-key>

API_SECRET grants administrator access. Regular mk_ keys can use permitted
public endpoints and only their own inboxes. Account pools, provider settings,
key management and template recovery require an admin; regular keys receive 403.
Without API_SECRET, requests are treated as admin (development mode).
This /v1/llms.txt summary is public; reading it grants no API permissions.

## ⚠️ CRITICAL: Two Mandatory Requirements ⚠️

### 1. Always provide the target service domain ("for")
When creating an inbox, you MUST include the "for" field with the target
service's domain name (e.g. "twitter.com", "discord.com"). This is essential
for statistics, management, smart routing, and avoiding blocked domains.
Do NOT omit this field.

### 2. Always report results after use
After you finish using an inbox (whether the email arrived successfully or not),
you MUST call POST /api/inbox/:id/report to report the outcome. This is NOT
optional. The reporting mechanism is the backbone of service quality:

  - It tracks provider reliability (success/failure statistics)
  - It helps the operator identify unreliable providers and domains
  - It prevents Outlook pool accounts and iCloud aliases from being reused for the same service

Failing to report results degrades the service for everyone. ALWAYS report.

## Typical Workflow

1. POST   /api/inbox              → Create a temporary inbox
2. GET    /api/inbox/:id/code     → Wait for & extract verification code (recommended)
   — OR —
   GET    /api/inbox/:id/messages → Poll for raw messages
3. POST   /api/inbox/:id/report   → ⚠️ REPORT the result (MANDATORY!)
4. DELETE /api/inbox/:id          → Close the inbox when done

## Endpoints

### POST /api/inbox
Create a new temporary inbox.

Request body (JSON):
  {
    "for": "twitter.com",      // ⚠️ REQUIRED — target service domain for routing & statistics
    "provider": "mailtm",      // (optional) force a specific provider
    "domain": "example.com",   // (optional) request a specific email domain
    "account": "me@icloud.com", // (optional) which pooled account to draw from (iCloud provider only)
    "alias": true,             // (optional) ask for a sub-address — see "Aliases" below
    "duration": 600,           // (optional) desired lifetime in seconds
    "needPolling": true        // (optional, default true) whether inbox must support polling
  }

Response 201:
  {
    "id": "abc123",
    "address": "random@tmpmail.org",
    "provider": "mailtm",
    "expiresAt": "2025-01-01T01:00:00Z",  // always set; defaults to 24h when neither provider nor "duration" specify one
    "features": { "pollInbox": true, "attachments": false, ... }
  }

⚠️ The "for" field MUST be the target service's domain name (e.g. "twitter.com",
"discord.com", "steam.com"). It is used for:
  - Avoiding domains already blocked by that service
  - Preventing Outlook accounts and iCloud aliases from being reused for the same service
    (unless "alias" is set — see below)
  - Statistics and management tracking by the service operator
Do NOT omit this field. The service operator requires it for management purposes.

#### Aliases ("alias": true)

Asks for a sub-address instead of the plain one. The tag is generated
server-side — do NOT try to supply it. Only providers advertising
"features.alias" honour it (currently Outlook, which returns
account+tag@outlook.com); others ignore it silently, so with auto-dispatch you
may still receive a plain address. Always read "address" from the response.

Normally one Outlook account is handed to a given "for" service only once.
An aliased request bypasses that limit, so the same account can register at the
same service repeatedly, each time with a fresh address. Two things to know:

  - Many signup forms reject addresses containing "+". This is why the flag is
    opt-in per request rather than always on — use it only for services you
    know accept sub-addressing.
  - An alias is a different address, NOT extra capacity: the inbox still holds
    one pooled account, so repeat registrations are sequential. Close the
    current inbox before creating the next one.

Alias inbox reads require exact To/Cc recipient evidence. Address comparisons
fold ASCII A-Z only; Unicode characters remain distinct. An Outlook inbox whose
address differs from its account stays recipient-scoped, including legacy rows.
An empty stored inbox address returns 404 Message not found.
The account's plain address and admin account-mailbox reads retain whole-mailbox
access.

### GET /api/inboxes
List your inboxes.

Query parameters:
  ?status=active|closed   — filter by status
  ?provider=mailtm        — filter by provider
  ?for=twitter.com        — filter by target service

Response 200:
  { "inboxes": [ { "id", "provider", "address", "target_service", "created_at", "expires_at", "status" }, ... ] }

### GET /api/inbox/:id/messages
Read messages within this inbox's own lifetime and recipient scope. Ownership
and lifetime are checked again after reads. The lower bound is created_at + 1s;
the upper bound is the earlier closed_at or expires_at, exclusive. Closed inbox
history remains readable within these bounds; unknown-ended history is withheld.
Message IDs are opaque: URL-encode and return them unchanged.

Response 200:
  { "messages": [ { "id", "from", "subject", "excerpt", "receivedAt" }, ... ] }

### GET /api/inbox/:id/messages/:mid
Get full message content.

Response 200:
  { "id", "from", "subject", "excerpt", "receivedAt", "text": "...", "html": "..." }

### GET /api/inbox/:id/code
Extract verification codes from the latest email, or bounded Outlook matching. Supports long-polling.

Query parameters:
  ?wait=true       — long-poll until a message arrives (recommended)
  ?selection=matching — Outlook only: scan Inbox/Junk, at most 5 upstream list pages,
                        100 metadata entries before local filtering, and 5 eligible
                        details total per request, including all waiting rounds
  ?timeout=60      — positive integer seconds (default 60; values above 120 clamp; invalid values return 400)
  ?type=numeric    — filter code type (numeric, alphanumeric, link)
  ?since=ISO_TIME  — strictly later messages; full datetime or epoch milliseconds
  ?excludeMessageId=ID — repeat to subtract returned IDs (both selection modes)
                         max 20 supplied values, 2048 UTF-16 code units each, 8192 UTF-8
                         value bytes total; excess returns 400, never truncates

Response 200:
  {
    "codes": [
      { "value": "123456", "type": "numeric", "confidence": 0.95, "context": "verification code" }
    ],
    "email": { "from": "noreply@service.com", "subject": "Your code" },
    "messageId": "message-123",
    "receivedAt": "2025-01-01T00:01:00Z"
  }

Omitting selection keeps latest: extract only from the newest candidate.
matching is Outlook-only and skips candidates without a matching code type.
In matching mode, omit type for all supported types; invalid/empty type is 400.
Read codes[].value, not codes[].code. No eligible result gives codes=[] and
email=null; latest can return a message with codes=[] when no code matches.
Upstream failure is not evidence of an empty mailbox.

This is the recommended endpoint for most use cases — it handles polling,
message retrieval, and code extraction in a single call. For repeated retrieval,
remember returned "messageId" values and append repeated "excludeMessageId" parameters.
This preserves different messages with the same timestamp. "since" remains strictly
newer-than and excludes equal timestamps; use it only when that time bound is wanted.
Exclusions only subtract eligible candidates; they do not fetch details by ID or widen
ownership, recipient, inbox lifetime or provider-window boundaries. No server consumption
state is stored. The Outlook UI keeps returned IDs in page memory per inbox, retains the
current result for copying during Continue retrieval, and requires explicit reset at 20
IDs. Refresh/logout/identity change clears it; closing an inbox clears its IDs. Tabs have
independent sessions. No bodies or credentials enter the ID map or local storage.
Matching returns scan.scope="inbox_and_junk", pages, metadata, checked, complete,
truncated, partial and per-folder completion. Complete covers only the scanned
window, never the whole mailbox. Both folders must finish and all eligible
candidates must be checked. An exhausted request budget stops waiting with
reason="scan_limit" and complete=false. Folder/read errors return controlled
429/502 errors (partial folder failures include scan.partial=true); no summary
fallback can hide a failed detail. Each list page and detail charges the same
shared poll budget. IMAP scan IDs carry UIDVALIDITY; changed generations require
a reload. HTTP scan continuations reject other hosts/paths and redirects.
scan.reason is matched, window_exhausted, scan_limit, timeout, or error (on a
read error response). pages/metadata/checked count list pages, raw metadata and
candidate details. truncated means an unfinished list window; partial means
an interrupted read. Matching email.recipientAddress is the requested inbox
address confirmed by To/Cc, or null when unconfirmed.

### Outlook account mailbox (admin only)

GET /api/outlook/accounts/:email/mailbox
  ?limit=50 — first-page size, 1..100; continuation keeps the same size
  ?pageToken=TOKEN — return the previous nextPageToken for earlier messages
Response: { "email", "limit", "messages": [...], "leases": [...], "nextPageToken" }
GET /api/outlook/accounts/:email/mailbox/:messageId — full message detail

These admin reads cover account history beyond an inbox lease. Lists/details
include recipientMatch (exact/multiple/unknown); recipientAddress is present
only for one confirmed To/Cc or envelope address. leaseId/leaseState classify
arrival time, not recipient ownership: mail to an old alias can arrive during
a newer lease. Equal-time ID sorting does not establish delivery order.

nextPageToken is opaque; null ends history. Repeat a token to replay the same
page, or retry after a read failure. Tokens are bound to account/admin, expire
after 10 minutes, and are lost on restart or eviction (100 states maximum).
Expired tokens, external credential replacement or changed IMAP UIDVALIDITY
require a fresh first page. Normal credential rotation by this read preserves
continuation. Refresh without a token for new mail. IMAP follows UID boundaries
and sorts each page by receive time; times may be nonmonotonic across pages.
Upstream mail moves can cause omissions/duplicates; this is not a snapshot.

### Template account recovery (admin only)

GET  /api/template-providers/:name/recoveries
  Returns { "recoveries": [...] }. Records include id, provider, phase, address,
  createdAt, updatedAt, expiresAt, claimedInboxId, lastStatus, operationActive,
  canRetry and canClaim; never passwords, tokens or configuration snapshots.
  Phases: attempting, upstream_created, auth_pending, ready, claimed,
  outcome_unknown. An unknown creation outcome requires manual inspection.
POST /api/template-providers/:name/recoveries/:id/retry
  No body. Retry only postCreate authentication using the original saved
  config/account; never create another account. Active/unknown operations
  return 409. ready/claimed return as-is. Success: { "recovery": {...} }.
  Authentication can recover after template deletion/change or local expiry;
  it never extends expiry. Upstream HTTP errors retain their status; invalid
  responses or missing credentials return 500, with safe recovery metadata.
POST /api/template-providers/:name/recoveries/:id/claim
  No body. Requires ready, unexpired and a compatible enabled current template.
  Conflicts return 409; expired assets return 410. Assets remain retained.
  Returns { "id", "address", "provider", "expiresAt", "recovery": {...} }.
  The inbox is admin-only and retains the original creation/expiry times.
  Repeated claims return the same retained inbox, without allocating again.

Template tests retain created upstream accounts and recovery records even when
later authentication or mail reading fails. Check retained records before
retrying a failed creation; do not blindly create a replacement account.

### POST /api/inbox/:id/report
⚠️ MANDATORY — Report the outcome of using this inbox.

Request body (JSON):
  {
    "outcome": "success",      // "success" | "fail" | "discard" (or legacy boolean "success")
    "service": "twitter.com"   // target service domain — include if not set via "for" at creation; required for "discard"
  }

Response 200:
  { "ok": true, "action": "stats_updated" }     // on outcome="success" / success=true
  { "ok": true, "action": "discarded", "excluded": true } // on outcome="discard" (Outlook/iCloud exclude account/alias for this service; no domain block)
  { "ok": true, "action": "fail_recorded" }      // on outcome="fail" / success=false, no auto-block triggered
  { "ok": true, "action": "auto_blocked", "blocked": [ { "service": "twitter.com", "domain": "tmpmail.org", "rule": 1 } ] }
    // on outcome="fail" / success=false, auto-block rule triggered (domain banned for that service)

YOU MUST CALL THIS ENDPOINT. Every inbox usage MUST end with a report.
  - outcome="success" (or success=true)  → updates service statistics; Outlook and iCloud record this service
  - outcome="discard"                    → excludes this Outlook account / iCloud alias for this service without triggering domain auto-block
  - reports do not reorder providers; dispatch order is configured by the admin
  - outcome="fail" (or success=false)    → failure logged; if configurable auto-block rules are met, the domain
    is automatically banned for the service (e.g. 3 failures in 24 hours)
  - "service" should be the same domain you passed as "for" when creating the inbox

### DELETE /api/inbox/:id
Close and release the inbox.

Response 200:
  { "ok": true }

### GET /api/providers
List available email providers and their capabilities.

Response 200:
  {
    "providers": [
      {
        "name": "mailtm",
        "displayName": "Mail.tm",
        "type": "api",
        "tier": "free",
        "trustLevel": 3,
        "enabled": true,
        "autoDispatch": true,
        "features": { "customUsername": true, "pollInbox": true, "realtime": false, "attachments": true },
        "rateStatus": { ... }
      },
      ...
    ]
  }

### GET /api/dispatch/preview?for=<service>
Dry run of auto-dispatch: the order a POST /api/inbox without "provider" would
try providers in, and why each one is or is not eligible right now. Pure local
computation — nothing upstream is called, nothing changes. "for" is optional
(omit it to see the global order); needPolling=false keeps providers that
cannot poll.

Response 200:
  {
    "service": "twitter.com",
    "rule": { "source": "service" | "global" | "default", "others": "append" | "exclude" },
    "candidates": [
      { "provider": "outlook", "eligible": true },
      { "provider": "mailtm", "eligible": false, "reason": "cooldown",
        "cooldownReason": "rate-limit", "nextAvailableAt": "2026-10-12T09:15:00.000Z" },
      { "provider": "icloud", "eligible": false, "reason": "manual_only" }
    ]
  }

Skip reasons: unknown_provider (rule names a provider that is not registered
right now, e.g. a disabled template), disabled, manual_only (auto-dispatch off
and not named by this service's rule), no_polling, rate_limited, cooldown.
Blocked-domain filtering happens at create time and is not previewed.

### Dispatch rules (admin only)

  GET    /api/dispatch/rules            — { defaultOrder: [...], rules: [{ service, order, others, updatedAt }] }
  PUT    /api/dispatch/rules/:service   — Body: { "order": ["outlook", "icloud"], "others": "append" | "exclude" }
  DELETE /api/dispatch/rules/:service   — Remove the rule; deleting "*" restores the default order

"*" is the global order. Without one, defaultOrder applies: trustLevel
descending, registration order for ties. Registered providers a rule does not
list are appended in registration order. A service rule's providers come
first; "others": "append" lets the rest follow in global order, "exclude" uses
only the listed ones. A provider named by a service rule takes part even when
its auto-dispatch is off. Every name in "order" must be known: registered,
ever registered, or already in the rule being replaced.

## Error Responses

All errors follow this format:
  { "error": "Human-readable error message" }

Common HTTP status codes:
  400 — Invalid request parameters
  401 — Missing or invalid Bearer token
  403 — Administrator access required
  404 — Inbox not found
  410 — Operation requires an active/unexpired resource; historical reads retain lease bounds
  413 — Request body too large (1 MiB; 16 MiB for admin account imports)
  429 — Rate limit exceeded (includes retryAfter)
  502 — Upstream provider error
  503 — No usable provider/resource for creation, or an upstream failure on other endpoints

## Provider Notes

Mail Hub aggregates multiple upstream email providers. When POST /api/inbox
carries no "provider", the dispatcher walks the dispatch order (see
/api/dispatch/preview) and uses the first provider that is enabled, allowed to
auto-dispatch, not rate-limited or cooling down, and able to create an inbox.
Pool-based providers include Outlook, iCloud, YYDS and IMAP:

Paid providers (tier "paid") have auto-dispatch disabled by default — they are
eligible when explicitly requested via "provider" or named by a service-specific
dispatch rule (the global rule does not override auto-dispatch).
The operator can enable auto-dispatch for any provider through the admin panel.

### Outlook
Uses a pool of pre-imported Microsoft accounts (1:1 assignment per inbox).
Accounts are returned to the pool when the inbox is closed.
If mailbox reading encounters a deterministic OAuth rejection (HTTP 400/401/403 such as invalid_grant), the account is automatically marked token_status = "invalid" so broken accounts are not kept at the head of the pool.
Auto-dispatch: off by default (paid). Use provider: "outlook" to request explicitly.

Admin POST /api/outlook/check and /api/outlook/renew return unknown for stale
credential generations or pending OAuth, without changing current account
state. Token responses are preserved in private append-only history before
validation; this history and its tokens are never returned in check/renew
results, background summaries or OAuth status. Token-endpoint errors use fixed
public messages. Scheduled invalid cleanup also rechecks generation/ownership.

Outlook check and renew return jobId in synchronous responses. Pass
background: true to receive 202 with job.id. Admins can poll GET
/api/batch-jobs/:id and use POST /api/batch-jobs/:id/retry-unknown on a terminal
batch with retryableUnknown > 0. Use the returned job.id for the next round.

### iCloud / Hide My Email

Mints @icloud.com addresses through iCloud+ Hide My Email, so the Apple ID must
have an iCloud+ subscription. An admin configures the Apple ID and authenticates
Hide My Email with either a pasted iCloud cookie blob or the SRP sign-in flow.
The account also needs IMAP credentials, including the app-specific password,
for the mailbox Hide My Email forwards to.

Mail Hub reads mail over IMAP from the operator's own forwarding mailbox and
sorts the shared mailbox by exact recipient. Each inbox therefore sees only
messages addressed to its assigned alias.

Inbox creation claims an address from a pre-minted pool, and a background task
tops the pool up. Addresses return to the pool when an inbox is closed: each
Apple ID has a lifetime cap of 750 Hide My Email addresses, so aliases are
recycled rather than burned. Retiring an address deactivates it at Apple and is
irreversible; use it only for an address that must never be issued again.
Reporting outcome="success" or "discard" records the target service on the alias so that alias is excluded from future allocations for that service (without retiring it at Apple).

When multiple Apple IDs are configured, use the optional "account" field
documented under POST /api/inbox to choose which account's pool to draw from.
Omit it to draw from any usable account.

Auto-dispatch: off by default (paid). Use provider: "icloud" to request explicitly.

#### iCloud Pool Management (admin only)

GET    /api/icloud/accounts                         — List accounts (secrets excluded)
POST   /api/icloud/accounts                         — Add an account with pasted cookies and forwarding-mailbox IMAP credentials
DELETE /api/icloud/accounts/:id                     — Remove an account
POST   /api/icloud/accounts/:id/test                — Test Hide My Email and IMAP access
POST   /api/icloud/accounts/:id/cookies             — Replace an expired pasted cookie blob
POST   /api/icloud/accounts/:id/srp/begin           — Begin or renew an SRP sign-in (body: { "password": "..." })
GET    /api/icloud/srp/:sessionId/phones            — List trusted phones for SMS verification
POST   /api/icloud/srp/:sessionId/sms               — Send an SMS code (body: { "phoneId": 1 })
POST   /api/icloud/accounts/:id/srp/complete        — Complete SRP sign-in (body: { "sessionId": "...", "code": "123456" })
GET    /api/icloud/addresses                        — List the pre-minted address pool
POST   /api/icloud/accounts/:id/generate            — Mint addresses now (body: { "count": 1 }, maximum 5)
POST   /api/icloud/addresses/:hme/retire            — Irreversibly deactivate and retire an address
GET    /api/icloud/addresses/:hme/messages          — Read mail for one address
GET    /api/icloud/addresses/:hme/messages/:uid     — Read one message for that address

### YYDS Mail
Uses a pool of API keys to call the YYDS Mail upstream API.
Supports both fixed domains and wildcard subdomains (pass "subdomain" field).
Each key has a daily quota of 20,000 API calls, managed automatically.
Upstream API documentation: https://maliapi.215.im/v1/llms.txt

#### YYDS-specific inbox creation

To create an inbox via YYDS with a wildcard subdomain:
  POST /api/inbox
  {
    "provider": "yyds",
    "for": "twitter.com",
    "domain": "example.com",
    "subdomain": "team-a"
  }
  → address: "randomuser@team-a.example.com"

If "subdomain" is omitted, a fixed domain address is created.
If "provider" is omitted, the dispatcher may still select YYDS automatically
(it is a free-tier provider and participates in auto-dispatch by default).

#### YYDS Pool Management (admin only)

GET    /api/yyds/stats                  — Pool statistics (total, active, invalid keys)
POST   /api/yyds/import                 — Import API keys (body: { "accounts": "KEY1----name1\\nKEY2----name2" })
GET    /api/yyds/accounts               — List all keys with status, wildcard support, daily usage
DELETE /api/yyds/accounts               — Delete keys (body: { "keys": ["KEY1", "KEY2"] })
POST   /api/yyds/check                  — Validate keys against upstream (body: { "keys": [...] } or empty for all)
PATCH  /api/yyds/accounts/wildcard      — Set wildcard support (body: { "keys": [...], "wildcard": true })

### IMAP / Custom Domain Email

Both Cloudflare Email Worker and traditional IMAP use provider "imap".
Worker domains use the SMTP envelope recipient and read local mail only.
Configure the Worker and Cloudflare catch-all outside Mail Hub before import.

Connect your own domain email via IMAP. One IMAP account with catch-all
enabled serves as a pool resource — the dispatcher invents an address
under your domain for each inbox and sorts the shared mailbox by
recipient, so one mailbox backs many concurrent inboxes.

Claims and To/Cc recipient checks fold ASCII A-Z only and keep Unicode characters
distinct. Missing recipient evidence cannot establish inbox ownership.

Generated local parts are name-shaped rather than a random string
(nathanlambert, lisa.chen, d_watson91, vera.oconnell8); pass "username"
to choose your own. Addresses in use by a live inbox are never reissued.

Prerequisites for root addresses:
  - A domain with catch-all email enabled
  - For traditional delivery only: IMAP credentials for that mailbox

Usage:
  POST /api/inbox { "provider": "imap", "for": "twitter.com", "domain": "example.com" }
  → address: "juliahoffman@example.com"

Root delivery is unchanged by default. For verified SMTP subdomains:
  POST /api/inbox { "provider": "imap", "for": "twitter.com", "subdomainMode": "dictionary" }
Use subdomainMode none (root), dictionary, random or mixed. Only mixed accepts
subdomainRatio (0–1, default 0.5, probability of a dictionary child). Instead of a mode,
use subdomain to request one label, e.g. team-a. Reuse is off by default. Set
subdomainReuse to true to allow it, optionally with subdomainMaxUses (positive integer,
lifetime cap per parent and label). A required child never falls back to root.
The optional domain is the parent. Use provider yyds explicitly for YYDS labels.
Invalid options return 400; unavailable children or exhausted labels return 409.

The "domain" field is optional — if omitted, a random configured domain is picked.
Auto-dispatch: on by default (free). IMAP has trustLevel=10, so it leads the
default dispatch order until the operator saves a different one (it is the
user's own infrastructure).

#### IMAP Pool Management (admin only)

GET    /api/imap/stats                  — Pool statistics (total, active)
GET    /api/imap/worker-setup           — Setup instructions and script (requires authenticated admin)
       Use Domain Mail → Connect Worker to configure Cloudflare manually or preview and approve one zone.
       POST subpaths: /key (one-time secret), /preview (read only), /apply (confirmed changes),
       /probe (test recipient arrival). Do not log request bodies or paste secrets into chat.
GET    /api/imap/accounts               — List delivery modes and inboundConfigured (no secrets)
POST   /api/imap/worker-domains         — Import or migrate 1–500 domains; does not change Cloudflare
       Body: { "domains": ["mydomain.com"], "active": true } (active applies to new domains only)
       Returns: { added, migrated, unchanged }. Worker rows omit IMAP connection fields.
       last_received_at is the latest retained Worker arrival (UTC) or null; not a routing check.
POST   /api/imap/accounts               — Add an IMAP account
       Body: { "host", "port", "user", "password", "domain", "tls" }
GET    /api/imap/accounts/:id           — Get account details
PUT    /api/imap/accounts/:id           — Update account fields; status active/inactive controls issuance
       Send { "delivery": "imap" } alone to restore a saved IMAP account after rerouting mail.
DELETE /api/imap/accounts/:id           — Remove an account
POST   /api/imap/accounts/:id/test      — Test IMAP connection

#### Domain Mail → Subdomains (admin only, API_SECRET required)

Use a separate SMTP gateway. Root MX and Worker/IMAP delivery stay unchanged.
Use HTTPS. Keep tokens out of URLs and logs. Domain actions take the parent domain.
GET    /api/imap/smtp/status    — Gateway heartbeat and per-domain state
POST   /api/imap/smtp/preview   — {domain, token?}; inspect the wildcard MX without writes
POST   /api/imap/smtp/apply     — Repeat preview input with its confirmation after approval.
       Without a Cloudflare token configure the wildcard MX manually. Issuance stays pending.
POST   /api/imap/smtp/verify    — {domain}; send a test email to the returned address within
       15 minutes, then repeat this call. Wait for enabled: true before requesting children.
POST   /api/imap/smtp/disable   — {domain, confirm:true}; stop issuance, keep active leases
POST   /api/imap/smtp/detach    — After disable and last lease: {domain, confirm:true, token?}.
       Only an unchanged MX created by Mail Hub can be removed; that requires a fresh token.
GET    /api/imap/smtp/words     — Shared dictionary and sample labels
POST   /api/imap/smtp/words     — One of {add:["northwind"]}, {word:"northwind", enabled:false}
       or {remove:"northwind"}. Only custom words can be removed.

## Best Practices

1. ALWAYS provide "for" with the target service domain — this is REQUIRED for statistics
2. Prefer GET /api/inbox/:id/code?wait=true over manual polling
3. ALWAYS call POST /api/inbox/:id/report — this is the single most important step
4. DELETE the inbox when you're done to free pool resources
5. Handle 429 by waiting and retrying — the system manages per-provider rate limits automatically
6. Use full domain names for "for" and "service" fields (e.g. "twitter.com", not "twitter")
7. For domain mail: ensure catch-all points to the selected backend and issuance is active
   before relying on it for inbox creation
`;

export function createApp(): Hono<AdminEnv> {
  preloadFiles();
  const app = new Hono<AdminEnv>();
  app.use('*', requestLogger());

  app.onError((err, c) => {
    const status = httpStatus(err);
    if (status !== 500) return c.json({ error: err.message }, jsonStatus(status));
    log.error('unhandled error', { path: c.req.path, error: err });
    return c.json({ error: 'Internal Server Error' }, 500);
  });

  const startedAt = new Date().toISOString();

  app.get('/health', (c) => {
    let dbOk = false;
    try {
      dbOk = getDb().open;
    } catch (e) {
      log.error('health check DB error', { error: e });
    }
    const status = dbOk ? 'ok' : 'degraded';
    return c.json({
      status,
      version: APP_VERSION,
      startedAt,
      uptime: Math.floor(process.uptime()),
      db: dbOk ? 'connected' : 'error',
    }, dbOk ? 200 : 503);
  });

  app.get('/v1/llms.txt', (c) => {
    const proto = c.req.header('x-forwarded-proto') || 'http';
    const host = c.req.header('x-forwarded-host') || c.req.header('host') || 'localhost';
    const baseUrl = `${proto}://${host}`;
    c.header('Content-Type', 'text/plain; charset=utf-8');
    c.header('Cache-Control', 'public, max-age=3600');
    return c.text(LLMS_TXT.replace('https://mail.example.com', baseUrl));
  });

  // The inbound route authenticates before reading this potentially large body.
  // Keep it outside the generic body middleware so an unauthenticated caller
  // cannot make the server buffer an SMTP payload first.
  app.route('/internal', inboundRoutes);

  // Authentication must stay the first /api/* middleware to touch the request
  // body: anything reading it earlier lets anonymous callers make us buffer it.
  app.use('/api/*', async (c, next) => {
    // Microsoft redirects here with a GET (response_mode=query); no other
    // method on this path needs to bypass auth.
    if (c.req.method === 'GET' && c.req.path === '/api/outlook/oauth/callback') {
      c.set('isAdmin', false);
      c.set('apiKey', '');
      return next();
    }
    if (!config.apiSecret) {
      c.set('isAdmin', true);
      c.set('apiKey', '');
      return next();
    }
    const auth = c.req.header('Authorization');
    const token = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) return c.json({ error: 'Unauthorized' }, 401);

    if (secureCompare(token, config.apiSecret)) {
      c.set('isAdmin', true);
      c.set('apiKey', hashApiKey(token));
      return next();
    }

    try {
      const db = getDb();
      const keyHash = hashApiKey(token);
      const today = todayDateString();
      const consumed = getRow<{ key: string }>(db, `
        UPDATE api_keys
        SET
          call_count = call_count + 1,
          daily_calls = CASE
            WHEN daily_reset_at LIKE ? THEN daily_calls + 1
            ELSE 1
          END,
          daily_reset_at = ?,
          last_used_at = datetime('now')
        WHERE key = ?
          AND active = 1
          AND (
            daily_limit IS NULL
            OR (CASE WHEN daily_reset_at LIKE ? THEN daily_calls ELSE 0 END) < daily_limit
          )
        RETURNING key
      `, `${today}%`, today, keyHash, `${today}%`);
      if (consumed) {
        c.set('isAdmin', false);
        c.set('apiKey', keyHash);
        return next();
      }

      const existing = getRow<{ daily_limit: number | null }>(
        db,
        `SELECT daily_limit FROM api_keys WHERE key = ? AND active = 1`,
        keyHash,
      );
      if (existing) {
        if (existing.daily_limit !== null) {
          return c.json({ error: 'Daily quota exceeded' }, 429);
        }
        createLogger('auth').error('failed to consume unlimited API key quota', { key: keyHash });
      }
    } catch (e) {
      createLogger('auth').error('auth middleware error', { error: e });
    }

    return c.json({ error: 'Unauthorized' }, 401);
  });

  // Buffers every /api/* body up front, so route handlers only ever parse bytes
  // that fit the limit, whatever the method or Content-Type.
  app.use('/api/*', async (c, next) => {
    const body = c.req.raw.body;
    if (!body) return next();
    const limit = c.get('isAdmin') && IMPORT_PATHS.has(c.req.path) ? IMPORT_BODY_LIMIT_BYTES : REQUEST_BODY_LIMIT_BYTES;
    // Content-Length only lets an oversized upload fail fast. It can be absent
    // (chunked) or wrong, so the byte count is what enforces the limit.
    const declared = Number(c.req.header('content-length'));
    const bytes = declared > limit ? null : await readBodyWithinLimit(body, limit);
    if (!bytes) return c.json({ error: `Request body exceeds the ${limit}-byte limit` }, 413);
    c.req.raw = new Request(c.req.raw, { body: bytes });
    return next();
  });

  app.use('/api/*', async (c, next) => {
    if (c.req.method === 'POST' || c.req.method === 'PUT' || c.req.method === 'PATCH') {
      const ct = c.req.header('content-type') || '';
      if (ct.includes('json')) {
        const raw = await c.req.text();
        if (raw.length > 0) {
          try {
            const body = JSON.parse(raw);
            if (typeof body !== 'object' || body === null || Array.isArray(body)) {
              return c.json({ error: 'Request body must be a JSON object' }, 400);
            }
          } catch (error) {
            createLogger('request').warn('invalid JSON request body', { path: c.req.path, error: error });
            return c.json({ error: 'Invalid JSON in request body' }, 400);
          }
        }
      }
    }
    return next();
  });

  app.get('/', (c) => {
    return c.html(publicBundle.indexHtml);
  });

  // The page always asks for /extensions.js; when the file is not present it gets an empty
  // script, not a 404 that would show up as an error in the browser console.
  app.get('/extensions.js', (c) => {
    c.header('Content-Type', 'application/javascript; charset=utf-8');
    return c.body(cachedExtensionsJs || '// extensions.js not present\n');
  });

  registerAssetRoutes(app, publicBundle);
  registerUserscriptRoute(app, userscriptSource);

  app.route('/api', inboxRoutes);
  app.route('/api', blockRoutes);
  app.route('/api', providerRoutes);
  app.route('/api', outlookRoutes);
  if (extRoutes) app.route('/api/outlook', extRoutes);
  app.route('/api', keyRoutes);
  app.route('/api', yydsRoutes);
  app.route('/api', imapRoutes);
  app.route('/api', icloudRoutes);
  app.route('/api', serviceRoutes);
  app.route('/api', templateProviderRoutes);
  app.route('/api', dispatchRoutes);
  app.route('/api', settingsRoutes);
  app.route('/api', batchJobRoutes);

  app.get('/api/activity', requireAdmin, (c) => {
    const db = getDb();
    const rows = allRows<{ type: string; text: string; created_at: string }>(
      db,
      `SELECT type, text, created_at FROM activity_log ORDER BY created_at DESC LIMIT 20`,
    );
    const activities = rows.map((r) => ({ type: r.type, text: r.text, time: toUtcIso(r.created_at) }));
    return c.json({ activities });
  });

  return app;
}

function positiveRetentionSetting(key: string, fallback: string): number {
  const value = Number(getSetting(key, fallback));
  return Number.isSafeInteger(value) && value >= 1 ? value : Number(fallback);
}

function historyRetentionSetting(): number | undefined {
  const value = getSetting('retention_history_days', DEFAULT_SETTINGS.retention_history_days);
  // A damaged setting must neither opt in to archiving nor wipe existing history.
  return ['-1', '0', '90', '365'].includes(value) ? Number(value) : undefined;
}

export async function cleanupExpired(): Promise<void> {
  if (cleanupRunning) return;
  cleanupRunning = true;
  try {
    const db = getDb();
    const retentionInboxDays = positiveRetentionSetting('retention_inbox_days', DEFAULT_SETTINGS.retention_inbox_days);

    // 1. Close expired inboxes and release their pool resources immediately,
    //    so Outlook accounts / YYDS slots return to the pool at expiry time
    //    instead of waiting for the history retention purge.
    const closedRows = db.transaction(() => {
      const rows = allRows<StoredInboxRow>(db, `
        UPDATE inboxes SET status = 'closed', closed_at = datetime('now')
        WHERE status = 'active' AND expires_at IS NOT NULL AND datetime(expires_at) < datetime('now')
        RETURNING id, provider, address, auth_data, api_base
      `);
      for (const row of rows) releaseClosedYydsInbox(db, row);
      return rows;
    })();
    for (const row of closedRows) {
      try {
        await releaseInboxResources(parseStoredInbox(row), { deleteExternal: false });
      } catch (e) {
        log.error('failed to release inbox resources', { inboxId: row.id, error: e });
      }
    }
    if (closedRows.length > 0) {
      log.info('closed expired inboxes', { count: closedRows.length });
    }

    // 2. Purge old closed inboxes. Replay ownership-guarded releases to catch
    //    legacy rows closed before release-at-expiry existed.
    const retentionCutoff = Date.now() - retentionInboxDays * 86_400_000;
    let unknownEndCount = 0;
    const rows = allRows<{
      id: string; provider: string; address: string; auth_data: string; api_base: string | null;
      target_service: string | null; created_at: string | null; closed_at: string | null; expires_at: string | null;
    }>(db, `
      SELECT id, provider, address, auth_data, api_base, target_service, created_at, closed_at, expires_at
      FROM inboxes
      WHERE status = 'closed'
    `).filter((row) => {
      const end = parseInboxEndTimestamp(row);
      if (end === undefined) {
        unknownEndCount++;
        return false;
      }
      return end < retentionCutoff;
    });
    for (const row of rows) {
      try {
        await releaseInboxResources(parseStoredInbox(row), { deleteExternal: false });
      } catch (e) {
        log.error('failed to release inbox resources', { error: e });
      }
    }

    let purgedCount = 0;
    if (rows.length > 0) {
      const selectCurrent = db.prepare(`SELECT status, provider, address, target_service, created_at, closed_at, expires_at FROM inboxes WHERE id = ?`);
      const archiveHistory = db.prepare(`INSERT INTO inbox_history
        (inbox_id, provider, address, target_service, created_at, closed_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
      const deleteClosed = db.prepare(`DELETE FROM inboxes
        WHERE id = ? AND status = 'closed' AND provider IS ? AND address IS ? AND target_service IS ?
          AND created_at IS ? AND closed_at IS ? AND expires_at IS ?`);
      db.transaction(() => {
        const archive = historyRetentionSetting();
        const cutoff = Date.now() - positiveRetentionSetting('retention_inbox_days', DEFAULT_SETTINGS.retention_inbox_days) * 86_400_000;
        for (const row of rows) {
          // Resource release awaits provider work. A row changed during that wait
          // must still be closed and past retention when its deletion is claimed.
          const current = selectCurrent.get(row.id) as {
            status: string; provider: string; address: string; target_service: string | null;
            created_at: string | null; closed_at: string | null; expires_at: string | null;
          } | undefined;
          if (!current || current.status !== 'closed') continue;
          // IDs are random in normal operation, but the row identity must not
          // depend on that convention. A delete/reinsert with the same ID
          // during provider cleanup must never be treated as the old row.
          if (current.provider !== row.provider || current.address !== row.address
            || current.target_service !== row.target_service || current.created_at !== row.created_at) continue;
          const end = parseInboxEndTimestamp(current);
          if (end === undefined) {
            unknownEndCount++;
            continue;
          }
          if (end >= cutoff) continue;
          const deleted = deleteClosed.run(row.id, current.provider, current.address, current.target_service,
            current.created_at, current.closed_at, current.expires_at).changes;
          if (deleted && archive) {
            archiveHistory.run(row.id, current.provider, current.address, current.target_service,
              current.created_at, current.closed_at, current.expires_at);
          }
          purgedCount += deleted;
        }
      })();
    }
    if (unknownEndCount > 0) {
      log.warn('retained closed inboxes with unknown end timestamp', { count: unknownEndCount });
    }
    if (purgedCount > 0) {
      log.info('purged expired inboxes', { count: purgedCount });
    }

    // 3. Retention purges + 4. Orphan reaping in a single WAL transaction.
    let reapedOutlook = 0;
    let reapedIcloud = 0;
    let purgedInbound = 0;
    db.transaction(() => {
      const retentionFailLogDays = positiveRetentionSetting('retention_faillog_days', DEFAULT_SETTINGS.retention_faillog_days);
      const retentionActivityDays = positiveRetentionSetting('retention_activity_days', DEFAULT_SETTINGS.retention_activity_days);
      const retentionInboundDays = positiveRetentionSetting('retention_inbound_days', DEFAULT_SETTINGS.retention_inbound_days);
      const retentionHistoryDays = historyRetentionSetting();
      db.prepare(`DELETE FROM fail_log WHERE datetime(reported_at) < datetime('now', ?)`).run(`-${retentionFailLogDays} days`);
      db.prepare(`DELETE FROM activity_log WHERE datetime(created_at) < datetime('now', ?)`).run(`-${retentionActivityDays} days`);
      purgedInbound = purgeInboundMessages(retentionInboundDays);
      if (retentionHistoryDays === 0) {
        db.prepare(`DELETE FROM inbox_history`).run();
      } else if (retentionHistoryDays && retentionHistoryDays > 0) {
        db.prepare(`DELETE FROM inbox_history WHERE archived_at < datetime('now', ?)`)
          .run(`-${retentionHistoryDays} days`);
      }
      // A surviving lease stays quarantined even after its overlapping peer is gone.
      db.prepare(`DELETE FROM imap_ambiguous_leases WHERE NOT EXISTS (
        SELECT 1 FROM inboxes WHERE id = imap_ambiguous_leases.inbox_id
      )`).run();
      // SRP sessions live five minutes; a day of grace keeps failures readable
      // for post-mortem, after which the rows are pure accumulation.
      db.prepare(`DELETE FROM icloud_auth_sessions WHERE datetime(expires_at) < datetime('now', '-1 day')`).run();

      // 4. Free Outlook accounts whose assigned inbox no longer exists (process
      //    crashed between pool claim and inbox insert, or row purged abnormally).
      //    The age floor spares an account claimed moments ago whose inbox row is
      //    about to be written — reaping inside that window hands one account to
      //    two inboxes. NULL assigned_at is a pre-migration claim of unknowable
      //    age, which reaps as before.
      reapedOutlook = db.prepare(
        `UPDATE outlook_accounts SET assigned_inbox_id = NULL, assigned_at = NULL
         WHERE assigned_inbox_id IS NOT NULL
           AND assigned_inbox_id NOT IN (SELECT id FROM inboxes)
           AND (assigned_at IS NULL OR datetime(assigned_at) < datetime('now', '-10 minutes'))`,
      ).run().changes;

      reapedIcloud = reapOrphanedAddresses();
    })();
    if (reapedOutlook > 0) {
      log.info('released orphaned Outlook assignments', { count: reapedOutlook });
    }
    if (reapedIcloud > 0) {
      log.info('released orphaned iCloud addresses', { count: reapedIcloud });
    }
    if (purgedInbound > 0) {
      log.info('purged inbound messages', { count: purgedInbound });
    }

    // 5. Daily Outlook token check. 'unknown' (network/throttle/5xx) must never
    //    flip token_status — the purge below deletes invalid accounts, and an
    //    upstream outage must not wipe the pool.
    const toCheck = allRows<OutlookCredentialRow>(db, `
      SELECT ${CREDENTIAL_COLUMNS} FROM outlook_accounts
      WHERE account_type = 'short'
        AND client_id != ''
        AND refresh_token != ''
        AND (last_checked_at IS NULL OR datetime(last_checked_at) < datetime('now', '-1 day'))
    `);

    if (toCheck.length > 0 && !runningBatchJob('outlook')) {
      const concurrency = Math.max(1, parseInt(getSetting('batch_concurrency', DEFAULT_SETTINGS.batch_concurrency), 10) || 5);
      const purgeEvidence = allRows<OutlookCredentialRow>(db, `SELECT ${CREDENTIAL_COLUMNS} FROM outlook_accounts
        WHERE account_type = 'short' AND token_status = 'invalid' AND assigned_inbox_id IS NULL`)
        .map(row => credentialContext(row, 'scheduled-invalid-purge'));
      let invalidCount = 0;
      let unknownCount = 0;
      await runSynchronousBatch('outlook-check', [SCHEDULED_OUTLOOK_SCOPE], toCheck, concurrency, async (row) => {
        const { email } = row;
        const context = credentialContext(row, 'scheduled-daily-check');
        try {
          if (!credentialsCurrent(context)) { unknownCount++; return { status: 'unknown' }; }
          const { status, apiType } = await checkToken(context);
          let accepted: boolean;
          if (status === 'unknown') {
            accepted = updateCredentialAccount(context, "last_checked_at = datetime('now')");
          } else {
            if (status === 'valid' && apiType) {
              accepted = updateCredentialAccount(context, "token_status = ?, api_type = ?, last_checked_at = datetime('now')", [status, apiType]);
            } else {
              accepted = updateCredentialAccount(context, "token_status = ?, last_checked_at = datetime('now')", [status]);
            }
          }
          if (!accepted || status === 'unknown') unknownCount++;
          else if (status === 'invalid') { invalidCount++; purgeEvidence.push({ ...context }); }
          if (!accepted) return { status: 'unknown' };
          return { status, apiType };
        } catch (e) {
          unknownCount++;
          log.warn('Outlook token check errored, leaving account status untouched', { email });
          return { status: 'unknown' };
        }
      });

      // Earlier invalid rows and this run's accepted verdicts each retain their
      // own evidence. Never adopt a replacement generation during the purge.
      let deleted = 0;
      for (const context of purgeEvidence) deleted += purgeInvalidCredentialAccount(context);
      if (deleted > 0) {
        log.info('purged invalid short-term Outlook accounts', { count: deleted });
      }
      log.info('Outlook token check complete', { checked: toCheck.length, invalid: invalidCount, unknown: unknownCount });
    }
  } catch (e) {
    log.error('cleanup failed', { error: e });
  } finally {
    cleanupRunning = false;
  }
}
