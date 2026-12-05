# Word Game House

Six party word games for friends. Everyone plays on their own phone. One person creates a room, and the
others join with its 4-letter code or a shared link. Players can be in the same place, talking out loud, or apart.
The app handles secret words, turns, timers, votes and scores.

| Game | Players (plus the GM) | What happens |
|---|---|---|
| 🔤 Last Letter, First Word | 2+ | Each word starts with the last letter of the previous word. No repeats. Run out of time and you're out. |
| 📖 One-Word Story | 2+ | Build a story one word each, then vote for the funniest. |
| 🕵️ Spy Game | 3+ | Everyone gets the secret word except the spy. Give close words, then vote out the spy. |
| 🤫 Who Said That? | 3+ | Anonymous confessions. Guess who wrote each one. |
| 🙆 Heads Up | 4+ | Two teams. Describe the word without saying it or any of its banned close words. |
| 🔥 Hot Seat | 2+ | 60 seconds of questions. Answer honestly or take a challenge. |

## Game master (umpire)
The person who creates the room is the **game master (GM)**. The GM **never plays**: they aren't dealt in, don't take turns,
don't vote, and don't count toward a game's minimum number of players. The GM is the umpire:
- **Sees every secret:** the spy and the secret word, the Heads Up card, who wrote each confession, and who voted for whom.
- **Judges:** taps ✅ Got it / ❌ Foul in Heads Up, rules on the spy's guess, rejects a bad word in Last Letter (its player is knocked out),
  and forces a challenge in Hot Seat when someone dodges a question.
- **Gives every point:** nothing scores automatically. A 🏅 points panel (−1 / +1 / +2 / +3 per player) is open during every game,
  with one-tap suggestions for the current turn (for example "+1 to each correct guesser"). Each suggestion can be applied once. Every award is announced to all players.
- **Runs the clock:** sets every timer before a game with − / +, a preset, or **Off**. During a game: ⏸ Pause / ▶ Resume, **+10s**, ⏭ skip the current step,
  ⚙ change timers (changes apply from the next turn), ✕ End. When a timer is Off, the GM moves the game on with ⏭.
- The GM role can be passed to another player between games (player list → ⋯). If the GM leaves during a game, the game stops,
  so the new GM never sees secrets from a round they were playing in.

## Play modes
There are three ways to play. On the home screen, **✨ Create a new room** gives the first two, and the GM switches between them in the lobby. **🧑‍⚖️ GM only** is a separate button.
- **📱 Online:** everyone plays on their own phone (typing words, voting, tapping turns).
- **🗣 Offline (in person):** everyone plays out loud and the **GM's device runs the game**. Players' phones only watch: whose turn it is,
  the timer, results and totals, plus their own secret where a game needs one.

