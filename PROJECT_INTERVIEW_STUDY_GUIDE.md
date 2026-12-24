# PMC Leela — SDE Intern Project Interview Study Guide

Use this as a learning guide, not a script to memorize. Be ready to explain the
design in your own words, walk through the code, and distinguish implemented
behavior from future improvements.

## 1. The project in one minute

**PMC Leela** is a campus social mobile app for MANIT students. It combines:

- **PMC (Piya Milan Chauraha):** verified students can be paired for a live,
  pseudonymous one-to-one chat. Socket.IO carries chat and matchmaking events.
- **Leela:** a short-video feed with likes, comments and replies, reporting,
  sharing, and notifications. Videos are trimmed/encoded on the server and
  stored in Cloudflare R2.
- **Student accounts:** email OTP registration, password login/reset, separate
  PMC and Leela display names, and account deletion requests.
- **Moderation and operations:** a separate admin app, reports, announcements,
  push notifications, and in-app Android APK updates.

The student client is React Native/Expo. The backend is Node.js/Express, with
Socket.IO attached to the same HTTP server. In the deployed configuration,
Prisma talks to PostgreSQL (Supabase) and media is stored in Cloudflare R2.
Local development intentionally uses JSON files and local uploads instead.

### Interview pitch template

> “I built PMC Leela, a campus social app with ephemeral one-to-one chat and a
> short-video feed. The mobile client is Expo/React Native; the Node/Express
> backend exposes REST APIs and uses Socket.IO for live chat and feed updates.
> PostgreSQL stores durable account and reel data, while R2 stores media. A
> particularly interesting engineering problem was [insert a real challenge
> you personally solved], and I addressed it by [explain your actual solution
> and how you tested it]. One deliberate trade-off is that chat matching is
> currently process-local, so it is a pilot-scale design rather than a
> horizontally scalable chat service.”

Replace the bracketed part with your own contribution. Do not imply that you
implemented every feature if the project was collaborative.

## 2. Product vocabulary and important distinctions

- **PMC username / anonymous name:** shown in PMC chat. It is a pseudonym to
  another chat participant, not anonymity from the service operator.
- **Leela username:** separate name used for reels and comments.
- **Verified student:** registration validates the MANIT student email domain
  and sends an OTP to that address. A matching email format alone is not proof
  of student status; email possession is checked through the OTP flow.
- **Ephemeral chat:** active rooms, queue entries, and relayed messages are kept
  in backend process memory, not a persistent chat-history table. It is not
  end-to-end encrypted, does not erase recipient-side copies, and does not
  promise immediate deletion from every operational log or backup.
- **Push accepted vs. delivered:** an Expo push ticket being accepted is not
  proof that the operating system displayed the notification.
- **Background reel upload:** Android has a custom native upload module; this
  should not be confused with server-side video processing.

## 3. Architecture at a glance

```text
Expo student app                         Expo PMC Admin app
  Login / chat / Leela / Me                 moderation / announcements
       | REST + bearer token                     | REST + admin token
       | Socket.IO + bearer token                |
       +--------------------+---------------------+
                            |
                 HTTPS / Nginx or Render
                            |
                  Node.js HTTP server
             +--------------+---------------+
             |                              |
        Express REST                    Socket.IO
   auth, profiles, reels,             PMC matching/chat
   comments, reports, admin           and live feed events
             |                              |
        PrismaDB / LocalDB              In-memory state
             |
        PostgreSQL (Supabase)
             |
        Cloudflare R2 <---- videos, profile images, APKs
             |
     Brevo email / Expo push services
```

### Main code locations

| Area | Files |
|---|---|
| Student app shell, persisted session, navigation and notifications | [`mobile/App.js`](./mobile/App.js) |
| Environment-aware API and Socket.IO URLs | [`mobile/src/config.js`](./mobile/src/config.js) |
| Student login and registration screens | [`mobile/src/screens/LoginScreen.js`](./mobile/src/screens/LoginScreen.js), [`mobile/src/screens/CampusAuthScreen.js`](./mobile/src/screens/CampusAuthScreen.js) |
| PMC chat UI and socket events | [`mobile/src/screens/PmcChatScreen.js`](./mobile/src/screens/PmcChatScreen.js) |
| Leela feed, editor, upload, comments and likes | [`mobile/src/screens/LeelaReelsScreen.js`](./mobile/src/screens/LeelaReelsScreen.js) |
| Profile, settings and notifications | [`mobile/src/screens/MeProfileScreen.js`](./mobile/src/screens/MeProfileScreen.js) |
| HTTP API, Socket.IO wiring, middleware and route handlers | [`server/src/index.js`](./server/src/index.js) |
| Matchmaking state machine and ephemeral rooms | [`server/src/matchmaker.js`](./server/src/matchmaker.js) |
| Local JSON persistence and shared domain helpers | [`server/src/db.js`](./server/src/db.js) |
| PostgreSQL implementation | [`server/src/prismaDb.js`](./server/src/prismaDb.js) |
| Student session signing/verification | [`server/src/userAuth.js`](./server/src/userAuth.js) |
| Video trim, crop, audio mix and encoding | [`server/src/videoProcessor.js`](./server/src/videoProcessor.js) |
| R2 object operations and signed URLs | [`server/src/r2Storage.js`](./server/src/r2Storage.js) |
| Database tables and relations | [`server/prisma/schema.prisma`](./server/prisma/schema.prisma) |
| Local-only server entry point | [`server/src/dev-local.js`](./server/src/dev-local.js) |
| Deployment blueprint | [`render.yaml`](./render.yaml), [`deploy/oracle-cloud/README.md`](./deploy/oracle-cloud/README.md) |
| Privacy behavior and limitations | [`SAFETY-AND-PRIVACY.md`](./SAFETY-AND-PRIVACY.md) |

## 3A. Refresh the concepts from the ground up

If the code feels unfamiliar, start here. The point is not to recite definitions;
it is to understand why each idea appears in this project.

### Client, server, and request/response

The **mobile client** is the program the student interacts with. It renders
screens, collects input, stores a session securely on the device, and asks the
backend to perform operations. The **server** is a separate program that
validates requests, applies business rules, talks to durable storage, and
returns results. The client is not trusted to make authoritative decisions:
for example, the server takes the student ID from the verified session rather
than a user ID supplied by the screen.

For a normal REST call, think:

```text
mobile app -> HTTP request (method, URL, headers, body) -> Express route
Express middleware -> route validation/business logic -> database/provider
mobile app <- HTTP response (status code, JSON body) <-
```

`GET` normally reads, `POST` creates or performs an operation, `PATCH` changes
part of a resource, and `DELETE` removes a resource. HTTP status codes tell the
client whether the request succeeded or failed: for example, `400` for invalid
input, `401` for missing/invalid authentication, `403` for an authenticated
user who is not allowed to do the operation, `404` for a missing resource,
`413` for an oversized upload, and `500`/`503` for server-side failures or
unavailable dependencies. The JSON response usually carries a user-facing
message as well.

