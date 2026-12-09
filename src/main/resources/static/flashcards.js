/* Vocabulary trainer: three modes, four kinds of card. */

import { canSpeak, isSoundOn, onVoicesChanged, speak, speakTranslation, stopSpeaking } from './audio.js';
import { everyWord, loadDecks } from './decks.js';
import {
	GOOD_BELOW, REVIEW_MODES, daysSince, lastCleanPass, lastGoodPass, lastPass, onProgressChanged, recordPass,
	reviewStatus, syncProgress
} from './progress.js';
import { WRITE_DECK, isMarked, onWriteChanged, syncWrite, toggleMark, writeWords } from './write.js';

/** Placeholder a lone combining mark is drawn on, so it is visible on its own tile. */
const DOTTED_CIRCLE = '◌';

/*
 * Which kinds of card each mode draws from. "to-thai" drops the card that shows the Thai
 * side, so the word always has to be recalled rather than recognised; "to-ru" is the
 * reverse - always the Thai side, translated back.
 */
const CARD_MODES = {
	easy: ['show-thai', 'show-english'],
	'to-ru': ['show-thai'],
	// Nothing but the letter builder. A word whose Thai contains a space cannot be built
	// from squares, so pickCardMode falls back to asking for it in writing instead.
	let: ['build-thai'],
	'to-thai': ['show-english'],
	// Kept for the typing cards, though no tab currently offers it.
	hard: ['show-thai', 'show-english', 'build-thai', 'type-thai'],
	// Nothing but the keyboard: the translation is shown and the Thai is typed out. The write
	// deck runs on this too, since spelling words out by hand is the whole point of it.
	wrt: ['type-thai'],
	// Hands-free: always the Thai side, read out and then answered by the app itself.
	auto: ['show-thai']
};

/** The mode the write deck imposes on itself, whichever tab was last chosen. */
const WRITE_MODE = 'wrt';

/** Breath between the translation and the next word. */
const AUTO_PAUSE_MS = 1300;

/** Each step lasts at least this long, so a muted or voiceless run does not race past. */
const AUTO_MIN_STEP_MS = 1100;

/** Card modes with an objectively right answer — no need to ask the user how they did. */
const AUTO_GRADED = ['build-thai', 'type-thai'];

const el = {
	tabs: document.getElementById('tabs'),
	deckTabs: document.getElementById('deck-tabs'),

	cardScreen: document.getElementById('card-screen'),
	resultsScreen: document.getElementById('results-screen'),
	errorScreen: document.getElementById('error-screen'),
	errorMessage: document.getElementById('error-message'),

	statCorrect: document.getElementById('stat-correct'),
	statIncorrect: document.getElementById('stat-incorrect'),
	statRemaining: document.getElementById('stat-remaining'),
	statTotal: document.getElementById('stat-total'),
	progressBar: document.getElementById('progress-bar'),

	questionThai: document.getElementById('question-thai'),
	questionTranscription: document.getElementById('question-transcription'),
	questionEnglish: document.getElementById('question-english'),
	sayQuestion: document.getElementById('say-question'),
	questionTools: document.getElementById('question-tools'),
	markQuestion: document.getElementById('mark-question'),
	copyQuestion: document.getElementById('copy-question'),

	answer: document.getElementById('answer'),
	answerThai: document.getElementById('answer-thai'),
	answerTranscription: document.getElementById('answer-transcription'),
	answerEnglish: document.getElementById('answer-english'),
	sayAnswer: document.getElementById('say-answer'),
	answerTools: document.getElementById('answer-tools'),
	markAnswer: document.getElementById('mark-answer'),
	copyAnswer: document.getElementById('copy-answer'),

	builder: document.getElementById('builder'),
	slots: document.getElementById('slots'),
	pool: document.getElementById('pool'),
	typing: document.getElementById('typing'),
	input: document.getElementById('answer-input'),
	grade: document.getElementById('grade'),

	btnShow: document.getElementById('btn-show'),
	btnGiveUp: document.getElementById('btn-giveup'),
	btnNext: document.getElementById('btn-next'),
	btnAuto: document.getElementById('btn-auto'),
	verdict: document.getElementById('verdict'),
	btnCorrect: document.getElementById('btn-correct'),
	btnIncorrect: document.getElementById('btn-incorrect'),
	hint: document.getElementById('hint'),

	resultCorrect: document.getElementById('result-correct'),
	resultIncorrect: document.getElementById('result-incorrect'),
	resultTotal: document.getElementById('result-total'),
	resultsSubtitle: document.getElementById('results-subtitle'),
	btnRestart: document.getElementById('btn-restart')
};

