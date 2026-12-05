'use strict';

/**
 * Loads every game content file from server/data at startup.
 * There is no database: edit these files and restart the server to change content.
 * Malformed entries are skipped (and logged) instead of crashing the server.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

function readJsonArray(file) {
  const full = path.join(DATA_DIR, file);
  try {
    const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
    if (!Array.isArray(parsed)) {
      console.warn(`[data] ${file}: expected a JSON array, got ${typeof parsed}. Using an empty deck.`);
      return [];
    }
    return parsed;
  } catch (err) {
    console.warn(`[data] ${file}: could not be read (${err.message}). Using an empty deck.`);
    return [];
  }
}

const isText = (v) => typeof v === 'string' && v.trim().length > 0;

function keepValid(file, items, check) {
  const out = [];
  items.forEach((item, i) => {
    const problem = check(item);
    if (problem) console.warn(`[data] ${file} entry #${i + 1} skipped: ${problem}`);
    else out.push(item);
  });
  if (out.length === 0) console.warn(`[data] ${file} has no usable entries: games using it cannot start.`);
  return out;
}

function loadHeadsUp() {
  const file = 'headsUpWords.json';
  return keepValid(file, readJsonArray(file), (c) => {
    if (!c || typeof c !== 'object') return 'not an object';
    if (!isText(c.word)) return 'missing "word"';
    if (!Array.isArray(c.taboo) || !c.taboo.every(isText)) return '"taboo" must be a list of words';
    return null;
  }).map((c) => ({ word: c.word.trim(), taboo: c.taboo.map((t) => t.trim()) }));
}

function loadSpy() {
  const file = 'spyWords.json';
  return keepValid(file, readJsonArray(file), (c) => {
    if (!c || typeof c !== 'object') return 'not an object';
    if (!isText(c.word)) return 'missing "word"';
    if (!isText(c.category)) return 'missing "category"';
    return null;
  }).map((c) => ({ word: c.word.trim(), category: c.category.trim() }));
}

function loadStrings(file) {
  return keepValid(file, readJsonArray(file), (s) => (isText(s) ? null : 'must be a non-empty string')).map((s) =>
    s.trim()
  );
}

function loadDictionary() {
  const file = 'dictionary.txt';
  try {
    const words = fs
      .readFileSync(path.join(DATA_DIR, file), 'utf8')
      .split(/\r?\n/)
      .map((w) => w.trim().toLowerCase())
      .filter((w) => /^[a-z]+$/.test(w));
    if (words.length === 0) console.warn(`[data] ${file} is empty: dictionary checks are disabled.`);
    return new Set(words);
  } catch (err) {
    console.warn(`[data] ${file} could not be read (${err.message}): dictionary checks are disabled.`);
    return new Set();
  }
}

function loadAll() {
  const data = {
    headsUp: loadHeadsUp(),
    spy: loadSpy(),
    hotSeatQuestions: loadStrings('hotSeatQuestions.json'),
    challenges: loadStrings('challenges.json'),
    confessionPrompts: loadStrings('whoSaidThatPrompts.json'),
    dictionary: loadDictionary(),
  };
  console.log(
    `[data] loaded: ${data.headsUp.length} Heads Up cards, ${data.spy.length} spy words, ` +
      `${data.hotSeatQuestions.length} hot seat questions, ${data.challenges.length} challenges, ` +
      `${data.confessionPrompts.length} confession prompts, ${data.dictionary.size} dictionary words`
  );
  return data;
}

module.exports = { loadAll };