### Node.js, Express, and asynchronous work

Node.js runs JavaScript outside a browser. Express is a web framework that
routes HTTP requests to handlers and middleware. A handler often calls
asynchronous work such as PostgreSQL, R2, email, or filesystem operations.
`await` pauses that handler until its promise settles; it does not mean the
whole server has stopped serving every other request. Blocking CPU work is
different: FFmpeg uses CPU and can contend with other work, which is one reason
to move heavy processing to background workers at larger scale.

Middleware is code that runs before or around a route. In this project,
authentication middleware validates a bearer session, loads the student, and
attaches the account to the request. A route can then use that trusted identity
instead of repeating authentication logic.

### REST vs. a live connection

An HTTP request is usually a short exchange: request, response, done. PMC chat
needs events in both directions at any time—messages, typing, matching, and
disconnect notices—so the app keeps a Socket.IO connection open. The backend
can emit an event without waiting for the mobile app to request it.

Socket.IO is an event/room abstraction built over transports such as WebSocket
and HTTP long-polling. A **room** is a named group of sockets; here, a matched
pair is put in the same room so a message can be relayed to its peer. A
Socket.IO room is not a database table and does not persist after a process
restart. Socket events also need authentication and validation just like HTTP
routes.

### Relational database, constraints, and transactions

PostgreSQL stores durable records in tables. A **primary key** uniquely
identifies a row. A **foreign key** says a row refers to a real row elsewhere.
A **unique constraint** prevents duplicate values. An **index** is an
additional data structure that helps the database find or order rows faster;
it costs storage and makes writes a little more expensive.

For a like, the pair `(reelId, userId)` is the primary key. That expresses the
business rule “a user has at most one like on a reel” directly in the database.
A **transaction** groups related DB operations so they succeed or fail as one
unit. The like toggle runs in a transaction and locks the reel row while it
checks and changes the like, then counts likes. This protects the operation
from races between simultaneous requests. The event sent to connected clients
is only a notification that the durable state changed.

The project uses **JSONB** for some flexible profile/reel metadata, but uses
ordinary columns and related tables for data needing uniqueness, foreign keys,
filters, or reliable counts. JSONB is still stored in PostgreSQL; it is not the
same as the local JSON files used by development mode.

### Object storage and signed URLs

An object store such as R2 stores a file under an object key, for example
`reels/<random-id>.mp4`. PostgreSQL stores the key and metadata, rather than
embedding the video bytes in a row. The backend uses the key to request a
time-limited signed URL. The app can play the URL while it is valid, while the
bucket itself stays private. The database and object store are independent
systems, so they cannot participate in one ordinary PostgreSQL transaction.

### Authentication vs. authorization

**Authentication** answers “who is making this request?” **Authorization**
answers “is this authenticated user allowed to do this?” Student middleware
authenticates a signed session and loads its account. The reel-delete route
then authorizes the operation by checking that the reel's creator ID is the
same as the signed-in account ID.

A bearer token is a credential: whoever possesses it can use it until it
expires or becomes invalid. This project signs a small encoded payload with
HMAC-SHA256 and checks the signature and expiration. HMAC proves that the
payload was signed by a server holding the secret and has not been modified;
it does **not** encrypt the payload. This is a custom signed session format,
not a standard JWT.

Password hashing is different from session signing. The password is passed
through `scrypt` with a random salt to derive a stored value. On login, the
server derives a value from the submitted password and compares it using a
timing-safe comparison. A salt makes identical passwords produce different
stored values; a password hash is not meant to be decrypted.

### Matchmaking as a state machine

Think of each connected student as moving between states:

```text
connected -> waiting -> match reserved -> in active room -> left/disconnected
```

The queue contains waiting sockets. A pending reservation prevents two
concurrent searches from selecting the same candidate. An active room map
records each socket's peer and room. Leaving or disconnecting must remove the
socket from the queue/reservation/room and notify the partner. This explicit
lifecycle is why disconnect cleanup and duplicate-identity checks matter.

Because these maps live inside one Node process, the state machine is not
shared between servers. For one instance, it is easy to inspect and fast. For
multiple instances, two requests could see different queues or reserve the same
student unless state and coordination are moved to a shared service.

### Media processing and upload

**Upload** transfers bytes from phone to server. **Processing** transforms
those bytes into a standardized video. **Storage** keeps the final asset for
later playback. They are separate steps and can fail independently.

FFmpeg receives an input file and arguments for seek/trim, crop/scale, audio
mapping/mixing and encoding. The processor uses a temporary output filename
first; after FFmpeg exits successfully and the output is checked, it renames
the temporary file into place. This avoids treating a partial output as a
finished file. The API then checks output size, uploads to R2 when configured,
and saves metadata. File cleanup matters because temporary videos can consume
disk even when the request fails.

### Local mode, production, and deployment

`npm run dev` starts `dev-local.js`, which deliberately sets local mode and
clears external-service settings before loading the server. Local mode uses
JSON files and local uploads and simulates or disables external integrations.
`npm start` runs Prisma migrations and starts the production entry point.
Production expects a PostgreSQL connection and a student session secret; it
uses R2 for uploaded media when configured.

The deployment platform starts the server process. A health route tells the
platform whether the API is responding. In the Oracle deployment, Nginx
terminates HTTPS and proxies both ordinary HTTP and Socket.IO/WebSocket
traffic to Node. HTTPS protects traffic in transit; it does not hide data from
the backend or encrypt messages end to end.

## 4. Key end-to-end flows

### 4.1 Student registration and authentication

1. The client submits a MANIT student email to `POST /api/auth/send-otp`.
2. The server validates the email format, checks for an existing account,
   creates an OTP, and asks Brevo to send it. Local mode can simulate email.
3. The user submits the OTP, password, gender, and PMC name to
   `POST /api/auth/verify-and-register`.
4. The server verifies the OTP and creates the account. PostgreSQL mode hashes
   the password using Node's `scrypt` with a random salt; it also applies
   database uniqueness constraints and a transaction for identity/account
   registration.
5. The server returns a user profile and a custom signed bearer session. It is
   an HMAC-SHA256 signed base64url payload with subject, issue time, and expiry;
   it is **not a standard JWT**. Student sessions last 30 days.
6. The app saves the session in Expo SecureStore and a sanitized profile in
   AsyncStorage. Authenticated API calls use `Authorization: Bearer ...`.
7. `requireUser` verifies the signature/expiry and looks up the account before
   attaching it as `req.studentUser`. The app does not get to choose the
   identity for protected writes.

The forgot-password flow sends a time-limited OTP, enforces a request cooldown
and attempt limit, and sets a new password; it does not email the old password.
Direct, unverified registration is disabled.

### 4.2 PMC matchmaking and message relay

1. The client opens Socket.IO using the configured API host and supplies its
   bearer token in the handshake auth payload.