const state = {
	mode: 'easy',
	/** What the server sent, untouched; state.decks is this plus the write deck. */
	serverDecks: [],
	decks: [],
	deckName: null,
	words: [],
	deck: [],
	current: null,
	/** The current word still counts towards "words left" until it is resolved. */
	pending: false,
	cardMode: 'show-english',
	revealed: false,
	wasCorrect: false,
	gaveUp: false,
	build: null,
	correct: 0,
	incorrect: 0
};

/*
 * Auto mode runs a sequence of awaits per card, so there is always one in flight. This token
 * is bumped whenever that run must stop - a new session, a mode or deck change, leaving the
 * tab, pausing - and every step checks it before continuing. Without it a cancelled run would
 * talk over its successor and answer a card that is no longer on screen.
 */
let autoRun = 0;
let autoPaused = false;

/**
 * The write deck answers to no mode tab - being in it is a mode of its own, so it wins over
 * whichever tab was last chosen and gives it back on the way out.
 */
function activeMode() {
	return state.deckName === WRITE_DECK ? WRITE_MODE : state.mode;
}

function isAuto() {
	return activeMode() === 'auto';
}

function cancelAuto() {
	autoRun++;
	stopSpeaking();
}

function delay(ms) {
	return new Promise((done) => setTimeout(done, ms));
}

/** Reads the word, reveals and reads the translation, waits, then marks it known. */
async function playAutoCard() {
	const token = ++autoRun;
	const word = state.current;
	const running = () => token === autoRun && state.current === word;

	await Promise.all([speak(word.thai, word.audio), delay(AUTO_MIN_STEP_MS)]);
	if (!running()) {
		return;
	}

	state.revealed = true;
	render();
	await Promise.all([speakTranslation(word.english), delay(AUTO_MIN_STEP_MS)]);
	if (!running()) {
		return;
	}

	await delay(AUTO_PAUSE_MS);
	if (!running()) {
		return;
	}

	// Nothing is being tested here, so every word counts as known and leaves the session.
	resolve(true);
	nextCard();
}

function toggleAutoPause() {
	if (!isAuto() || !state.current) {
		return;
	}
	autoPaused = !autoPaused;
	cancelAuto();
	if (!autoPaused) {
		// Resuming replays the current word from the start rather than mid-sentence.
		state.revealed = false;
		playAutoCard();
	}
	render();
}

/* ---------- Thai script ---------- */

/**
 * True for marks that take no width of their own — vowel signs above and below,
 * tone marks, thanthakhat. They sit on top of the preceding letter rather than
 * occupying a square of their own.
 */
function isCombining(ch) {
	const code = ch.charCodeAt(0);
	return code === 0x0E31 || (code >= 0x0E34 && code <= 0x0E3A) || (code >= 0x0E47 && code <= 0x0E4E);
}

/** Splits a word into squares: every spacing character starts one, marks join the previous. */
function decompose(word) {
	const groups = [];
	Array.from(word).forEach((ch) => {
		if (isCombining(ch) && groups.length) {
			groups[groups.length - 1].push(ch);
		}
		else {
			groups.push([ch]);
		}
	});
	return groups;
}

/** Marks within one square may be placed in any order, so compare them as a set. */
function squareKey(chars) {
	return chars.slice().sort().join('');
}

function wordKey(word) {
	return decompose(word.replace(/\s+/g, '')).map(squareKey).join('|');
}

/**
 * Two spellings of the same word. Tolerates the order marks were entered in — typing
 * a tone mark before the vowel above it gives a different string but the same word.
 */
function sameWord(typed, target) {
	return wordKey(typed) === wordKey(target);
}

function canBuild(word) {
	return !/\s/.test(word.thai) && decompose(word.thai).length > 0;
}

/* ---------- helpers ---------- */

function shuffle(items) {
	const shuffled = items.slice();
	for (let i = shuffled.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		const tmp = shuffled[i];
		shuffled[i] = shuffled[j];
		shuffled[j] = tmp;
	}
	return shuffled;
}

