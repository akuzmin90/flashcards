/*
 * When each deck was last gone through to the end, per mode - and when it was last done so
 * well enough, and without a single mistake. The deck tabs are coloured by it, so the decks
 * that have gone longest without revision stand out.
 *
 * Like the write deck, this lives in the browser and on the server at once: the browser's
 * copy is what the tabs are drawn from, the server's is what makes the phone and the desktop
 * agree. A finished run cannot be taken back, so agreeing is simple - for every deck and kind
 * of run the later moment wins.
 */

import { apiUrl } from './api.js';

const STORAGE_KEY = 'flashcards.progress';

const DAY_MS = 24 * 60 * 60 * 1000;

/** How old a run may be and still count: a week for most purposes, two for a good one. */
const FRESH_DAYS = 7;
const DUE_DAYS = 14;

/**
 * The share of wrong answers a run must stay under to count as good - the same share the
 * results screen turns into its accuracy figure. A slip or two in a long deck is not a
 * reason to call the deck unlearned; in a deck of under twenty words any mistake still is.
 */
export const GOOD_BELOW = 0.05;

/**
 * A deck counts as revised only once it has been gone through in every one of these - both
 * ways round, since recognising a word and recalling it are separate skills.
 */
export const REVIEW_MODES = ['to-ru', 'to-thai'];

/**
 * A clean run is filed under the mode's name alone; one with mistakes under the mode's name
 * with one of these on the end, by whether there were few enough of them for it to be good
 * all the same. The server only ever sees the three as different keys.
 */
const NEAR = ':near';
const FLAWED = ':any';

/** Deck name -> kind of run -> when one last finished, in milliseconds since the epoch. */
let passes = load();

const listeners = [];

function load() {
	try {
		const stored = JSON.parse(localStorage.getItem(STORAGE_KEY));
		return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
	}
	catch (error) {
		// Private windows and blocked site data throw rather than return nothing.
		return {};
	}
}

function save() {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(passes));
	}
	catch (error) {
		// Storage can be full or forbidden; the colours still work for this session.
	}
}

function notify() {
	listeners.forEach((listener) => listener());
}

function held(deckName, key) {
	const at = passes[deckName] && passes[deckName][key];
	return typeof at === 'number' ? at : 0;
}

/** @returns when the deck was last finished clean in this mode, or 0 if it never was. */
export function lastCleanPass(deckName, mode) {
	return held(deckName, mode);
}

/** @returns when it was last finished clean or nearly so in this mode, or 0 if never. */
export function lastGoodPass(deckName, mode) {
	return Math.max(held(deckName, mode), held(deckName, mode + NEAR));
}

/** @returns when the deck was last finished in this mode, however well, or 0 if never. */
export function lastPass(deckName, mode) {
	return Math.max(lastGoodPass(deckName, mode), held(deckName, mode + FLAWED));
}

/** @returns how many whole days ago that moment was. */
export function daysSince(at) {
	return Math.floor((Date.now() - at) / DAY_MS);
}

/** Whether every review mode has such a run no more than this many days back. */
function allWithin(deckName, days, last) {
	const oldest = Math.min(...REVIEW_MODES.map((mode) => last(deckName, mode)));
	return Date.now() - oldest <= days * DAY_MS;
}

/**
 * How the deck stands: 'fresh' when every review mode had a good run within the week; 'due'
 * when they were all done within the week but not all well, or all well within two weeks;
 * 'stale' otherwise, never included. The oldest of the runs decides, so one mode cannot
 * carry the other.
 */
export function reviewStatus(deckName) {
	if (allWithin(deckName, FRESH_DAYS, lastGoodPass)) {
		return 'fresh';
	}
	return allWithin(deckName, FRESH_DAYS, lastPass) || allWithin(deckName, DUE_DAYS, lastGoodPass)
		? 'due'
		: 'stale';
}

/** Which kind of run it was, going by how many of the answers given were wrong. */
function kindOf(mode, mistakes, answers) {
	if (mistakes === 0) {
		return mode;
	}
	return mode + (mistakes / answers < GOOD_BELOW ? NEAR : FLAWED);
}

/** A session ran to its end, however well. Only the review modes are kept track of. */
export function recordPass(deckName, mode, mistakes, answers) {
	if (REVIEW_MODES.indexOf(mode) === -1) {
		return;
	}
	passes[deckName] = { ...passes[deckName], [kindOf(mode, mistakes, answers)]: Date.now() };
	save();
	notify();
	syncProgress();
}

/** Called whenever the standing of some deck may have changed - news, or just time passing. */
export function onProgressChanged(listener) {
	listeners.push(listener);
}

/* ---------- keeping the devices together ---------- */

/**
 * Folds the server's answer into what is held here rather than replacing it: a run finished
 * while the request was in the air is not in the answer, and must not be lost to it.
 */
function absorb(remote) {
	let changed = false;
	Object.keys(remote).forEach((deckName) => {
		const runs = remote[deckName];
		if (!runs || typeof runs !== 'object') {
			return;
		}
		Object.keys(runs).forEach((key) => {
			if (typeof runs[key] === 'number' && runs[key] > held(deckName, key)) {
				passes[deckName] = { ...passes[deckName], [key]: runs[key] };
				changed = true;
			}
		});
	});
	return changed;
}

/** Syncs run one at a time: two at once would race to tell the server the same thing. */
let queue = Promise.resolve();

function request() {
	return fetch(apiUrl('api/progress'), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(passes)
	}).then((response) => {
		if (!response.ok) {
			throw new Error('HTTP ' + response.status);
		}
		return response.json();
	}).then((merged) => {
		if (merged && typeof merged === 'object' && absorb(merged)) {
			save();
			notify();
		}
	}).catch(() => {
		// Offline, or the server is down. The runs stay where they are and go up with the
		// next sync; nothing here is lost by waiting.
	});
}

/**
 * Trades this device's runs for the shared set. The whole set goes up every time, which is
 * what makes it safe to lose a request - the next one says the same thing again.
 */
export function syncProgress() {
	queue = queue.then(request);
	return queue;
}

// Coming back to the page is when another device may have news - and when enough time may
// have gone by for a deck to have slipped from fresh to due on its own.
document.addEventListener('visibilitychange', () => {
	if (!document.hidden) {
		notify();
		syncProgress();
	}
});
