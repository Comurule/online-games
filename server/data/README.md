# Game content files

Everything the games deal out comes from the files in this folder. There is no database.
Edit a file and restart the server (or redeploy on Cloud Run) to apply changes.

If an entry is malformed, the server skips it and logs a warning at startup. One typo won't stop the server.
Within a session, cards are dealt without repeats until the deck runs out. Then the deck is reshuffled.

## headsUpWords.json: Heads Up cards
```json
[
  { "word": "Pizza", "taboo": ["cheese", "slice", "Italy", "pepperoni"] }
]
```
- `word`: the word the clue-giver describes.
- `taboo`: the banned "close" words the clue-giver must not say. Use 3 to 5 words.

## spyWords.json: Spy Game words
```json
[
  { "category": "Food", "word": "Pizza" }
]
```
- Everyone sees `category`, the spy included. Everyone except the spy sees `word`.

## hotSeatQuestions.json: Hot Seat question ideas
A JSON array of strings. Players asking questions see these as suggestions.

## challenges.json: Hot Seat challenges
A JSON array of strings. One is drawn when the player in the hot seat taps **Take a challenge**.

## whoSaidThatPrompts.json: Who Said That? writing prompts
A JSON array of strings. These are shown as ideas while players write their confessions.

## dictionary.txt: Last Letter, First Word dictionary
One lowercase word per line. A word that isn't in this list is rejected
(the game master can switch this check off in the game's settings).
To allow a word, add it on a new line.