function setText(node, text) {
	node.textContent = text || '';
	node.hidden = !text;
}

function showScreen(screen) {
	el.cardScreen.hidden = screen !== el.cardScreen;
	el.resultsScreen.hidden = screen !== el.resultsScreen;
	el.errorScreen.hidden = screen !== el.errorScreen;
	if (screen !== el.cardScreen) {
		document.body.classList.remove('is-compact');
	}
}

function updateScoreboard() {
	const total = state.words.length;
	const remaining = state.deck.length + (state.pending ? 1 : 0);
	el.statCorrect.textContent = state.correct;
	el.statIncorrect.textContent = state.incorrect;
	el.statRemaining.textContent = remaining;
	el.statTotal.textContent = total;
	el.progressBar.style.width = total ? ((total - remaining) / total * 100) + '%' : '0%';
}

/* ---------- session ---------- */

function startSession() {
	cancelAuto();
	autoPaused = false;
	if (!state.words.length) {
		// Leave no trace of the deck last studied behind the message.
		state.deck = [];
		state.current = null;
		state.pending = false;
		state.correct = 0;
		state.incorrect = 0;
		updateScoreboard();
		// Only the write deck can be legitimately empty - it starts that way.
		showError(state.deckName === WRITE_DECK
			? 'Nothing marked for writing practice yet. Open any other deck and tap W under a word to put it here.'
			: 'This deck has no words in it.');
		return;
	}
	state.deck = shuffle(state.words);
	state.current = null;
	state.pending = false;
	state.correct = 0;
	state.incorrect = 0;
	showScreen(el.cardScreen);
	nextCard();
}

function pickCardMode(word) {
	const modes = CARD_MODES[activeMode()] || CARD_MODES.easy;
	const picked = modes[Math.floor(Math.random() * modes.length)];
	return picked === 'build-thai' && !canBuild(word) ? 'show-english' : picked;
}

function nextCard() {
	if (!state.deck.length) {
		state.current = null;
		state.pending = false;
		updateScoreboard();
		showResults();
		return;
	}
	state.current = state.deck.shift();
	state.pending = true;
	state.cardMode = pickCardMode(state.current);
	state.revealed = false;
	state.gaveUp = false;
	state.build = state.cardMode === 'build-thai' ? createBuild(state.current.thai) : null;
	el.input.value = '';
	el.input.disabled = false;
	// A tick left over from the last word would look like this one had been copied.
	clearCopied();
	render();
	// A new card starts from its question, not from wherever the last answer left the page.
	window.scrollTo({ top: 0 });
	if (state.cardMode === 'type-thai') {
		el.input.focus();
	}
	updateScoreboard();
	if (isAuto()) {
		if (!autoPaused) {
			playAutoCard();
		}
	}
	else if (state.cardMode === 'show-thai') {
		say();
	}
	else {
		stopSpeaking();
	}
}

function say() {
	if (state.current) {
		speak(state.current.thai, state.current.audio);
	}
}

/** Books the answer, but leaves the card on screen — advance() moves on. */
function resolve(isCorrect) {
	state.wasCorrect = isCorrect;
	state.pending = false;
	if (isCorrect) {
		state.correct++;
	}
	else {
		state.incorrect++;
		// Put the word back into the session, but not right away.
		const earliest = Math.min(2, state.deck.length);
		const position = earliest + Math.floor(Math.random() * (state.deck.length - earliest + 1));
		state.deck.splice(position, 0, state.current);
	}
	updateScoreboard();
}

/* ---------- the letter builder ---------- */

function createBuild(thai) {
	const squares = decompose(thai);
	const tiles = shuffle(Array.from(thai).map((ch, index) => ({
		id: index, ch: ch, combining: isCombining(ch)
	}))).map((tile, order) => {
		tile.order = order;
		return tile;
	});
	return {
		slots: squares.map(() => []),
		target: squares.map(squareKey).join('|'),
		tiles: tiles,
		cursor: null
	};
}

function isAssembled() {
	return state.build !== null && state.build.tiles.length === 0;
}

function slotChars(slot) {
	return slot.map((tile) => tile.ch);
}

function isAssemblyCorrect() {
	return state.build.slots.map((slot) => squareKey(slotChars(slot))).join('|') === state.build.target;
}

