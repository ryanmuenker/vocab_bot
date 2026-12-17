# Cloudflare Worker vocabulary companion

An event-driven deployment of the same vocabulary companion that runs under the
Hermes gateway: a Telegram webhook, a `VocabularyCompanion` Durable Object
holding the SQLite study state, and a cron alarm that acts as the review ticker.

It implements the production **v5 model**: embedded FSRS-6 scheduling, one
forward and up to three diverse reverse cards per entry, `/review`'s 10-card
per-local-day introduction quota favoring untouched words,
breadth-first reverse introductions, unseen-only directional tests, sibling burial, repeatable tail retries,
literal, model-screened images for newly saved visual vocabulary, and `/review`,
`/test forward|reverse`, `/endstudy`, `/pause`, `/unpause`, and `/replay`. Every definition
remains stored; startup and snapshot import remove only surplus reverse cards
that have never been queued or reviewed.

The Worker implementation under `worker/src/` is the production source of truth. User-visible fixes must land here first and be covered under `worker/test/`. Python is secondary migration/reference code; update it only when snapshot compatibility, offline tooling, or deliberately maintained parity requires it.

## Reverse definition introduction

The three diverse reverse definitions are retained, but introduced breadth-first:
eligible words with no introduced reverse definition come before words with one,
which come before words with two. Creation order breaks ties. This decides which
cards daily review's unseen sibling lane and `/test reverse` select. Daily review
then presents its selected cards in shuffled order, reshuffling at rollover or
resume while keeping any in-flight question first, so queue position never hints
at a meaning.

An additional reverse definition waits at least seven local-calendar days after
the previous definition's admission or first review, whichever was later.
Repeated reviews and retries do not restart this gap or count as extra senses.
Already queued work and in-flight prompts remain committed; existing due reviews
and FSRS intervals are not deferred or rewritten.

Daily review still admits at most ten unseen entries per local day, preferring
seven untouched words and three unseen cards from previously practiced words.
Either lane borrows unused capacity from the other. Explicit directional tests
bypass this daily quota but still require five eligible distinct words; reverse
tests respect the introduction gap. Forward tests are unchanged.

## Studying in Telegram

Tap **Hint** for an example or **Show answer** to reveal the answer and count
it as Again. Reverse hints mask the word in the selected sense's example or
give the part of speech when the example can't be masked. After a correct
answer, choose **Hard**, **Good**, or **Easy**. Partial answers offer **Again**
or **Hard**. You can still type these replies. Buttons are specific to the
message: a late or repeated tap cannot answer the next question.

Stop between cards by leaving the next question unanswered. Send `/review`
to resume; newly due cards can join the queue. Use `/pause` before looking
up words during a review.

When configuring Telegram's `setWebhook`, include both `message` and
`callback_query` in `allowed_updates`. Omitting the field keeps the previous
subscription, which may exclude buttons.

## Delivery safety

A Worker sees Telegram's HTTP response inline, so it needs no receipt hook. The
safety property is the same as the Hermes path:

1. the prompt is persisted `prepared` before anything is sent;
2. it is promoted to `delivered` — and only then answerable — after every chunk
   lands, recording the message IDs and a fingerprint of the text actually sent;
3. a failed send records a `failed` attempt and leaves the prompt `prepared`, so
   it stays retryable and can never consume the next message you type.

If Telegram accepts the last chunk but saving the receipt fails, the Worker
retries the receipt without resending the question. Telegram rate limits on
either text or photos delay further sends; a throttled photo is skipped.

Newly saved entries may receive one separate image after the complete definition
text. Images are only for noun senses naming identifiable physical, tangible
referents: objects, plants, animals, buildings, materials, and physical places.
Generic relations such as “constituent” are not eligible merely because a bicycle
part can illustrate them. Adjectives, verbs, qualities, actions, events, processes,
people/social roles, pure hues, and visual techniques remain text-only. Physical
pigment and actual artwork can qualify as material or object senses. No metaphors,
mnemonic objects, symbolic scenes, or arbitrary physical examples are substituted.
Unrelated senses do not veto a clearly selected eligible noun sense. Medical/
anatomical, sexual, gore, injury, and medical-procedure imagery remains excluded.
These restrictions apply only to optional image metadata, not dictionary coverage.
Valid words still receive their full nonempty sense list, including neutral
definitions of abstract, derogatory, sexual, and medical meanings, with
`visual: null` when no image is eligible. Empty definition lists remain invalid.

