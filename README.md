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

## Online vs offline mode
The GM picks the mode in the lobby between games:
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

## Run locally
```bash
npm install
npm start            # http://localhost:3000  (PORT=xxxx to change)
npm run smoke        # automated end-to-end test of all six games (a GM + 4 simulated players)
```
To try it alone, open several browser windows, using an incognito window for each extra player (one window is the GM).
For friends on the same Wi-Fi, use `http://<your-computer-ip>:3000`. For friends elsewhere, use a tunnel (`cloudflared tunnel --url http://localhost:3000`) or deploy.

## Game content
Words, cards, questions and challenges are plain files in [`server/data/`](server/data/). There is no database.
See [server/data/README.md](server/data/README.md) for the formats.
Rooms and scores live in memory only, so a server restart clears them.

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