/**
 * Everything worth seeing after an answer - the revealed word, the verdict, the way forward -
 * sits at the end of the page, and revealing is what makes the page outgrow a short window.
 * So go to the bottom rather than to any one element: aiming at the button leaves the verdict
 * hidden under the pinned bar on a phone, and aiming at the verdict leaves the button off
 * screen on a desktop. A no-op when everything already fits.
 */
function scrollOutcomeIntoView() {
	window.scrollTo({ top: document.documentElement.scrollHeight });
}

/** Restarts a CSS animation that may already have played on this element. */
function replayAnimation(node, className) {
	node.classList.remove(className);
	void node.offsetWidth;
	node.classList.add(className);
}

function placeTile(tile, node) {
	const build = state.build;
	if (tile.combining) {
		// Marks have no square of their own; they land on the letter placed last.
		if (build.cursor === null || !build.slots[build.cursor].length) {
			replayAnimation(node, 'shake');
			return;
		}
		build.slots[build.cursor].push(tile);
	}
	else {
		const target = build.slots.findIndex((slot) => slot.length === 0);
		if (target === -1) {
			replayAnimation(node, 'shake');
			return;
		}
		build.slots[target].push(tile);
		build.cursor = target;
	}
	build.tiles = build.tiles.filter((candidate) => candidate.id !== tile.id);
	render();
}

function clearSlot(index) {
	const build = state.build;
	if (!build.slots[index].length) {
		return;
	}
	build.tiles = build.tiles.concat(build.slots[index]).sort((a, b) => a.order - b.order);
	build.slots[index] = [];
	render();
}

function renderBuilder() {
	const build = state.build;

	el.slots.textContent = '';
	build.slots.forEach((slot, index) => {
		const node = document.createElement('button');
		node.type = 'button';
		node.className = 'slot' + (slot.length ? ' is-filled' : '');
		node.textContent = slotChars(slot).join('');
		node.disabled = !slot.length || state.revealed;
		node.addEventListener('click', () => clearSlot(index));
		el.slots.appendChild(node);
	});
	el.slots.className = 'slots';
	if (state.revealed) {
		el.slots.classList.add(state.wasCorrect ? 'is-correct' : 'is-wrong');
	}

	el.pool.textContent = '';
	build.tiles.forEach((tile) => {
		const node = document.createElement('button');
		node.type = 'button';
		node.className = 'tile';
		node.textContent = tile.combining ? DOTTED_CIRCLE + tile.ch : tile.ch;
		node.disabled = state.revealed;
		node.addEventListener('click', () => placeTile(tile, node));
		el.pool.appendChild(node);
	});
}

/* ---------- self-graded answers ---------- */

function isAutoGraded() {
	return AUTO_GRADED.indexOf(state.cardMode) !== -1;
}

/** Whether there is enough of an answer to grade; until then the card offers Give up instead. */
function isReady() {
	if (state.cardMode === 'build-thai') {
		return isAssembled();
	}
	if (state.cardMode === 'type-thai') {
		return el.input.value.trim().length > 0;
	}
	return true;
}

function isAnswerCorrect() {
	return state.cardMode === 'build-thai'
		? isAssemblyCorrect()
		: sameWord(el.input.value, state.current.thai);
}

function renderGrade() {
	el.grade.hidden = !state.revealed || !isAutoGraded();
	el.grade.className = 'grade' + (state.wasCorrect ? ' is-correct' : ' is-wrong');
	el.grade.textContent = state.wasCorrect ? '✓ Correct' : (state.gaveUp ? '✗ Gave up' : '✗ Not quite');
}

/* ---------- rendering ---------- */

function renderMark(button, word) {
	const marked = isMarked(word);
	button.classList.toggle('is-on', marked);
	button.setAttribute('aria-pressed', marked ? 'true' : 'false');
	button.title = marked
		? 'In the write deck - tap to remove'
		: 'Add to the write deck, to practise spelling it';
	button.setAttribute('aria-label', button.title);
}