2. Socket middleware verifies the session and loads the student. Chat-blocked
   accounts are rejected.
3. `search_partner` enqueues the authenticated account. The server derives
   gender, academic year and chat name from the loaded account, rather than
   trusting those fields from the event payload.
4. `Matchmaker` filters disconnected, duplicate, already active and pending
   identities. It avoids the last partner when another candidate is available,
   reserves a candidate briefly, then pairs them into a random Socket.IO room.
5. Each client receives the other student's chat name, gender and academic
   year, but not the partner's account ID in the match payload.
6. `send_message`, `send_image` and `typing_status` are relayed to the other
   socket in that room. Chat data is not inserted into a transcript table.
7. Next, leave, disconnect, or a chat restriction removes the room and its
   active in-memory mapping and notifies the other participant.

Important implementation detail: Socket.IO room membership is for message
routing; `Matchmaker` also keeps its own maps for queue entries, pending
reservations and partner relationships.

### 4.3 Leela reel publishing

1. A signed-in user selects a source video, trim range (maximum 40 seconds),
   aspect/crop mode, and optional soundtrack/audio mix.
2. The client uploads the video as multipart form data. Optional audio is
   staged separately and tied to its owner with a short-lived in-memory ID.
3. Multer writes files temporarily to disk. The server validates the trim
   range and audio mode and calls FFmpeg through `ffmpeg-static`.
4. FFmpeg trims and re-encodes H.264/AAC MP4, applies a 9:16, 1:1 or full-frame
   output filter, and applies the selected audio mode.
5. In production, the processed file goes to R2. The durable database record
   stores an object key and reel metadata; playback uses an expiring signed
   URL. In local mode, the file is served from the local uploads directory.
6. Temporary files are removed when processing succeeds and through cleanup
   paths on failure. The app reports upload progress; the Android custom module
   can continue an upload outside the foreground UI.

### 4.4 Feed interactions and notifications

- Feed and comment lists use cursor pagination. A cursor carries both
  `createdAt` and `id`, and ordering uses both fields so same-timestamp records
  have a deterministic order.
- The page query fetches one extra item to determine whether another page
  exists. The API validates page-size bounds and cursor shape.
- Likes are rows in a relation table with a composite `(reelId, userId)` key.
  The PostgreSQL implementation locks the reel row during the toggle
  transaction before changing/counting likes, avoiding duplicate likes and
  lost count updates under concurrent toggles.
- Comments and replies are persisted. Replies reference a root comment;
  a reply to another reply is not the intended model. Creating a reply can
  create an in-app notification for the parent author, then attempt a push.
- Socket.IO broadcasts feed changes so connected clients can update likes and
  comments without polling. The database remains the source of truth.
- The app handles reel share links and notification taps by routing to the reel
  and optionally opening a reply thread.

## 5. Data model and persistence

### Main PostgreSQL entities

- `PmcUser`: unique email, PMC name and Leela name; scholar number; optional
  phone; a JSONB `data` payload for the user profile. The profile data includes
  password hash material in the DB implementation, so it must never be returned
  as a public user object.
- `PmcStudentIdentity`: verified email and original gender, retained separately
  for the registration restriction after account deletion.
- `PmcReel`: reel ID, creator, creation time and JSONB metadata, including the
  media storage key.
- `PmcReelLike`: normalized relation with composite reel/user primary key.
- `PmcReelComment`: normalized comment/reply records with author/reel
  relations and parent-child relation.
- `PmcUserNotification`: durable in-app notifications and read timestamps.
- `PmcReelReport`, `PmcChatReport`: report records for moderation/restrictions.
- `PmcPushToken`: registered device tokens.
- `PmcAnnouncement`, `PmcAppRelease`, `PmcAppSettings`,
  `PmcAccountDeletionRequest`: administration and lifecycle features.

Relations use foreign keys and deletion behavior (for example, cascading
likes/comments/reports where appropriate, or setting a deleted comment author
to null). Indexes support feed/comment ordering, user-owned data, unread
notifications, and moderation queues.

### Two backend modes

| Mode | Durable app data | Uploaded media | Intended use |
|---|---|---|---|
| `PMC_LOCAL_MODE=1` via `npm run dev` | JSON files under `server/data/` | `server/uploads/` | Local development; disables real email, push, DB, and R2 |
| Production via `npm start` | PostgreSQL through Prisma | Private Cloudflare R2 | Deployed environment |

Some state remains in process memory in either mode: chat queue/rooms, OTPs,
rate/cooldown state in relevant helpers, and staged soundtrack uploads. In
production, this means a restart can interrupt active chats and invalidate
in-flight OTP/audio state. It also means these features are not shared across
multiple backend instances.

Old local JSON data is not automatically migrated into PostgreSQL. Treat the
two modes as separate data stores.

## 6. Technology choices and concepts to explain

### Why use both REST and Socket.IO?

REST is a natural fit for request/response operations such as login, feed pages,
comments, profile updates, and uploads. Socket.IO is useful for persistent
bidirectional events: matchmaking, chat, typing status, and live feed
notifications. Both are served by one Node HTTP server, but they have
different lifecycle and scaling concerns.

### Why cursor pagination instead of offset pagination?

Offset pagination can skip or duplicate results when new rows are inserted
before a page boundary, and large offsets can become more expensive. A stable
ordering on `(createdAt DESC, id DESC)` plus a cursor gives the next page a
precise boundary. The unique ID breaks timestamp ties.

### Why store media outside PostgreSQL?

Video and image blobs are large objects with different access and delivery
needs than relational metadata. R2 stores the files; PostgreSQL stores object
keys and queryable metadata. Signed URLs provide time-limited access without
making the bucket public. This also separates media delivery from API/database
work.

### Why store some JSONB metadata?

The project stores portions of user and reel profile metadata as JSONB while
keeping indexed fields and relational data in normal columns/tables. This
provides flexibility for display-oriented fields, but relationally important
entities such as likes, comments, reports and notifications remain tables.
Be ready to discuss the trade-off: JSONB can make schema evolution convenient,
but too much JSONB weakens constraints, indexing and query clarity.

### What is the consistency boundary for likes?

The database transaction is authoritative. A composite primary key prevents a
user from having duplicate likes on one reel; the row lock serializes toggles
for a reel before the count is returned. A live Socket.IO event is a client
update signal, not the durable source of truth.

### What happens if part of reel publishing fails?

The implementation validates early, tracks temporary paths/object keys, and
cleans up staged or processed files in failure paths. Media upload and database
record creation are not one distributed transaction: a failure between writing
the R2 object and saving metadata can leave an orphaned object. A production
hardening step would add a cleanup/reconciliation process or a durable
upload-state workflow.

## 7. Security, safety and privacy: accurate claims

- The server derives identity for protected operations from a signed session,
  and socket handshakes are authenticated.
- Passwords are stored as salted `scrypt` hashes in PostgreSQL mode, not as
  plaintext. Explain the code actually used; do not call it bcrypt or Argon2.