The Worker searches Commons and [Openverse](https://api.openverse.org/v1/) together,
including independent collections such as Flickr. It first searches a concise
literal phrase (which may use a common or scientific name), then the entry itself
if no candidate is approved. Each source returns at most eight candidates; up to
eight distinct candidates per round are interleaved for comparison by the
configured OpenCode model using their actual images, not just keyword matches.
The judge favors the visible defining feature and useful context—for example, a
rotunda's round room geometry rather than a cropped ceiling—and may reject all.
This adds up to two image-selection model calls per uncached lookup.

Sources require accepted reusable licenses and complete attribution. Openverse
accepts CC BY, CC BY-SA, CC0, and Public Domain Mark works, excludes flagged mature
content, and serves media through its fixed image proxy. Both sources reject
tiny images and extreme aspect ratios. Metadata screening and model judgment
reduce mismatches but cannot guarantee correctness or eliminate mislabeled-file
risk.

For newly saved entries, image enrichment is optional and at-most-once. The text inbox event completes
before bounded background catalogue searches, image selection, and a Telegram
`sendPhoto` attempt. Lookup/model failure, missing metadata, wrong-sense results,
photo rejection, or a restart silently omits the image. None can retry or alter the definition, card
state, inbox result, or later definition delivery. Already-saved requests never
look up or resend an image.

When an incorrect study answer automatically advances and has a saved image
intent, delivery is ordered as feedback, optional image, then the next question
in a separate message after a short pause. The pause starts after the image
attempt finishes, including any cached-file fallback. Image failure does not
block the next question, which becomes answerable only after its text is sent.
The persisted text cursor prevents a retry or restart from replaying the reveal
or its image. Answers without an image intent keep their existing delivery flow.

Correct and partial answers with a saved image intent follow the same ordering:
feedback, optional image, then a separate “Choose effort” message after the
pause. Effort choices stay below the image and remain deliverable if the image
fails. A rating is accepted once the feedback text is delivered, even while the
image or effort choices are still in flight; the unsent choices are then dropped.

Approved images and Telegram file IDs are persisted and reused after study
answers. Persisted-image delivery revalidates the stored selected sense and
intent against the current policy before using a cached file ID. Existing
stored images are not automatically replaced. The authenticated
`/admin/backfill-images` route uses the same search and selection pipeline for
entries eligible for backfill; it does not send Telegram messages.

For a complete reassessment, `POST /admin/refresh-images` with
`{"afterId":0,"limit":1}` (limit 1–3). Continue from the returned `nextAfterId`
until `done` is true. This visits every entry, including existing images and
incomplete image records, and does not send Telegram messages. Each approved
replacement is committed atomically with its selected sense and attribution;
old Telegram file IDs are cleared. An explicit no-literal-depiction decision
removes the old image. Provider errors or unsuccessful searches leave existing
images untouched and are reported per entry; the cursor still advances so a
failure cannot starve later entries. Preserve an authenticated `/admin/export`
before the pass and compare a fresh export afterward; this operation changes
only image records and image-backfill attempts, not study history or schedules.

To prune images after a policy change without replacing good pictures,
`POST /admin/audit-images` with `{"afterId":0,"limit":1}` (limit 1–10).
Follow `nextAfterId` until `done`. Only existing image records are visited.
The deterministic tangible-noun gate rejects clearly ineligible meanings, then
the model assesses the stored selected sense alone; another physical sense
cannot excuse a picture attached to an abstract meaning. Ineligible images and
cached Telegram file IDs are removed atomically. Eligible pictures stay intact;
provider failures are reported and left untouched. This sends no Telegram messages.

## Telegram commands

`/pause` suspends an active review without exiting it: unfinished cards, Again
retries, completed progress, and any answer awaiting an effort rating remain
intact. Card due times do not change. Vocabulary requests are captured rather
than treated as answers while the session is suspended.

`/unpause` clears the automatic-review deadline and immediately replays the
preserved question or pending rating. An explicit `/review` also resumes study,
even while automatic prompts remain paused. Resumption merges newly due cards
and eligible new vocabulary into the same session, preserving retry history
and refreshing the displayed progress.

While paused, each valid vocabulary request moves the inactivity deadline ten
minutes forward. After ten minutes without one, the pause expires and the next
scheduled tick resumes unfinished work, including before the normal review
hour. `/endstudy` remains the explicit way to exit a session. Directional tests
remain explicit and are not stopped by pausing automatic reviews.

`/replay` re-checks the wrong answers in the latest study session, including
one still in progress. Two kinds are forgiven. A reverse-card answer that is a
typo of the saved entry (letters and digits only, case-folded; 1 edit for 4–7
characters, 2 for 8 or more, none for shorter entries; an adjacent swap is one
edit) counts as Good, and its unanswered retry is withdrawn. If that retry is
the question currently waiting, `/replay` moves on to the next one. Answers
that name a different saved entry are never treated as typos. An answer that is
exactly an effort rating (`again`, `hard`, `good`, `easy`) on any card is
removed from the schedule, and the card's retry is still asked. Each affected
card is rebuilt from its immutable review attempts, so running `/replay` again
changes nothing and reports those fixes as already applied. The reply lists
every fix; when the session is a finished directional test, it ends with the
test results recomputed over the original questions, counting a forgiven typo
as correct and a misdirected rating by the grade of its retry.

## Development commands

```bash
npm test           # vitest against workerd
npm run typecheck  # wrangler types, then tsc --noEmit
npx wrangler dev   # local runtime on :8787
npx wrangler deploy
```

## Configuration

Non-secret values live in `wrangler.jsonc` under `vars`: `OPENCODE_BASE_URL`,
`OPENCODE_MODEL`, `HERMES_TIMEZONE`, and `HERMES_REVIEW_HOUR` (the local hour
before which the ticker stays silent unless an older overdue backlog exists).

Commons and Openverse use public APIs without additional keys. Openverse anonymous
requests are rate-limited; failure leaves Commons available. Requests identify
`HermesVocabularyCompanion/1.0` through `User-Agent` and send only the literal search
phrase, never Telegram chat/user identifiers or inbound message envelopes.
Image selection uses the existing `OPENCODE_API_KEY` and requires the configured
model to support image input through its Responses or chat-completions API.
Selected sense text and candidate images are sent to that model. An unsupported
model or rejected image input results in no image, not an unreviewed fallback.

Secrets, set with `wrangler secret put <NAME>`:

| Secret | Purpose |
|---|---|
| `TELEGRAM_BOT_TOKEN` | outbound sends |
| `TELEGRAM_WEBHOOK_SECRET` | verifies `X-Telegram-Bot-Api-Secret-Token` |
| `TELEGRAM_ALLOWED_CHAT_ID` | the only chat that may drive study state |
| `TELEGRAM_ALLOWED_USER_ID` | the only sender that may drive study state |
| `OPENCODE_API_KEY` | definition and evaluation provider |
| `ADMIN_TOKEN` | enables `/admin/*`; when unset those routes return 404 |

### Local development trap

`wrangler dev` injects only the keys the generated `Env` knows about. A
`.dev.vars` entry that is not part of that surface — `ADMIN_TOKEN` is the one
that matters — is **silently not injected**, so `/admin/*` answers `404` locally
even with the value present in `.dev.vars`. Verified against
workerd@1.20260721.1: `TELEGRAM_BOT_TOKEN` loads, `ADMIN_TOKEN` does not.

Consequence: the snapshot import below cannot be rehearsed with `wrangler dev`
as configured. Rehearse it against a preview deployment with the secret set, and
confirm `/admin/summary` returns JSON before trusting an import.

The same shape bites in production: forget `wrangler secret put ADMIN_TOKEN` and
the admin surface is not broken, it is absent.

### Authenticated production inspection

`/admin/export` is the full production-history endpoint. Its
`snapshot.reviewAttempts` array includes ratings, evaluator grades, submitted
answers, review timestamps, and the complete before/after FSRS state. Export it
without exposing the admin token:

```bash
curl -sS https://vocab.ryanmuenker.com/admin/export \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -o /tmp/hermes-vocab-export.json
```

Use `/admin/inspector-data` for the bounded recent-per-entry inspector and
`/admin/summary` for counts only. Wrangler can list the `ADMIN_TOKEN` binding,
but Cloudflare does not reveal secret values after they are set. Do not paste
the token into chat or substitute the local SQLite database, an older snapshot,
or Python output for this authenticated production export.

To repair one mis-entered word without a full snapshot replace:

```bash
curl -X POST https://<worker-host>/admin/fix-entry \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"id": 45, "displayText": "Abscond"}'
```

The entry's display and normalized text are replaced with the canonical
normalization of the corrected text; senses, cards, and audit history are
untouched. Unknown ids answer `404`; a normalized-text collision answers `409`.
Canonical normalization folds typographic apostrophes (‘ ’ ʼ) to `'`, so
`It’s` and `it's` are the same entry. Startup rekeys older curly-apostrophe
entries unless their straight-apostrophe twin already exists.

To permanently remove one or more entries by exact normalized text:

```bash
curl -X POST https://<worker-host>/admin/delete-entries \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"displayTexts":["Eglatine","obsolete phrase"]}'
```

The deletion transaction removes the complete aggregate, including cards,
prompts, attempts, and queued work, then advances any unaffected active
session. The inspector exposes the same operation under the selected entry's
**Maintenance** section with a permanent-action confirmation. It submits the
selected `id`, exact `displayText`, and original `dateAdded` so legacy apostrophe
twins can be deleted individually and a stale tab cannot delete a replacement
entry. Refresh the inspector if the selection has changed (409).

## Migrating an existing library

`scripts/export_cloudflare.py` and `scripts/import_cloudflare.py` move a v6
SQLite database in and out of the Worker. Snapshot format 3 includes entries,
senses, cards, sessions, queues, prompts, delivery attempts, drafts, review
history, images and backfill attempts under a shared SHA-256 digest. The
Worker also accepts legacy format 2 snapshots without image data.

```bash
# From the repository root, against a quiesced database.
.venv/bin/python scripts/export_cloudflare.py \
  --database ~/.local/share/hermes-vocab/vocabulary.sqlite3 \
  --output /tmp/vocab-snapshot.json

curl -X POST https://<worker-host>/admin/import \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary @/tmp/vocab-snapshot.json
```

Import accepts up to 32 MiB of JSON and requires an empty library and inbox.
A digest mismatch is rejected before restoration. The restored digest may differ
after upgrading old data or releasing stranded introductions for review. Keep
the original export until you verify the returned counts and restored state.
Stop the Hermes gateway and every cron or ticker process before exporting;
the two deployments
must never run against the same library at once, because each is an independent
scheduling authority.

## Cutover: the Hermes gateway will steal the chat back

Telegram delivers each update to a webhook **or** to long-polling, never both,
so the Worker and the Hermes gateway cannot share one bot. Handing the bot to
the Worker takes more than `setWebhook`, because the Telegram adapter calls
`_delete_webhook_best_effort()` while bootstrapping polling
(`plugins/platforms/telegram/adapter.py`). Every gateway start — including the
automatic launchd start after a reboot — therefore **deletes the Worker's
webhook and silently resumes polling**, and the cutover appears to work right
up until the next restart.

The adapter is enabled purely by a non-empty `TELEGRAM_BOT_TOKEN`, so a durable
cutover is:

1. `hermes cron pause <daily-review-job-id>` — stop the second ticker.
2. `hermes plugins disable vocabulary` — stop the second scheduling authority.
3. Comment out `TELEGRAM_BOT_TOKEN` in `~/.hermes/.env` — stop the webhook theft.
4. `hermes gateway restart`, then export, import, and `setWebhook` with a
   `secret_token` that matches the Worker's `TELEGRAM_WEBHOOK_SECRET`.

Reverting is the same list backwards, and step 3 does most of the work on its
own: restoring the token makes the gateway delete the webhook at startup, which
is exactly the handover in reverse. Export from `/admin/export` first — after
cutover the Durable Object is the source of truth and the local SQLite file is
a stale backup.