function hintText() {
	if (isAuto()) {
		return autoPaused ? 'Paused · Space — resume' : 'Playing on its own · Space — pause';
	}
	if (state.revealed) {
		return isAutoGraded() ? 'Space — next word' : '← Incorrect · Correct →';
	}
	if (isAutoGraded() && !isReady()) {
		return state.cardMode === 'build-thai'
			? 'Tap the letters to spell the word · Esc — give up'
			: 'Type the Thai spelling · Enter — check · Esc — give up';
	}
	return state.cardMode === 'type-thai' ? 'Enter — check answer' : 'Space — show answer';
}

function render() {
	const word = state.current;
	if (!word) {
		return;
	}
	const showThai = state.cardMode === 'show-thai';
	const building = state.cardMode === 'build-thai';
	const typing = state.cardMode === 'type-thai';
	const ready = isReady();

	setText(el.questionThai, showThai ? word.thai : '');
	setText(el.questionTranscription, showThai ? word.transcription : '');
	setText(el.questionEnglish, showThai ? '' : word.english);

	setText(el.answerThai, showThai ? '' : word.thai);
	setText(el.answerTranscription, showThai ? '' : word.transcription);
	setText(el.answerEnglish, showThai ? word.english : '');

	const speakable = isSoundOn() && canSpeak(word.audio);
	el.sayQuestion.hidden = !showThai || !speakable;
	el.sayAnswer.hidden = showThai || !speakable;
	// The W button goes wherever the Thai spelling is - it is that spelling it marks.
	el.markQuestion.hidden = !showThai;
	el.markAnswer.hidden = showThai;
	el.copyQuestion.hidden = !showThai;
	el.copyAnswer.hidden = showThai;
	renderMark(el.markQuestion, word);
	renderMark(el.markAnswer, word);
	el.questionTools.hidden = el.sayQuestion.hidden && el.markQuestion.hidden && el.copyQuestion.hidden;
	el.answerTools.hidden = el.sayAnswer.hidden && el.markAnswer.hidden && el.copyAnswer.hidden;

	el.answer.hidden = !state.revealed;
	el.builder.hidden = !building;
	el.typing.hidden = !typing;
	document.body.classList.toggle('is-compact', building || typing);
	if (building) {
		renderBuilder();
	}
	if (typing) {
		el.input.disabled = state.revealed;
		el.input.className = 'answer-input'
			+ (state.revealed ? (state.wasCorrect ? ' is-correct' : ' is-wrong') : '');
	}
	renderGrade();

	// Auto mode answers for you, so none of the usual buttons apply - only Pause.
	const auto = isAuto();
	el.btnShow.textContent = typing ? 'Check answer' : 'Show answer';
	el.btnShow.hidden = auto || state.revealed || !ready;
	el.btnGiveUp.hidden = auto || state.revealed || !isAutoGraded() || ready;
	el.btnNext.hidden = auto || !state.revealed || !isAutoGraded();
	el.verdict.hidden = auto || !state.revealed || isAutoGraded();
	el.btnAuto.hidden = !auto;
	el.btnAuto.textContent = autoPaused ? 'Resume' : 'Pause';
	el.hint.textContent = hintText();
}

/* ---------- actions ---------- */

function reveal() {
	if (state.revealed || !state.current) {
		return;
	}
	if (isAutoGraded()) {
		if (!isReady()) {
			return;
		}
		// Nothing to trust the user about here — the spelling grades itself.
		state.revealed = true;
		resolve(isAnswerCorrect());
		el.input.blur();
		render();
		say();
		// The answer makes the card taller; keep the outcome on screen.
		scrollOutcomeIntoView();
		return;
	}
	state.revealed = true;
	render();
	// In show-thai mode the word was already spoken when the card came up.
	if (state.cardMode !== 'show-thai') {
		say();
	}
	// The answer grows the card here too, which can push the buttons past the fold.
	scrollOutcomeIntoView();
}

/** Bails out of an unfinished answer: counts as a mistake, so the word comes back later. */
function giveUp() {
	if (state.revealed || !isAutoGraded() || isReady()) {
		return;
	}
	state.revealed = true;
	state.gaveUp = true;
	resolve(false);
	el.input.blur();
	render();
	say();
	scrollOutcomeIntoView();
}

function answer(isCorrect) {
	if (!state.revealed || !state.current || isAutoGraded()) {
		return;
	}
	resolve(isCorrect);
	nextCard();
}

function advance() {
	if (!state.revealed || !state.current) {
		return;
	}
	nextCard();
}