- Student and admin sessions are separate, use separate secrets, and have
  different lifetimes. Production requires configured secrets.
- The API validates many inputs and enforces limits for upload sizes, media
  types, trim durations, comments, report reasons, pagination and audio modes.
- R2 credentials and database/session secrets belong in backend environment
  variables, not in the APK. `EXPO_PUBLIC_API_URL` is a public build-time URL,
  not a secret.
- Chat is pseudonymous to the other participant, not anonymous from the
  service. It is **not E2E encrypted**; the server relays it.
- The app has report flows and a two-day PMC chat restriction after a qualifying
  chat report. This restriction does not disable all other app features.
- Android screenshot protection is a deterrent. It cannot prevent external
  camera recording, and the app cannot promise screenshot prevention on iOS.
- CORS is not an authentication mechanism for a native app or scripts. Server
  middleware validates sessions.
- Report what is implemented rather than claiming a complete security audit,
  abuse-proof moderation, encryption at rest for every provider, or guaranteed
  deletion from backups.

Relevant references: [`SAFETY-AND-PRIVACY.md`](./SAFETY-AND-PRIVACY.md),
[`server/src/userAuth.js`](./server/src/userAuth.js),
[`server/src/adminAuth.js`](./server/src/adminAuth.js).

## 8. Scale, reliability and trade-offs

### Current limits you should know

1. **Single-process chat state:** the queue, rooms, block state and OTPs are
   stored in memory. A process restart loses them; two instances do not share
   them. Render free instances can sleep/restart.
2. **No Socket.IO cluster adapter:** horizontal scaling would require a shared
   adapter (for example Redis) for room/event fan-out and a shared matchmaking
   state/coordination design. Sticky routing alone would not share application
   maps.
3. **CPU/memory-heavy FFmpeg:** video re-encoding runs on the API host. A large
   upload can consume CPU and temporary disk, so production needs resource
   limits, concurrency controls, and ideally a separate worker/job queue.
4. **External side effects:** R2, email and Expo push can fail independently of
   PostgreSQL. The code reports failures where relevant, but retries,
   idempotency and reconciliation are areas to harden.
5. **Local JSON files:** suitable for local development, not concurrent
   multi-process production data. Reads/writes are not equivalent to a
   transactional database.
6. **Ephemeral chat is a product property, not a scaling guarantee:** in-memory
   relay means no chat history, but does not equal E2E encryption or erasure of
   data outside the application state.
7. **Free-tier deployment:** cold starts and limited CPU/RAM make it a pilot
   setup, not a high-availability production design.

### Sensible next steps if asked “how would you improve it?”

Rank improvements by impact and explain the trade-off:

1. Move OTP, matchmaking reservations, report cooldowns and staged upload
   metadata to shared stores with TTLs; use Redis and a Socket.IO Redis adapter
   where appropriate.
2. Move FFmpeg processing to a worker queue; validate media and enforce per-user
   upload/concurrency quotas. Keep API request handling responsive.
3. Make upload publishing idempotent and recoverable; add R2 orphan cleanup and
   retry/backoff for transient provider errors.
4. Add observability: structured logs with request IDs, latency/error metrics,
   queue depth, FFmpeg duration/failure rate, database pool health and alerting.
5. Add rate limiting and stronger OTP abuse controls at a shared store; consider
   expiring/rotating/revoking sessions and documenting session logout behavior.
6. Add load tests for concurrent sockets/uploads and integration tests against a
   disposable PostgreSQL instance.
7. Assess whether JSONB user/reel fields should become typed columns as query
   and constraint requirements grow.

Do not present these as features already implemented.

## 9. API and event cheat sheet

The list below is a representative map, not an exhaustive API specification.
Handlers and middleware are in [`server/src/index.js`](./server/src/index.js).

### REST

| Purpose | Representative route | Access |
|---|---|---|
| Send registration OTP | `POST /api/auth/send-otp` | Public, validates student email |
| Verify OTP/register | `POST /api/auth/verify-and-register` | Public, returns signed session |
| Login/reset password | `POST /api/auth/login`, `/api/auth/forgot-password`, `/api/auth/reset-password` | Public |
| Update profile/deletion request | `/api/auth/update-persona`, `/api/auth/delete-account` | Student bearer session |
| Read feed/share a reel | `GET /api/reels`, `GET /api/reel/:id` | Optional student session |
| Read comments / post comment | `/api/reels/:id/comments` | Student bearer session |
| Upload media / like / report / delete own reel | `/api/reels/upload`, `/api/reels/:id/like`, `/api/reels/:id/report`, `DELETE /api/reels/:id` | Student bearer session |
| Push token / notifications | `/api/push/*`, `/api/notifications*` | Student bearer session |
| Admin operations | `/api/admin/*` | Admin session |
| Health check | `GET /api/health` | Public |

### PMC Socket.IO

| Client event | Role |
|---|---|
| `search_partner` | Join general matchmaking queue |
| `search_anonymous_user` | Request a currently available user by PMC name |
| `send_message`, `send_image` | Relay message within the active room |
| `typing_status` | Relay typing state |
| `next_partner` | Leave current chat and search again |
| `report_user` | Submit a report for the active partner |
| `leave_chat` | End current room |

| Server event | Role |
|---|---|
| `waiting`, `matched` | Queue progress and match details |
| `receive_message`, `partner_typing` | Incoming chat events |
| `partner_disconnected` | Other student ended/disconnected |
| `chat_access_blocked`, `error_message` | Restriction or operation error |
| `online_stats` | Aggregate connected/waiting/active counts |

Leela uses Socket.IO events such as `reel_like_updated` and
`reel_comment_added` to refresh clients. The server authenticates chat sockets
with a student session; a realtime connection is not implicitly trusted just
because the mobile app created it.

## 10. Interview questions with answer points

### Product and design

**1. What problem does the project solve?**

Talk about a campus-specific place for student interaction: live
pseudonymous chat for meeting other students and a persistent short-video
community feed for campus content. Describe the target users and why the two
experiences have different identity and persistence requirements.

**2. Why are PMC chat and Leela usernames separate?**

They serve different contexts. Chat uses a chosen pseudonym; reels/comments use
a distinct creator identity. The separation reduces casual cross-linking in
the UI but is not cryptographic anonymity because the service associates both
with one account.

**3. What is the most technically interesting part?**

Pick one feature you personally worked on. A strong explanation covers the
problem, constraints, design, edge cases, test, and what you would improve.
Examples in this codebase include room/match lifecycle, resumable-looking
background upload UX, FFmpeg processing and temp-file cleanup, or deterministic
cursor pagination.

### Backend and realtime

**4. Why Socket.IO for chat instead of polling?**

It provides bidirectional event delivery over a persistent connection and
rooms for relaying messages to a paired client. Polling would add repeated
requests/latency and would not model typing and session events as naturally.
Socket.IO can fall back to polling transport, but the application still must
handle disconnects and reconnection state.