| Game | Offline flow |
|---|---|
| Heads Up | Everyone sees which team is up → the GM taps Start, sees the word and its close words and shows them to the clue-giver; the timer runs → when time's up the GM marks Got it / Missed → everyone sees the result and the totals → the next team plays. One word per round. Settings: round time, rounds, team points per word. |
| Spy Game | Phones show each player's role. Clues are spoken out loud and the GM moves the turn on. Vote by hand, then the GM taps who was voted out: the spy means the group wins; anyone else is out and the rest go again; if only 2 are left, the spy wins. |
| Who Said That? | Players type confessions on their phones (the only typing in offline mode). Authors are hidden from everyone but the GM. Each confession is shown, the room argues, then the GM reveals the author. |
| Last Letter, First Word | Players say words out loud. The GM types them in (they're still checked) or knocks the player out. |
| One-Word Story | Players say one word each and the GM types it in. The room picks the funniest story out loud and the GM crowns it. |
| Hot Seat | Questions are asked out loud. The GM starts each seat and records a challenge, chosen or forced. Phones still suggest questions. |

### 🧑‍⚖️ GM only (just the GM's phone)
Nobody else needs a phone and nothing goes online: no room code, no sockets, no server calls during play.
- The GM adds the players by name in the lobby.
- The games play exactly like the offline versions above, run from the GM's device.
- When a player needs their own screen (to see the spy card, or to type a Who Said That? confession), the GM taps their name under **📱 Show a player their screen**. A cover screen asks for the phone to be handed over. The player sees only their own view, then taps **✋ Done**. A second cover keeps the GM's screen, with all its secrets, hidden until the GM takes the phone back.
- The room is saved in the browser (localStorage), so a refresh or a closed tab picks up where it left off. **End session** deletes it.
- Once the page has loaded, the game keeps working with no connection at all.

How it works: [`server/local-bundle.js`](server/local-bundle.js) packs the same rules code the servers run ([`server/core/`](server/core/) and [`server/games/`](server/games/)) and the content files into `public/local/` for the browser. It runs on every server start, in the Docker build and as Vercel's build command (`npm run build` does it by hand). `public/local/` is generated, so it isn't committed.

### 📲 Install it (works offline)
The site is an installable app (PWA):
- **Android / Chrome / Edge:** tap **📲 Install the app** on the home screen, or use the browser's menu → *Install app*.
- **iPhone / iPad (Safari):** tap **Share → Add to Home Screen**.

Once installed (or just visited once), it opens with no connection. Rooms need the server, so the home screen then says so, but **🧑‍⚖️ GM only works fully offline**: all six games, the cards and the Last Letter dictionary are stored on the phone.

How it works:
- [`public/sw.js`](public/sw.js) is a service worker. It caches the app and GM-only mode's files when the page is first opened.
- It is network-first: when online you always get the latest version, so there's nothing to bump when you deploy.
- Live rooms (`/api`, Socket.IO) are never cached.
- [`public/manifest.webmanifest`](public/manifest.webmanifest) and [`public/icons/`](public/icons/) make the app installable.

Service workers only run on **HTTPS** (Vercel and Cloud Run) or `localhost`. Opening the dev server by IP on your Wi-Fi (`http://192.168…`) works, but without install or offline support.

## Run locally
```bash
npm install
npm start            # http://localhost:3000  (PORT=xxxx to change)
npm test             # all test suites (see "Tests" below)
```
To try it alone, open several browser windows, using an incognito window for each extra player (one window is the GM).
For friends on the same Wi-Fi, use `http://<your-computer-ip>:3000`. For friends elsewhere, use a tunnel (`cloudflared tunnel --url http://localhost:3000`) or deploy.

## Game content
Words, cards, questions and challenges are plain files in [`server/data/`](server/data/). There is no database.
See [server/data/README.md](server/data/README.md) for the formats.
On GCP, rooms and scores live in memory only, so a server restart clears them. On Vercel they live in Redis for 12 hours.

## Choosing the infrastructure: `IS_GCP`
The game logic ([`server/core/`](server/core/) and [`server/games/`](server/games/)) is shared, and both setups use Socket.IO. What differs is where rooms live:

| `IS_GCP` | Used on | How it works | Needs |
|---|---|---|---|
| `true` | Cloud Run and local (`npm start`) | One long-running server: rooms in memory, timers on the server | nothing |
| `false` | Vercel | Socket.IO on Vercel's own WebSockets ([`api/socket.js`](api/socket.js)). Rooms are in Redis, and Redis also links Vercel's function instances so every player gets live updates. Phones send a "tick" when a countdown ends. | `REDIS_URL` |

`npm start` and [`cloudbuild.yaml`](cloudbuild.yaml) both set `IS_GCP=true`. If it is unset, it is `false` on Vercel and `true` everywhere else.
The browser asks `/api/config` how to connect, so nothing in the client needs changing.

All settings are listed in [`.env.example`](.env.example). Copy it to `.env` for local runs (`.env` is git-ignored and never deployed).

Run either setup locally:
```bash
npm run start:gcp      # same as npm start: rooms in memory, nothing else needed
npm run start:vercel   # the Vercel setup; needs REDIS_URL in .env (a local redis-server works)
```

Tests:
```bash
npm run smoke          # all six games, GCP setup
npm run smoke:vercel   # the same 186 checks on the Vercel setup: two server processes ("instances")
                       # sharing a local Redis (redis://127.0.0.1:6379), players split between them
npm run test:vercel    # the Vercel request logic with in-memory fakes (no Redis needed)
npm run test:local     # GM-only mode: runs the browser bundle in a sandbox and plays through it
npm test               # test:local + test:vercel + smoke
```

## Deploy to Vercel
WebSockets run on Vercel Functions (Fluid compute, on by default for new projects). The only extra piece is a Redis store, which Vercel can create and connect for you.

**One-time setup** (needs the [Vercel CLI](https://vercel.com/docs/cli): `npm i -g vercel`):
```bash
npm run setup:vercel   # vercel link → vercel install upstash → vercel env pull .env
```
This links the folder to a Vercel project, creates a free Upstash Redis database and connects it to the project, so `REDIS_URL` is set automatically. It also copies the variables into your local `.env`.
If you prefer the dashboard: **Project → Storage → Create Database → Upstash Redis** (or **Redis**), then connect it to the project.

**Without Redis** the site still deploys and works, in **🧑‍⚖️ GM only** mode: the home screen hides Join and Create and offers only GM only. Connect Redis and redeploy, and online rooms appear, so you can deploy first and add Redis later.

The app needs a TCP connection string in `REDIS_URL` (or `KV_URL`), starting `rediss://`. If the integration only added `KV_REST_API_URL` / `KV_REST_API_TOKEN`, copy the database's `rediss://` URL from the Upstash console into a `REDIS_URL` variable.

**Deploy:** `vercel --prod` (or push to the linked Git repo). Leave `IS_GCP` unset. Then open `https://<your-app>/api/config`: it should show `"serverless":true`.

Notes:
- Vercel can't create the database from `vercel.json`. Storage is a Marketplace integration, so it's the one-time step above.
- Vercel closes each WebSocket when the function reaches its `maxDuration`: 300 s on Hobby (set in [`vercel.json`](vercel.json)), up to 800 s on Pro. Phones reconnect within about a second and keep their seat. Rooms are in Redis, so nothing is lost.
- Each player's socket joins only its own private Socket.IO room (`wgh:<ROOM>:<playerId>`), so secrets such as the spy's word only go to the right phone.
- Each change takes a short Redis lock on the room, so simultaneous taps never overwrite each other.
- Rooms expire from Redis 12 hours after the last change. Upstash's free tier covers casual game nights.

## Deploy to Google Cloud Run
[`cloudbuild.yaml`](cloudbuild.yaml) runs four steps in a single project and region:
1. **build** the image, tagged with the build ID
2. **push** the image to Artifact Registry
3. **deploy** it to Cloud Run as a new revision that gets no traffic yet
4. **traffic**: move 100% of traffic to the new revision

If the new revision fails to start, the build stops at step 3 and the previous revision keeps serving players.

### One-time setup
```bash
PROJECT=my-project REGION=europe-west1
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com --project=$PROJECT
gcloud artifacts repositories create games --repository-format=docker --location=$REGION --project=$PROJECT

# Let Cloud Build deploy. Grant these to the service account your builds run as.
# Recent projects use the Compute Engine default SA; older projects use <number>@cloudbuild.gserviceaccount.com.
SA="$(gcloud projects describe $PROJECT --format='value(projectNumber)')-compute@developer.gserviceaccount.com"
for ROLE in roles/run.admin roles/iam.serviceAccountUser roles/artifactregistry.writer roles/logging.logWriter; do
  gcloud projects add-iam-policy-binding $PROJECT --member="serviceAccount:$SA" --role=$ROLE
done
```

### Deploy
```bash
gcloud builds submit --project=$PROJECT --config cloudbuild.yaml \
  --substitutions=_PROJECT_ID=$PROJECT,_REGION=$REGION
```
Optional substitutions: `_REPO` (default `games`) and `_SERVICE` (default `word-game-house`).
On a Cloud Build trigger, set the same values under the trigger's substitution variables.

### Why the Cloud Run flags
- `--timeout=3600`: a WebSocket connection is cut after the request timeout (60 min max). Socket.IO reconnects automatically, and the player keeps their seat.
- `--max-instances=1`: rooms live in one server's memory, so every player has to reach the same instance.
- `--min-instances=1`: stops Cloud Run from shutting the instance down when idle, which would wipe the rooms. This keeps one small instance running all the time.
- `--session-affinity` and `--concurrency=250`: each open socket counts as a request in progress.