/* ---------- copying the word ---------- */

/** How long the copy button wears its tick before going back to the two sheets. */
const COPIED_MS = 1200;

let copiedTimer = null;

function clearCopied() {
	clearTimeout(copiedTimer);
	el.copyQuestion.classList.remove('is-done');
	el.copyAnswer.classList.remove('is-done');
}

/**
 * The clipboard API only exists in a secure context, and the app may well be served over
 * plain http, so fall back to the old selection trick rather than leave the button dead.
 */
function toClipboard(text) {
	if (navigator.clipboard && navigator.clipboard.writeText) {
		return navigator.clipboard.writeText(text).then(() => true, () => selectAndCopy(text));
	}
	return Promise.resolve(selectAndCopy(text));
}

function selectAndCopy(text) {
	const field = document.createElement('textarea');
	field.value = text;
	field.setAttribute('readonly', '');
	// Off-screen rather than hidden: a field that is not rendered cannot be selected.
	field.style.position = 'fixed';
	field.style.top = '-1000px';
	field.style.opacity = '0';
	document.body.appendChild(field);
	field.select();
	let copied = false;
	try {
		copied = document.execCommand('copy');
	}
	catch (error) {
		copied = false;
	}
	document.body.removeChild(field);
	return copied;
}

/** Copying is silent, so the button says it worked by turning into a green tick. */
function copyCurrent(button) {
	if (!state.current) {
		return;
	}
	toClipboard(state.current.thai).then((copied) => {
		if (!copied) {
			return;
		}
		clearCopied();
		button.classList.add('is-done');
		copiedTimer = setTimeout(() => button.classList.remove('is-done'), COPIED_MS);
	});
}

/** Puts the word on screen into the write deck, or takes it back out. */
function markCurrent() {
	if (!state.current) {
		return;
	}
	toggleMark(state.current);
	markChanged();
}

function selectMode(mode) {
	if (mode === state.mode || !CARD_MODES[mode]) {
		return;
	}
	state.mode = mode;
	el.tabs.querySelectorAll('.tab').forEach((tab) => {
		tab.classList.toggle('is-active', tab.dataset.mode === mode);
	});
	startSession();
}

/* ---------- decks ---------- */

/**
 * The server's decks with the write deck slipped in just before "all", so the two decks that
 * are not files sit together at the end of the strip.
 */
function composeDecks() {
	const decks = state.serverDecks.slice();
	const deck = {
		name: WRITE_DECK,
		words: writeWords(everyWord(state.serverDecks)),
		write: true
	};
	const aggregate = decks.findIndex((candidate) => candidate.aggregate);
	decks.splice(aggregate === -1 ? decks.length : aggregate, 0, deck);
	return decks;
}

function writeDeck() {
	return state.decks.find((deck) => deck.name === WRITE_DECK);
}

/**
 * The write deck gained or lost a word - here or on another device: its tab, and the W
 * buttons, now say something else. A sync can land before the decks do, in which case
 * there is nothing yet to redraw and composeDecks will pick the marks up on its own.
 */
function markChanged() {
	if (!state.serverDecks.length) {
		return;
	}
	state.decks = composeDecks();
	renderDeckTabs();
	render();
}

/** The mode tabs mean nothing inside the write deck, which dictates its own. */
function syncModeTabs() {
	el.tabs.hidden = state.deckName === WRITE_DECK;
}

/**
 * Only the plain decks are coloured by how recently they were revised. The others already
 * wear a colour of their own, and are not something to be gone through clean every week:
 * "all" is everything at once, and the writing decks are for spelling, not for translating.
 */
function tracksReview(deck) {
	return !deck.aggregate && !deck.write && !deck.writing;
}

function agoText(at) {
	const days = daysSince(at);
	if (days < 1) {
		return 'today';
	}
	return days === 1 ? 'yesterday' : days + ' days ago';
}

/** One mode's part of it: when the deck was last finished and how well that went. */
function runText(deck, mode) {
	const any = lastPass(deck.name, mode);
	const good = lastGoodPass(deck.name, mode);
	const clean = lastCleanPass(deck.name, mode);
	if (!any) {
		return 'never';
	}
	if (clean === any) {
		return agoText(any) + ', no mistakes';
	}
	if (good === any) {
		return agoText(any) + ', under ' + GOOD_BELOW * 100 + '% mistakes';
	}
	return agoText(any) + ' with mistakes' + (good ? ' (done well ' + agoText(good) + ')' : '');
}