**5. How does matching avoid pairing someone twice?**

The matchmaker tracks active rooms and pending reservations, filters duplicate
user identities, and removes selected users from the waiting queue. A short
reservation period allows both peers to be notified before pairing; cleanup
handles disconnects or invalid reservations. Explain that this coordination is
in-memory and only safe within one server process.

**6. How does it avoid immediately matching the same people again?**

It stores a last-partner mapping by socket ID and filters that candidate if
another candidate exists. If it is the only candidate, it falls back to that
person. It is a best-effort UX improvement, not a durable or cross-instance
matching rule.

**7. What does “ephemeral chat” mean here?**

The server keeps active room mappings and relays messages, but does not store
chat transcripts in a persistent chat-history table. State is removed on leave,
next or disconnect. This does not mean E2E encryption, recipient erasure, or
that all infrastructure metadata disappears.

**8. What happens when the chat server restarts?**

Active sockets disconnect and in-memory queue/room state is lost. Durable
accounts/reels remain in PostgreSQL/R2. A more robust design would use shared
TTL-backed state and explicit reconnection/recovery semantics.

**9. How would you scale Socket.IO horizontally?**

Use a shared Socket.IO adapter such as Redis for cross-instance room
broadcasts, and move queue/reservation state into a shared coordination store.
Design atomic reservation/lease operations, expiration and reconnect semantics.
Sticky sessions can help transport routing but do not share the in-process
`Matchmaker` maps by themselves.

**10. Why use an HTTP server explicitly?**

The Express app is attached to a Node HTTP server and Socket.IO is attached to
that same server. This lets HTTP REST endpoints and WebSocket/Socket.IO
connections share a port and deployment/proxy.

### Data and consistency

**11. Why cursor pagination? How do you prevent duplicates at equal timestamps?**

Use a stable order by timestamp and unique ID. The cursor contains both values;
the next query selects records older than the cursor timestamp or with the
same timestamp and a smaller ID. This avoids ambiguous page boundaries.

**12. Why fetch `limit + 1` rows?**

The extra row indicates whether there is another page without a separate
count query. Return only `limit` rows and construct the next cursor from the
last returned row.

**13. What enforces one like per user per reel?**

The relational table has a composite primary key `(reelId, userId)`. The
toggle is transactional and locks the reel row before checking/changing the
like and counting. The database constraint is the final guard against
duplicates.

**14. What is normalized and what is JSONB? Why?**

Accounts and reel metadata also have JSONB display payloads, while
likes/comments/reports/notifications are separate relational rows with
constraints, relations and indexes. This balances flexible metadata with
relational integrity for query-heavy interactions. Discuss when more columns
or tables would be warranted.

**15. What is a potential issue with storing counters in JSON?**

Counters can drift if denormalized copies are updated inconsistently. In this
project, likes/comments have relational records and counts are computed from
those records in PostgreSQL for important reads. The JSON reel payload is not
the only authority for those interaction counts.

### Media pipeline

**16. Why process videos on the server?**

It centralizes validation and ensures published media has a consistent trim,
resolution/aspect, codec and audio mix regardless of the source phone. The cost
is server CPU, memory, disk I/O and request duration.

**17. Explain the reel processing pipeline.**

Authenticated multipart upload → temporary disk file → validate trim/audio
parameters → FFmpeg trim/crop/re-encode → enforce processed-size limit →
upload processed output to R2 → store object key/metadata in PostgreSQL →
return playable URL. Remove temporary files and surface failures along the
way.

**18. What if the source has no audio but the user selects music?**

The processor maps the soundtrack as the output audio. For a “both” mix, it
checks whether the source has an audio stream and uses a music-only path if it
does not. The FFmpeg tests cover source audio present/absent and audio modes.

**19. What if R2 succeeds but the database write fails?**

That can leave an orphaned object because object storage and PostgreSQL do not
share a transaction. A production solution is to track upload states or enqueue
cleanup/reconciliation with idempotent object keys.

**20. Why use signed URLs?**

The bucket can remain private while the client receives a time-limited
read-capable URL. Expiry bounds how long a leaked link works. The URL is still
a bearer link until it expires, so it should not be treated as a permanent
identity check.

**21. Why use a background uploader on Android?**

Long multipart uploads can be interrupted if the app loses foreground
execution. A native Android upload service can continue and report progress.
The JS implementation has a foreground upload path as well. It improves
resilience but does not make the upload resumable unless the server/protocol
supports resumption.

### Authentication and safety

**22. How does a bearer session work here?**

The backend encodes claims and signs the encoded payload with HMAC-SHA256.
Middleware verifies the signature, time claims and account existence before
allowing a protected request. It is a custom token, not JWT. The client stores
it in SecureStore.

**23. Why not trust a user ID sent in the request body?**

A caller could change it and act as another student. The backend derives the
account from the authenticated token, then uses that account for writes.

**24. How are passwords stored?**

In PostgreSQL mode the code uses Node `scrypt`, a fresh random salt and a
derived key; verification uses a timing-safe comparison. Never say plaintext,
and do not claim bcrypt/Argon2.

**25. Is PMC chat anonymous?**

No, it is pseudonymous to the other participant. The service verifies and
stores an account, and can associate it with the chat name. Avoid promising
anonymity or E2E encryption.

**26. What are the main abuse risks?**

Spam/harassment, OTP abuse, malicious or oversized media, report abuse,
credential/session compromise, and notification/token misuse. Current controls
include session auth, input/file limits, reporting and chat blocks. Further
rate limiting, shared cooldowns, abuse monitoring and operational moderation
are reasonable improvements.

### Reliability, testing and behavioral questions

**27. How do you test this project?**

The server has Node's built-in test files for local DB behavior, Prisma DB,
auth tokens, matching, email, push notifications and FFmpeg. Unit tests
exercise pure/stateful logic; FFmpeg tests generate temporary media and inspect
output. Explain which exact tests you ran and what they validate.

**28. Why test matching independently from Socket.IO?**

`Matchmaker` encapsulates state transitions and can be tested with lightweight
fake socket objects. This makes queue, room and disconnect behavior easier to
exercise without running a real network server.

**29. How do you test a video processor without real user video?**

Generate small synthetic audio/video streams with FFmpeg in a temporary
directory, run the processor, and inspect that the output exists, has expected
audio, and honors selected modes/offsets. This makes tests reproducible and
avoids large fixtures.

**30. Tell me about a hard bug or failure you handled.**

Use STAR: Situation, Task, Action, Result. Give the real failure and evidence:
the test/log/reproduction, root cause, fix, and regression test. Do not invent
metrics or claim a user impact you cannot substantiate.

**31. How would you make the upload flow more reliable?**

Use an upload job/state machine, idempotency keys, retries for transient storage
errors, checksums, server-side cleanup, and reconciliation for orphaned R2
objects. For large media, use direct multipart object upload or a dedicated
worker while preserving server validation.

