'use strict';

// Order here is the order games appear in the lobby.
const list = [
  require('./lastLetter'),
  require('./oneWordStory'),
  require('./spy'),
  require('./whoSaidThat'),
  require('./headsUp'),
  require('./hotSeat'),
];

const GAMES = {};
for (const g of list) GAMES[g.id] = g;

module.exports = GAMES;