/** Spells out what the colour of the tab is going by: "2 Ru - today, no mistakes; 2 Thai - never". */
function reviewText(deck) {
	return REVIEW_MODES.map((mode) => {
		const tab = el.tabs.querySelector('.tab[data-mode="' + mode + '"]');
		return (tab ? tab.textContent : mode) + ' - ' + runText(deck, mode);
	}).join('; ');
}

/** Everything about a deck's tab that can change while the tab itself stays put. */
function dressDeckTab(tab, deck) {
	tab.className = 'tab'
		+ (deck.name === state.deckName ? ' is-active' : '')
		+ (deck.aggregate ? ' is-all' : '')
		+ (deck.write ? ' is-write' : '')
		+ (deck.writing ? ' is-writing' : '')
		+ (tracksReview(deck) ? ' is-' + reviewStatus(deck.name) : '');
	if (deck.write) {
		tab.title = deck.words.length
			? 'Spelling practice - ' + deck.words.length + ' marked words, typed out in Thai'
			: 'Spelling practice - tap W under a word to put it here';
	}
	else if (deck.aggregate) {
		tab.title = 'Every word from every deck - ' + deck.words.length + ' in all';
	}
	else {
		tab.title = deck.name + ' - ' + deck.words.length + ' words'
			+ (deck.writing
				? ', for writing practice and left out of "all"'
				: '. ' + reviewText(deck));
	}
}

/**
 * A deck was gone through to the end - here or on another device - or enough time has gone
 * by for one to need revising again. Repaints the tabs where they stand rather than rebuilding
 * them, so the strip stays scrolled to wherever it was.
 */
function progressChanged() {
	el.deckTabs.querySelectorAll('.tab').forEach((tab) => {
		const deck = state.decks.find((candidate) => candidate.name === tab.dataset.deck);
		if (deck) {
			dressDeckTab(tab, deck);
		}
	});
}

function renderDeckTabs() {
	el.deckTabs.textContent = '';
	state.decks.forEach((deck) => {
		const tab = document.createElement('button');
		tab.type = 'button';
		tab.dataset.deck = deck.name;
		tab.textContent = deck.name;
		dressDeckTab(tab, deck);
		el.deckTabs.appendChild(tab);
	});
	// With a single deck there is nothing to choose between.
	el.deckTabs.hidden = state.decks.length < 2;
	keepChosenDeckInSight();
}

/**
 * Only two rows of decks are on show, so the chosen one can sit below the fold. Nudges the
 * strip itself - not the page - just far enough to bring it back.
 */
function keepChosenDeckInSight() {
	const chosen = el.deckTabs.querySelector('.tab.is-active');
	if (!chosen) {
		return;
	}
	const strip = el.deckTabs.getBoundingClientRect();
	const chip = chosen.getBoundingClientRect();
	if (chip.top < strip.top) {
		el.deckTabs.scrollTop -= strip.top - chip.top;
	}
	else if (chip.bottom > strip.bottom) {
		el.deckTabs.scrollTop += chip.bottom - strip.bottom;
	}
}

function selectDeck(name) {
	const deck = state.decks.find((candidate) => candidate.name === name);
	if (!deck || name === state.deckName) {
		return;
	}
	state.deckName = deck.name;
	state.words = deck.words;
	renderDeckTabs();
	syncModeTabs();
	startSession();
}

function showResults() {
	const answers = state.correct + state.incorrect;
	const accuracy = answers ? Math.round(state.correct / answers * 100) : 0;
	el.resultCorrect.textContent = state.correct;
	el.resultIncorrect.textContent = state.incorrect;
	el.resultTotal.textContent = state.words.length;
	el.resultsSubtitle.textContent = state.incorrect === 0
		? answers + ' answers without a single mistake'
		: answers + ' answers, ' + accuracy + '% accuracy';
	// Getting to the end is what the deck's tab keeps the date of, and how well it went.
	recordPass(state.deckName, activeMode(), state.incorrect, answers);
	showScreen(el.resultsScreen);
}

function showError(message) {
	el.errorMessage.textContent = message;
	showScreen(el.errorScreen);
}