**32. What trade-off would you revisit first?**

Choose based on the actual interviewer context. For public scale, process-local
state and synchronous FFmpeg are major limits. For data integrity, reconcile
R2 and DB writes. For maintainability, progressively move JSONB fields with
important constraints/query needs into typed relational columns.

**33. How are local and deployed data kept consistent?**

They are not automatically synchronized. Local dev uses JSON/local files;
production uses Prisma/PostgreSQL and R2. A deliberate migration is needed to
import local data.

**34. What would you monitor?**

API latency/error rate, DB connectivity/pool saturation, socket connection and
queue counts, matching wait time, upload size/processing time/FFmpeg failures,
temporary disk usage, R2/email/push failure counts, and notification delivery
status. Separate provider acceptance from end-device delivery.

### More project questions (35–100)

These questions deliberately revisit the same features from different angles.
Interviewers often start with “what did you build?” and then ask about failure
cases, correctness, security, performance, or what you would change.

#### Project ownership and requirements

**35. Describe one complete user journey through the app.**

For example: a student signs in, opens Leela, loads a feed page, watches a reel,
likes it, and posts a comment. Explain which actions are REST calls, which data
is persistent, and how connected clients learn about updates. Keep the
explanation tied to features you personally understand.

**36. What were the main functional requirements?**

Students need to register and sign in, chat in real time, publish and watch
reels, interact with feed content, and manage profile/settings. Moderators need
to handle reports and announcements. Give one concrete flow for each feature
instead of listing screens only.

**37. What were important non-functional requirements?**

Examples are privacy, safety, media size limits, responsive live interaction,
reliable account/reel persistence, and support for Android/iOS builds. Some
requirements conflict: a persistent video feed needs durable storage, whereas
the product intends not to persist chat transcripts.

**38. How did you decide what data belongs on the client?**

The client needs display information and a session to render the interface and
authenticate requests. It should not be the authority for account identity,
permissions, like counts, or ownership; the server derives identity and checks
those rules. Locally cached profile data is not equivalent to the server's
current account state.

**39. What is a feature you would simplify for an MVP?**

Pick a real answer based on your contribution: for example, launch with
text-only chat or one fixed video crop/audio mode before supporting image
sharing and music mixing. Explain the user value you would preserve and the
technical risks or testing burden you would reduce.

**40. What assumptions did the design make?**

Examples include a student having network access, one active chat identity per
student, a pilot-scale backend, and a maximum published reel duration. State
which assumptions are enforced in code and which are only deployment/product
expectations.

#### Mobile app and frontend behavior

**41. What is Expo, and what does React Native provide?**

React Native lets the app build native UI using JavaScript/React concepts;
Expo supplies tooling and APIs for common device features and app builds.
Expo does not mean the app is a web page inside a browser. The app also has a
custom Android native module for background uploads.

**42. What is the role of the root `App.js`?**

It initializes the app's user/session state, restores saved data, coordinates
navigation between PMC, Leela, and Me, handles notification/deep-link routing,
and registers push tokens where supported. Feature-specific screen behavior
lives in separate screen modules.

**43. Why store the profile and session in different storage systems?**

The profile is display/cache data saved with AsyncStorage; the bearer session
is more sensitive and is stored using SecureStore. The app sanitizes profile
fields before caching. The cached user object should not be treated as proof
that the session remains valid—the backend verifies the token on protected
requests.

**44. What is a React state update used for here?**

State represents values that affect the UI, such as the selected tab, current
feed, upload progress, or comments. Updating state asks React to re-render the
relevant view. Mutable references are useful for values such as an in-flight
upload guard or a latest socket handle when changing them should not itself
trigger a render.

**45. How does the feed keep video playback manageable?**

The screen identifies the active/visible reel and controls playback so the
currently active item plays while offscreen items pause. This is important
because playing every video at once wastes CPU, battery, bandwidth, and audio
focus. Be ready to describe what the UI does when scrolling or opening a
modal.

**46. What should the app do when the network drops during an action?**

It should show a useful failure state, avoid pretending a failed server write
succeeded, and allow an intentional retry. Some interactions use optimistic
UI, so the client must reconcile with the server response or live event and
avoid duplicate rows on retries.

**47. What is an optimistic UI update?**

The client updates the interface immediately before the server confirms the
write, making the UI feel responsive. If the request fails, it must roll back
or mark the item as failed. For comments, a client mutation ID helps correlate
the pending local comment with the server's broadcast confirmation.

**48. Why might the UI use a ref to prevent duplicate uploads?**

React state updates are asynchronous and may not immediately block a second
tap. A ref can be flipped synchronously as a guard while state controls the
visible spinner/progress. The guard must be cleared on both success and failure.

**49. How are reel links opened in the app?**

The backend serves a shareable HTTPS reel page and the Android app declares an
App Link for the configured hostname/path. When installed and verified,
Android can route the link into the app; otherwise the web fallback remains.
Notification tap data can also direct the app to a reel or reply thread.

**50. What changes between Expo Go and a release build?**

Some native functionality and push notification behavior require a custom
development or release build, not Expo Go. The repo explicitly skips a push
registration path that is unsupported in Android Expo Go. A behavior tested in
Expo Go should not automatically be assumed to work identically in a signed APK.

#### API and backend implementation

**51. Why use middleware for authentication?**

Authentication is a cross-cutting step used by many routes. Middleware
centralizes token verification and account loading, avoiding slightly
different auth checks in every handler. It also gives downstream routes a
consistent `req.studentUser`.

**52. What is the difference between `401` and `403`?**

`401 Unauthorized` means the request has not established a valid identity,
such as a missing, expired, or invalid session. `403 Forbidden` means the
server knows who the caller is but the caller is not permitted to perform that
operation, such as deleting another student's reel.

**53. Why validate on the server if the mobile UI already validates?**

Clients can be modified or bypassed, and other clients can call the API.
Server validation is the security and data-integrity boundary. Client
validation is still useful to give faster and clearer feedback before a
request is sent.

**54. How does the backend avoid leaking password fields?**

The public-user shaping helper removes password and password-hash fields, as
well as other private account fields, before returning the profile. Routes
should use that safe representation rather than returning the DB payload
directly. This is a key area to check whenever a new response is added.

**55. What is the difference between authentication and a role check in admin routes?**

The admin token authenticates the configured admin identity; `requireAdmin`
protects admin endpoints. Student routes use a separate token secret and
student lookup. The admin app itself is not a security boundary: the backend
must enforce admin access even if a caller bypasses the app.

**56. Why should an API return a status code and a useful error message?**

The status code lets the client distinguish categories of failure and decide
whether to retry or ask the user to sign in again. A safe message explains the
next action without leaking stack traces, secrets, or unnecessary account
details.

**57. How does the backend handle errors from an external email provider?**

