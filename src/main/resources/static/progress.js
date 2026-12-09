/*
 * When each deck was last gone through without a single mistake, per mode. The deck tabs are
 * coloured by it, so the decks that have gone longest without revision stand out.
 *
 * Like the write deck, this lives in the browser and on the server at once: the browser's
 * copy is what the tabs are drawn from, the server's is what makes the phone and the desktop
 * agree. A clean run cannot be taken back, so agreeing is simple - for every deck and mode
 * the later moment wins.
 */

import { apiUrl } from './api.js';

const STORAGE_KEY = 'flashcards.progress';

const DAY_MS = 24 * 60 * 60 * 1000;

/** How old a clean run may be before the deck stops counting as fresh, then as merely due. */
const FRESH_DAYS = 7;
const DUE_DAYS = 14;

/**
 * A deck counts as revised only once it has been done clean in every one of these - both
 * ways round, since recognising a word and recalling it are separate skills.
 */
export const REVIEW_MODES = ['to-ru', 'to-thai'];

/** Deck name -> mode -> when it was last finished clean, in milliseconds since the epoch. */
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

/** @returns when the deck was last finished clean in this mode, or 0 if it never was. */
export function lastCleanPass(deckName, mode) {
	const at = passes[deckName] && passes[deckName][mode];
	return typeof at === 'number' ? at : 0;
}

/** @returns how many whole days ago that moment was. */
export function daysSince(at) {
	return Math.floor((Date.now() - at) / DAY_MS);
}

/**
 * How the deck stands: 'fresh' when every review mode was done clean within the week, 'due'
 * within two, 'stale' beyond that or never. The oldest of the runs decides, so one mode
 * cannot carry the other.
 */
export function reviewStatus(deckName) {
	const oldest = Math.min(...REVIEW_MODES.map((mode) => lastCleanPass(deckName, mode)));
	const age = Date.now() - oldest;
	if (age <= FRESH_DAYS * DAY_MS) {
		return 'fresh';
	}
	return age <= DUE_DAYS * DAY_MS ? 'due' : 'stale';
}

/** A session ended with no mistakes. Only the review modes are kept track of. */
export function recordCleanPass(deckName, mode) {
	if (REVIEW_MODES.indexOf(mode) === -1) {
		return;
	}
	passes[deckName] = { ...passes[deckName], [mode]: Date.now() };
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
		const modes = remote[deckName];
		if (!modes || typeof modes !== 'object') {
			return;
		}
		Object.keys(modes).forEach((mode) => {
			if (typeof modes[mode] === 'number' && modes[mode] > lastCleanPass(deckName, mode)) {
				passes[deckName] = { ...passes[deckName], [mode]: modes[mode] };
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
 * Trades this device's clean runs for the shared set. The whole set goes up every time,
 * which is what makes it safe to lose a request - the next one says the same thing again.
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