/* ---------- the interface the shell drives ---------- */

export function handleKey(event) {
	if (!el.resultsScreen.hidden) {
		if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			startSession();
		}
		return;
	}
	if (el.cardScreen.hidden) {
		return;
	}
	// Nothing to answer in Auto mode; the only control is pausing it.
	if (isAuto()) {
		if (event.key === ' ' || event.key === 'Enter') {
			event.preventDefault();
			toggleAutoPause();
		}
		return;
	}
	// While an answer is being typed the field owns the keyboard — Space is a Thai
	// letter's neighbour, not a "show answer" shortcut. Only submit and bail stay global.
	if (event.target === el.input) {
		if (event.key === 'Enter') {
			event.preventDefault();
			reveal();
		}
		else if (event.key === 'Escape') {
			giveUp();
		}
		return;
	}
	if (event.key === ' ' || event.key === 'Enter') {
		event.preventDefault();
		if (state.revealed) {
			advance();
		}
		else {
			reveal();
		}
	}
	else if (event.key === 'Escape') {
		giveUp();
	}
	else if (event.key === 'ArrowLeft' || event.key === '1') {
		answer(false);
	}
	else if (event.key === 'ArrowRight' || event.key === '2') {
		answer(true);
	}
}

export function restart() {
	if (!state.decks.length) {
		return;
	}
	if (state.deckName === WRITE_DECK) {
		// Words marked during the session join it now rather than at the next deck change.
		state.words = writeDeck().words;
	}
	startSession();
}

export function activate() {
	render();
	// Coming back to the tab picks Auto mode up again, from the top of the current word.
	if (isAuto() && !autoPaused && state.current && !el.cardScreen.hidden) {
		state.revealed = false;
		playAutoCard();
	}
}

export function deactivate() {
	// Leaving the tab must silence Auto mode, not leave it talking in the background.
	cancelAuto();
	document.body.classList.remove('is-compact');
}

/** Speaker buttons come and go with the mute toggle and with the voice list. */
export function refresh() {
	render();
}

export function init() {
	el.btnShow.addEventListener('click', reveal);
	el.btnGiveUp.addEventListener('click', giveUp);
	// Typing the first character swaps Give up for Check answer, and vice versa.
	el.input.addEventListener('input', () => {
		if (state.current && !state.revealed) {
			render();
		}
	});
	el.btnNext.addEventListener('click', advance);
	el.btnAuto.addEventListener('click', toggleAutoPause);
	el.btnCorrect.addEventListener('click', () => answer(true));
	el.btnIncorrect.addEventListener('click', () => answer(false));
	el.btnRestart.addEventListener('click', startSession);
	el.sayQuestion.addEventListener('click', say);
	el.sayAnswer.addEventListener('click', say);
	el.markQuestion.addEventListener('click', markCurrent);
	el.markAnswer.addEventListener('click', markCurrent);
	el.copyQuestion.addEventListener('click', () => copyCurrent(el.copyQuestion));
	el.copyAnswer.addEventListener('click', () => copyCurrent(el.copyAnswer));
	el.tabs.addEventListener('click', (event) => {
		const tab = event.target.closest('.tab');
		if (tab && !tab.disabled) {
			selectMode(tab.dataset.mode);
		}
	});
	el.deckTabs.addEventListener('click', (event) => {
		const tab = event.target.closest('.tab');
		if (tab && !tab.disabled) {
			selectDeck(tab.dataset.deck);
		}
	});
	onVoicesChanged(() => {
		if (state.current) {
			render();
		}
	});
	onWriteChanged(markChanged);
	onProgressChanged(progressChanged);
	// Alongside the decks rather than after them: whichever arrives second finds the other.
	syncWrite();
	syncProgress();

	return loadDecks()
		.then((decks) => {
			if (!decks.length) {
				showError('No decks found. Put files like "แด่=dàe=to ; for" into the words directory.');
				return;
			}
			state.serverDecks = decks;
			state.decks = composeDecks();
			// The server puts the default deck first, so the leftmost tab is the one to open.
			state.deckName = decks[0].name;
			state.words = decks[0].words;
			renderDeckTabs();
			syncModeTabs();
			startSession();
		})
		.catch((error) => {
			showError('Could not load the vocabulary: ' + error.message);
		});
}