The email service checks the response and surfaces a failure instead of
claiming a production email was delivered. Local mode can simulate email for
development. Provider acceptance is still not proof the recipient's inbox
displayed the email.

**58. How does the backend handle errors from push delivery?**

Push sending is batched and results are tracked as sent/failed; invalid device
tokens can be removed. The server logs a summary, but a provider-accepted
ticket is not the same as a device displaying a notification. The UI should
preserve in-app notifications as the durable record where applicable.

**59. Why use a database adapter instead of putting DB queries in every route?**

`LocalDB` and `PrismaDB` implement similar domain operations, while route
handlers call methods such as `getReels` or `toggleLike`. This separates HTTP
concerns from persistence details and allows local development with JSON and
production with PostgreSQL. The two implementations still need behaviorally
consistent tests.

**60. What does Prisma do here?**

Prisma is the ORM/client generated from the schema. It provides model-oriented
queries, relation handling, and migrations. It does not remove the need to
understand SQL, indexes, constraints, transactions, or query performance.

#### Database and correctness

**61. Why keep account email unique in the database if the app checks first?**

Two registrations could both pass an application-level “does this email
exist?” check before either writes. A database unique constraint handles that
race and is the final source of truth. The route should translate the
constraint failure into a usable response.

**62. What is a race condition in a like toggle?**

Two nearly simultaneous requests can both read “not liked” and both attempt to
insert, or compute stale counts. A unique composite key blocks duplicate rows;
the transaction and row lock serialize toggles for the reel in the
PostgreSQL implementation.

**63. What does `ON DELETE CASCADE` mean?**

When a referenced parent row is deleted, the database automatically deletes
dependent rows configured with cascading behavior. This prevents orphaned
likes/comments/notifications, but it must be chosen carefully because it can
remove data. Other relations use `SetNull` when keeping a comment but removing
its deleted author's account is preferable.

**64. Why use indexes, and what indexes are relevant here?**

Indexes speed up lookups and ordering for common query patterns but require
storage and add write work. This schema indexes feed creation time, comment
pagination, per-user notification pages/unread status, creator IDs, and report
moderation queries. An index should match actual filters/order, not be added
without a query need.

**65. What is a composite key?**

A composite key uses multiple columns together to identify a row. `(reelId,
userId)` identifies a like and naturally prevents the same user from liking
the same reel twice while allowing many users to like one reel.

**66. Why include an ID in the pagination cursor if timestamps are present?**

Multiple rows can share the same timestamp. If the cursor used only time, the
next page could skip or repeat rows at the boundary. A unique ID adds a
deterministic tie-breaker to the ordering.

**67. How can you prevent a forged or malformed cursor from causing bad queries?**

Decode it defensively and validate that it has a nonempty string ID and a
parseable creation timestamp. Reject malformed cursors with a client error
instead of passing arbitrary shape into database query construction.

**68. What is the difference between a DB migration and an application deploy?**

A migration changes the database schema/data shape; a deploy changes running
application code. This project applies Prisma migrations during production
startup. In a larger production system, migration compatibility and rollback
planning matter because old and new application versions may overlap.

**69. How would you import local JSON records into PostgreSQL?**

Build an explicit one-off migration/import script: validate and normalize the
JSON, preserve IDs/object keys where required, insert in dependency order,
record failures, and make the operation idempotent. Back up data first and
verify row counts and relationships; the app does not currently do this
automatically.

**70. What is the downside of storing the complete profile in JSONB?**

The database cannot enforce constraints on every profile property as cleanly
as it can on typed columns; queries and indexes may be more complex. It can
also make application types and migrations less explicit. Keep frequently
queried/unique/relational fields in columns and move other fields when needs
justify it.

#### Chat and realtime edge cases

**71. How does the app know who sent a relayed message?**

The server uses the sender's room state, which contains the sender alias and
academic year, and constructs the event. The client should not be able to
claim another user's sender identity in the message body.

**72. What happens if a user emits `send_message` when not in a room?**

The matchmaker checks for an active room mapping and emits an error event
instead of forwarding the message. The same principle applies to images:
only a socket with an active session can relay to its paired room.

**73. Why track pending matches separately from active rooms?**

A selected candidate is not yet an active pair during the short reservation
period. Without a separate pending state, another search could select one of
the same users before the pair is committed. Pending state also needs timeout
and cancellation cleanup.

**74. What if a socket disconnects while a match is pending?**

The reservation timer checks that both sockets are still connected and the
reservation is still current. If pairing is no longer valid, the connected,
available peer can be returned to the queue. This is an example of why
disconnect handling is part of the matchmaking algorithm, not just UI cleanup.

**75. Why does the server authenticate the Socket.IO handshake?**

If it trusted client event data alone, a caller could impersonate another
student by sending a forged ID or gender. Authenticating the handshake once
lets the server bind the socket to the account and use that identity for later
events.

**76. Do Socket.IO events guarantee exactly-once message delivery?**

No. Network connections can drop, clients can reconnect, and retries may
duplicate requests. This chat relays live messages and does not persist a
message history for replay. A durable exactly-once-like UX would need message
IDs, acknowledgements, deduplication, persistence, and explicit delivery
semantics.

**77. What does the `online_stats` event represent?**

It reports aggregate counts such as waiting queue length, active chat pairs,
and connected user identities. It is a snapshot for UI display, not a durable
analytics record or a guarantee that every client receives every intermediate
update.

**78. What are the privacy trade-offs of searching by a chat name?**

The backend looks up the account associated with the requested anonymous name
and can match only if a suitable socket is online and available. The result
can reveal availability and the name is not a secret identifier. A production
product might restrict or redesign targeted search to reduce discovery or
harassment risks.

#### Video, storage, and performance

**79. What is the difference between trimming and re-encoding?**

Trimming selects a time range. Stream-copy trimming can be fast but may be
limited by keyframes and can preserve inconsistent codecs/resolutions.
Re-encoding decodes and encodes the selected range, allowing consistent crop,
resolution and audio output at additional CPU cost.

**80. What do the crop modes do?**

The 9:16 and square modes scale to fill the target dimensions and crop the
excess. The `full` mode scales to fit within the target and pads unused space
with black. This trades cropping offscreen content against letterboxing.

**81. What does `+faststart` do for MP4?**

It moves MP4 metadata needed to begin playback toward the start of the file,
which can improve progressive playback before the whole file is downloaded.
It does not reduce the encoded file size by itself.

**82. Why enforce a maximum video duration and size?**

Limits bound processing time, upload bandwidth, storage, and abuse potential.
The client offers constraints for user experience, but the server checks them
again because requests can bypass the UI. The source upload and processed
output can have separate size limits.

**83. Why use a random R2 object key instead of a user-provided filename?**

A generated UUID key avoids collisions and prevents user-controlled filenames
from becoming storage paths. The original filename is not a trustworthy unique
identifier and can contain awkward or unsafe characters.

**84. What is a temporary or staged audio upload?**

The client first uploads soundtrack audio to a temporary server path. The
server stores an in-memory ID associated with the creating account and expiry;
the later reel upload must present that ID from the same account before the
audio is used. This avoids re-uploading music in the same publish flow, but
in-memory staging is lost on restart and needs shared storage to scale.

**85. Why might you serve video directly from R2 rather than proxying through Node?**

Object storage is designed to serve large assets and avoids using API process
bandwidth and memory for every playback. Signed URLs let the client fetch the
object directly for a limited time. The API still controls which object key it
signs.

**86. How would you reduce video-processing load?**

Limit concurrent FFmpeg jobs and upload sizes, move processing to a worker
queue, tune resolution/bitrate/preset to product needs, and measure queue
wait/processing time. Direct uploads can reduce API bandwidth but still need
trusted validation and a processing worker.

#### Deployment and operations

**87. What is the purpose of the health endpoint?**

The platform can check whether the process/API is responding and decide if the
instance is healthy. A simple HTTP health check does not necessarily prove
every dependency or user flow works; dependency-aware readiness checks should
be designed carefully so transient DB issues are visible without causing
restart loops.

**88. What does Nginx do in the Oracle deployment?**

Nginx sits in front of Node, terminates HTTPS, and proxies API plus
Socket.IO/WebSocket traffic to the local Node port. This lets the public
firewall expose standard web ports while Node stays behind the reverse proxy.

**89. What are environment variables used for?**

They provide deployment-specific configuration such as database URLs, session
secrets, R2 credentials, email keys, and API ports without hardcoding them in
source. Sensitive values must remain server-side; public Expo variables are
embedded in the client and must not contain secrets.

**90. What could go wrong with the database connection pool?**

Too many concurrent connections can exceed a provider's limit; a pooler may
also require a connection string configured for transaction pooling. The repo
documents separate application and migration URLs. Monitor connection errors
and pool saturation, and use the provider's recommended Prisma settings.

**91. Why can a free server have a cold start?**

Some free hosting plans stop an idle process to save resources. A later request
has to start the service again, causing a delay. In-memory chat/OTP state is
also lost when the process stops, which is a product and reliability concern,
not just a latency concern.

**92. Why should secrets not be included in the APK?**

Mobile binaries can be inspected, so a key embedded in the app can be extracted
and reused by an attacker. The app may contain a public API URL, but database,
R2, email, and signing secrets belong in backend/server-side credential
management.

#### Testing and reasoning

**93. What is a unit test in this project?**

A unit test checks a relatively isolated function or module, such as token
verification or a matchmaking state transition. It can use fake sockets or a
test database object so the test focuses on logic without deploying the whole
service.

**94. What is an integration test, and what is still missing?**

An integration test checks multiple real components together—for example, an
API route with a real test PostgreSQL database and authentication middleware.
The repo has focused unit/module tests; a disposable-database end-to-end test
suite and load tests would give additional confidence.

**95. How do tests prove a tampered session is rejected?**

The test changes part of the signed token while leaving its signature
unchanged, then checks that verification returns no claims. This verifies the
integrity check, though it does not replace tests for every expiration, missing
secret, malformed payload, and account-deletion case.

**96. What would you test for the chat queue?**

Enqueue two distinct users and verify exactly one match; ensure the same user
cannot occupy the queue twice or match themselves; test pending cancellation,
disconnect cleanup, leaving an active room, and retrying with only the previous
partner available. Include a check that match payloads do not disclose
internal account IDs.

**97. What would you test for reel comments?**

Test empty/oversized content, nonexistent reel, valid root comment, reply to a
valid root, reply to a nonexistent or cross-reel parent, notification creation
for another author, and no self-notification. Also test pagination boundaries
and deduplication between optimistic and broadcast comments.

**98. What makes a good regression test?**

It captures the failure condition that motivated the fix and asserts the
expected behavior at the right boundary. A useful test should fail before the
fix, pass after it, be deterministic, and avoid depending on unrelated
production services.

**99. How would you investigate a report that “the reel upload is stuck”?**

Trace the phases separately: client selection/permissions, multipart progress,
HTTP response, server temporary file, FFmpeg exit/diagnostics, processed size,
R2 upload, DB insert, then feed refresh. Use request IDs/timestamps and logs
without logging credentials or private content; reproduce with a small test
video if possible.

**100. If an interviewer challenges a claim you made, what should you do?**

Clarify exactly what the code currently guarantees, point to the responsible
component or test, and acknowledge limits. It is stronger to say “I have not
measured that yet” or “this is a follow-up improvement” than to defend an
unsupported claim.

## 11. Behavioral preparation worksheet

Before the interview, write a truthful 3–5 sentence answer for each:

1. What did **you** personally implement?
2. What was the hardest bug? What evidence proved the root cause?
3. What design decision did you make and what alternatives did you consider?
4. What did you test manually vs. automatically?
5. What feature or deployment issue did you simplify, and why?
6. What would you change with one more week?
7. What did you learn from a failed approach or code review?

Use concrete names from the repository and a measurable result only if you have
evidence. Never claim a production user count, latency improvement, security
guarantee, or uptime figure without measurements.

## 12. Quick revision checklist

- [ ] Explain REST vs Socket.IO and the shared HTTP server.
- [ ] Draw registration → OTP → password hash → signed session → protected API.
- [ ] Draw queue → reservation → room → relay → cleanup for chat.
- [ ] State the exact reason chat is ephemeral and its privacy limitations.
- [ ] Explain the video upload/FFmpeg/R2/PostgreSQL sequence and failure gap.
- [ ] Explain cursor pagination with `(createdAt, id)` and `limit + 1`.
- [ ] Explain the composite like key and transaction/row lock.
- [ ] Distinguish local JSON mode from deployed PostgreSQL/R2 mode.
- [ ] Name the in-memory state and explain why it limits horizontal scaling.
- [ ] Name the tests you personally ran and what assertions they make.
- [ ] Prepare one real challenge and one realistic next improvement.

## 13. Commands and further reading

From `server/`:

```powershell
npm run dev
node --test src/*.test.js
```

The local command sets local mode and does not use production database,
Cloudflare R2, Brevo email or push credentials. `npm start` applies Prisma
migrations before starting the deployed server; do not use it casually against
a production database.

Further reading:

- [`README.md`](./README.md) — app setup and deployment instructions.
- [`SAFETY-AND-PRIVACY.md`](./SAFETY-AND-PRIVACY.md) — user-facing privacy
  behavior and its limits.
- [`server/prisma/schema.prisma`](./server/prisma/schema.prisma) — schema and
  indexes.
- [`server/src/matchmaker.test.js`](./server/src/matchmaker.test.js) —
  matchmaking behavior tests.
- [`server/src/userAuth.test.js`](./server/src/userAuth.test.js) — session
  verification tests.
- [`server/src/videoProcessor.test.js`](./server/src/videoProcessor.test.js) —
  media/audio processing tests.
