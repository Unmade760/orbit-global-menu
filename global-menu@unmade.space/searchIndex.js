import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {parseAccelerator} from './accelerator.js';
import {stripMnemonic} from './menuLabels.js';

export const MAX_RESULTS = 50;

const EXACT = 1000;
const PREFIX = 800;
const ACRONYM = 650;
const SUBSTRING = 500;
const SUBSEQUENCE = 300;
const TYPO = 460;
const SYNONYM = 490;
const LABEL_TYPO = 600;
const KNOWN_TYPO = 240;
const SEGMENT_PENALTY = 150;
const STEM = 720;
const ADJACENT = 30;
const PATH_CONTEXT = 15;
const PREFIX_BONUS = 25;
const USAGE_BONUS = 12;
const USAGE_BONUS_LIMIT = 3;
const USAGE_LIMIT = 200;
const USAGE_SAVE_DELAY = 5000;
const USAGE_MAX_BYTES = 1024 * 1024;
const LARGE_GAP = 2;
const MIN_COVERAGE = 0.56;
const PATH_WEIGHT = 0.54;
const MISSING_PENALTY = 120;
const UNKNOWN_WEIGHT = 0.40;
const GENERIC_WEIGHT = 0.25;

const FILLER = new Set([
	'a', 'an', 'and', 'as', 'at', 'can', 'could', 'for', 'from', 'how', 'i', 'in', 'into',
	'it', 'me', 'my', 'of', 'on', 'please', 'the', 'this', 'to', 'with', 'would', 'you',
]);
const COMMON = new Set([
	'activate', 'add', 'apply', 'change', 'create', 'current', 'disable', 'display', 'edit', 'enable',
	'file', 'go', 'hide', 'insert', 'jump', 'look', 'make', 'new', 'open', 'put', 'show', 'start',
	'switch', 'toggle', 'turn', 'use', 'view',
]);
const GENERIC = new Set([
	'action', 'app', 'application', 'button', 'check', 'document', 'feature', 'item', 'menu', 'mode', 'option',
	'page', 'program', 'stuff', 'thing',
]);

const SYNONYM_GROUPS = [
	['preferences', 'settings', 'options', 'configure', 'configuration'],
	['keyboard shortcuts', 'keybindings', 'key bindings', 'hotkeys'],
	['extensions', 'add ons', 'addons', 'plugins', 'plug ins'],
	['private', 'incognito', 'private browsing'],
	['spelling', 'spell check', 'spellcheck'],
	['reload', 'refresh'],
	['folder', 'directory'],
	['terminal', 'console'],
	['bookmark', 'favourite', 'favorite'],
	['screenshot', 'screen capture'],
	['speak', 'read aloud'],
	['actual size', 'reset zoom', 'normal size', 'original size'],
	['quit', 'exit'],
	['delete', 'remove'],
	['find', 'search'],
	['new', 'create'],
	['close', 'close window', 'exit window'],
	['undo', 'revert'],
	['zoom in', 'enlarge'],
	['zoom out', 'shrink'],
	['full screen', 'fullscreen'],
	['rename', 'change name'],
	['print', 'printer'],
	['help', 'manual', 'about', 'documentation'],
	['open', 'load'],
	['copy', 'duplicate'],
	['properties', 'details', 'info'],
];

const SYNONYMS = new Map();
for (const group of SYNONYM_GROUPS) {
	for (const term of group) {
		const alts = SYNONYMS.get(term) ?? new Set();
		group.filter(other => other !== term).forEach(other => alts.add(other));
		SYNONYMS.set(term, alts);
	}
}

const PHRASES = [...SYNONYMS.keys()].filter(term => term.includes(' ')).map(phrase => ({
	words: phrase.split(' '),
	compact: phrase.replaceAll(' ', ''),
	alts: [...SYNONYMS.get(phrase)].sort((a, b) => b.length - a.length).map(term => ` ${term}`),
	padded: ` ${phrase}`,
}));

const MARKS = /\p{M}/gu;
const MARK = /^\p{M}$/u;
const WORD_CHAR = /[\p{L}\p{N}]/u;
const WORD_END = /[\p{L}\p{N}]$/u;
const APOSTROPHES = /['\u2018\u2019\u02bc\uff07]/gu;
const WORD = /[\p{L}\p{N}_]/u;
const ASTRAL = /[\u{10000}-\u{10ffff}]/u;

// starts and ends map each folded char back to the source text
function normalize(text) {
	text = (text ?? '').replace(APOSTROPHES, "'");
	let out = '';
	const starts = [];
	const ends = [];
	let gap = false;
	let index = 0;
	for (const ch of text) {
		const start = index;
		index += ch.length;
		if (ch === '\u2026')
			continue;
		const code = ch.charCodeAt(0);
		if (code >= 0x300 && MARK.test(ch)) {
			if (ends.at(-1) === start)
				ends[ends.length - 1] = index;
			continue;
		}
		const folded = code < 128
			? ch.toLowerCase()
			: GLib.utf8_casefold(ch.normalize('NFD').replace(MARKS, ''), -1);
		for (const c of folded) {
			if (!WORD.test(c) && !(c === "'" && !gap && WORD_END.test(out) &&
				WORD_CHAR.test(text.slice(index, index + (text.codePointAt(index) > 0xffff ? 2 : 1))))) {
				gap = true;
				continue;
			}
			if (gap && out) {
				out += ' ';
				starts.push(-1);
				ends.push(-1);
			}
			gap = false;
			out += c;
			for (let unit = 0; unit < c.length; unit++) {
				starts.push(start);
				ends.push(index);
			}
		}
	}
	return {text: out, starts, ends};
}

function wordsOf(text, offset = 0) {
	const words = [];
	let start = offset;
	for (const word of text.split(' ')) {
		if (word)
			words.push({word, start});
		start += word.length + 1;
	}
	return words;
}

function field(text) {
	const normalized = normalize(text);
	const words = wordsOf(normalized.text);
	let offset = 0;
	const segments = normalized.text.includes('_') ? normalized.text.split('_').map(segment => {
		const part = {text: segment, words: wordsOf(segment, offset), offset};
		offset += segment.length + 1;
		return part;
	}) : null;
	const segmentWords = segments?.flatMap(segment => segment.words)
		.filter(part => !words.some(({word, start}) => start === part.start && word === part.word));
	return {...normalized, words, segments, segmentWords, offset: 0, padded: ` ${normalized.text} `};
}

const span = (start, length) => Array.from({length}, (_v, i) => start + i);

function isSubsequence(token, text) {
	let t = 0;
	for (let i = 0; i < text.length && t < token.length; i++) {
		if (text[i] === token[t])
			t++;
	}
	return t === token.length;
}

function matchAcronym(token, words) {
	const positions = [];
	let first = -1;
	let last = -1;
	let wordsUsed = 0;
	const walk = (from, pos, used) => {
		if (pos === token.length) {
			wordsUsed = used;
			return used >= 2;
		}
		for (let w = from; w < words.length; w++) {
			const {word, start} = words[w];
			let length = 0;
			while (length < word.length && pos + length < token.length && word[length] === token[pos + length])
				length++;
			for (; length > 0; length--) {
				for (let k = 0; k < length; k++)
					positions.push(start + k);
				if (used === 0)
					first = w;
				last = w;
				if (walk(w + 1, pos + length, used + 1))
					return true;
				positions.length -= length;
			}
		}
		return false;
	};
	if (!walk(0, 0, 0))
		return null;
	const skipped = last - first + 1 - wordsUsed;
	return {score: ACRONYM - 10 * skipped + (first === 0 ? 20 : 0), positions, mixed: positions.length > wordsUsed};
}

// tighten the match window then reward word starts and runs
function matchSubsequence(token, text, offset) {
	let t = 0;
	let end = -1;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === token[t] && ++t === token.length) {
			end = i;
			break;
		}
	}
	if (end < 0)
		return null;
	let start = end;
	t = token.length - 1;
	for (let i = end; i >= 0; i--) {
		if (text[i] === token[t] && --t < 0) {
			start = i;
			break;
		}
	}
	const positions = [];
	let score = SUBSEQUENCE;
	let previous = -1;
	let weak = !(start === 0 || text[start - 1] === ' ') ||
		text.slice(start, end).split(' ').length > 2;
	t = 0;
	for (let i = start; i <= end && t < token.length; i++) {
		if (text[i] !== token[t])
			continue;
		const wordStart = i === 0 || text[i - 1] === ' ';
		if (wordStart)
			score += 10;
		else if (previous === i - 1)
			score += 6;
		if (previous >= 0 && i - previous > 1)
			score -= 2 + Math.min(i - previous - 2, 6);
		if (previous >= 0 && i - previous - 1 > LARGE_GAP)
			weak = true;
		positions.push(i + offset);
		previous = i;
		t++;
	}
	return {score: weak ? score / 2 : score, positions, coverage: weak ? 0.2 : 0.65};
}

function oneEdit(a, b) {
	let i = 0;
	while (i < a.length && a[i] === b[i])
		i++;
	if (a.length < b.length)
		return a.slice(i) === b.slice(i + 1);
	return a.slice(i + 1) === b.slice(i + 1) ||
		(a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

// track previous occurrences so transpositions can overlap insertions and deletions
function distance(a, b) {
	const unreachable = a.length + b.length;
	const rows = [[unreachable], [unreachable, 0]];
	for (let j = 1; j <= b.length; j++) {
		rows[0].push(unreachable);
		rows[1].push(j);
	}
	const lastRow = new Map();
	for (let i = 1; i <= a.length; i++) {
		const row = [unreachable, i];
		let lastColumn = 0;
		for (let j = 1; j <= b.length; j++) {
			const fromRow = lastRow.get(b[j - 1]) ?? 0;
			const fromColumn = lastColumn;
			const same = a[i - 1] === b[j - 1];
			if (same)
				lastColumn = j;
			row.push(Math.min(rows[i][j] + Number(!same), row[j] + 1, rows[i][j + 1] + 1,
				rows[fromRow][fromColumn] + i - fromRow + j - fromColumn - 1));
		}
		rows.push(row);
		lastRow.set(a[i - 1], i);
	}
	return rows[a.length + 1][b.length + 1];
}

function matchTypo(words, {chars, max, distances}, score) {
	let best = null;
	for (const {word, start} of words) {
		if (word.includes('_'))
			continue;
		let d = distances.get(word);
		if (d === undefined) {
			const letters = ASTRAL.test(word) ? [...word] : word;
			d = typoDistance(chars, letters, max);
			if (d > max && word.length >= 5 && word.endsWith('s') && !word.endsWith('ss'))
				d = typoDistance(chars, letters.slice(0, -1), max);
			distances.set(word, d);
		}
		if (d <= max && (!best || score - 20 * d > best.score)) {
			best = {score: score - 20 * d, positions: span(start, word.length)};
			if (d === 1)
				break;
		}
	}
	return best;
}

function typoDistance(a, b, max) {
	const difference = Math.abs(a.length - b.length);
	if (difference > max)
		return max + 1;
	if (typeof a === 'string' && typeof b === 'string') {
		if (difference <= 1 && (a.length <= b.length ? oneEdit(a, b) : oneEdit(b, a)))
			return 1;
		if (max === 1)
			return 2;
	}
	let absent = 0;
	for (let i = 0; i < a.length; i++) {
		if (!b.includes(a[i]) && ++absent > max)
			return max + 1;
	}
	return distance(a, b);
}

function matchLoose(token, {text, words, offset}) {
	if (!isSubsequence(token, text))
		return null;
	const acronym = matchAcronym(token, words);
	if (acronym)
		return acronym;
	const at = text.indexOf(token);
	return at >= 0 ? {score: SUBSTRING, positions: span(at + offset, token.length)}
		: matchSubsequence(token, text, offset);
}

function matchWords({token, earlier, literalOnly}, words, penalty) {
	let best = null;
	for (const {word, start} of words) {
		if (literalOnly ? word !== token : !word.startsWith(token))
			continue;
		const score = (word.length === token.length ? EXACT : PREFIX + PREFIX_BONUS - (earlier ? 30 : 0)) +
			(start === 0 ? 20 : 0) - penalty;
		if (!best || score > best.score)
			best = {score, positions: span(start, token.length)};
	}
	return best;
}

function matchField(unit, target, inLabel) {
	const {token} = unit;
	let direct = matchWords(unit, target.words, 0);
	if (target.segmentWords) {
		const segment = matchWords(unit, target.segmentWords, SEGMENT_PENALTY);
		if (segment && (!direct || segment.score > direct.score))
			direct = segment;
	}
	// a label word that the query word extends such as spell for spelling
	if (!direct && unit.stems) {
		const hit = target.words.find(({word}) => unit.stems.has(word));
		direct = hit ? {score: STEM, positions: span(hit.start, hit.word.length)} : null;
	}
	if (direct)
		return direct;
	if (!unit.informative)
		return inLabel ? matchSynonym(unit.alts, target, SYNONYM) : null;

	if (token.length === 1 || token.includes('_')) {
		const at = target.text.indexOf(token);
		return at >= 0 ? {score: SUBSTRING, positions: span(at, token.length)} : null;
	}

	let loose;
	if (target.segments) {
		for (const segment of target.segments) {
			const hit = matchLoose(token, segment);
			if (hit && (!loose || hit.score > loose.score))
				loose = hit;
		}
	} else {
		loose = matchLoose(token, target);
	}
	// a synonym reached by a typed prefix beats initials that mix prefixes
	if (loose?.mixed && unit.prefixSynonym && token.length >= 4)
		loose = {...loose, score: Math.min(loose.score, SYNONYM - 20)};
	if (loose && loose.coverage === undefined && loose.score >= SYNONYM)
		return loose;
	const synonym = matchSynonym(unit.alts, target, SYNONYM);
	if (synonym || (loose && loose.coverage === undefined))
		return synonym ?? loose;
	if (!inLabel)
		return loose;
	const typo = unit.typo && matchTypo(target.words, unit.typo, unit.typoScore);
	return typo ?? matchSynonym(unit.compounds, target, unit.typoScore - 20) ??
		matchSynonym(unit.approximateAlts, target, TYPO - 45) ?? loose;
}

function matchToken(entry, unit) {
	const {paths} = unit;
	const label = matchField(unit, entry.labelField, true);
	if (label?.score >= PATH_WEIGHT * (EXACT + 20))
		return label;
	let path = paths.get(entry.pathField);
	if (path === undefined) {
		const hit = matchField(unit, entry.pathField, false);
		path = hit ? {score: hit.score * PATH_WEIGHT, coverage: hit.coverage} : null;
		paths.set(entry.pathField, path);
	}
	// label hits are fresh objects while path hits are cached
	if (label && path && label.score >= path.score)
		label.score += PATH_CONTEXT;
	return label && (!path || label.score >= path.score) ? label : path;
}

// alts start with a space and match whole words with an optional plural s
function matchSynonym(alts, target, score) {
	const {padded} = target;
	for (const alt of alts) {
		for (let at = padded.indexOf(alt); at >= 0; at = padded.indexOf(alt, at + 1)) {
			const end = at + alt.length;
			if (padded[end] === ' ' || (padded[end] === 's' && padded[end + 1] === ' '))
				return {score, positions: span(at, alt.length - 1)};
		}
	}
	return null;
}

function synonymsOf(term) {
	const alts = new Set();
	let prefix = false;
	for (const stem of term.length >= 4 && term.endsWith('s') ? [term, term.slice(0, -1)] : [term]) {
		if (SYNONYMS.has(stem))
			[stem, ...SYNONYMS.get(stem)].forEach(other => alts.add(other));
		if (stem.length < 3 || stem.includes(' '))
			continue;
		for (const [key, others] of SYNONYMS) {
			if (key !== stem && !key.includes(' ') && key.startsWith(stem)) {
				[key, ...others].forEach(other => alts.add(other));
				prefix = true;
			}
		}
	}
	alts.delete(term);
	return {alts: [...alts], prefix};
}

const inVocabulary = (index, term) => index.frequencies.has(term) || index.pathWords.has(term);

// label words and synonyms present anywhere make a typo reading unlikely
function isKnown(token, alts, index) {
	return Boolean(index) && (index.frequencies.has(token) ||
		alts.some(term => term.split(' ').every(word => inVocabulary(index, word))));
}

function tokenWeight(token, known, index, fillerWeight) {
	const frequency = (index?.frequencies.get(token) ?? 0) / (index?.size || 1);
	const importance = 1 - 0.18 * Math.sqrt(frequency);
	if (fillerWeight)
		return importance * fillerWeight;
	return index && !known ? UNKNOWN_WEIGHT : importance;
}

function parseQuery(query, index) {
	const text = normalize(query).text;
	const words = text ? text.split(' ') : [];
	const tokens = [...new Set(words)];
	const single = tokens.length === 1;
	const lastWord = words.at(-1);
	const phraseAlts = new Map();
	for (const {words: [a, b], alts} of PHRASES) {
		if (tokens.includes(a) && tokens.includes(b) && !phraseAlts.has(a) && !phraseAlts.has(b)) {
			phraseAlts.set(a, alts);
			phraseAlts.set(b, alts);
		}
	}
	const units = tokens.map(token => {
		const chars = ASTRAL.test(token) ? [...token] : token;
		const max = chars.length >= 8 ? 2 : 1;
		const typo = chars.length >= 4 ? {chars, max, distances: new Map()} : null;
		const {alts, prefix: prefixSynonym} = synonymsOf(token);
		const known = isKnown(token, alts, index);
		const compounds = [];
		const approximateAlts = new Set();
		if (typo) {
			for (const {compact, padded} of PHRASES) {
				if (compact === token || typoDistance(chars, compact, max) <= max)
					compounds.push(padded);
			}
			if (!alts.length && !index?.frequencies.has(token)) {
				for (const [term, others] of SYNONYMS) {
					if (!term.includes(' ') && typoDistance(chars, term, max) <= max)
						others.forEach(alt => approximateAlts.add(` ${alt}`));
				}
			}
		}
		const paired = phraseAlts.get(token);
		const grammatical = FILLER.has(token);
		const earlier = token !== lastWord;
		const fillerWeight = paired || single ? 0 : (grammatical && 0.10) || (COMMON.has(token) && 0.14) || 0;
		const weight = paired || single ? 1
			: tokenWeight(token, known || index?.pathWords.has(token), index, fillerWeight);
		const stems = new Set(token.endsWith('s') ? [token.slice(0, -1)] : []);
		for (let length = Math.max(4, token.length - 3); length < token.length; length++)
			stems.add(token.slice(0, length));
		return {
			token, typo, compounds, approximateAlts, paired, earlier, prefixSynonym,
			stems: stems.size && !fillerWeight ? stems : null,
			// generic words score when they match but cost little when they do not
			slack: !paired && !single && GENERIC.has(token) ? GENERIC_WEIGHT : 1,
			order: words.indexOf(token),
			literalOnly: Boolean(fillerWeight && grammatical && earlier),
			alts: alts.map(term => ` ${term}`),
			// a typo of a word this app already uses would hide a real match
			typoScore: known ? KNOWN_TYPO : (single && !alts.length && LABEL_TYPO) || TYPO,
			weight,
			informative: !fillerWeight,
			paths: new Map(),
		};
	});
	let remaining = 0;
	const hasContent = units.some(unit => unit.informative);
	units.sort((a, b) => b.weight - a.weight);
	for (let i = units.length - 1; i >= 0; i--) {
		const unit = units[i];
		unit.remaining = remaining;
		unit.evidence = unit.informative || !hasContent ? unit.weight * unit.slack : 0;
		remaining += unit.evidence;
	}
	return {
		text, units,
		weight: units.reduce((sum, unit) => sum + unit.weight, 0),
		minimum: MIN_COVERAGE * remaining,
	};
}

function evaluate(entry, query) {
	const {units, minimum} = query;
	let score = 0;
	let matched = 0;
	let missing = false;
	const highlights = [];
	const placed = [];
	for (const unit of units) {
		const {weight, evidence, remaining, paired, informative, slack} = unit;
		let hit = matchToken(entry, unit);
		if (paired && !(hit?.score >= SYNONYM)) {
			const path = matchSynonym(paired, entry.pathField, SYNONYM * PATH_WEIGHT);
			hit = matchSynonym(paired, entry.labelField, SYNONYM) ??
				(path && (!hit || path.score > hit.score) ? {score: path.score} : hit);
		}
		if (!hit) {
			score -= MISSING_PENALTY * weight * slack;
			missing ||= informative;
		} else {
			score += hit.score * weight;
			matched += (units.length === 1 ? 1 : hit.coverage ?? 1) * evidence;
			if (hit.positions) {
				highlights.push(hit.positions);
				if (units.length > 1)
					placed.push({order: unit.order, positions: hit.positions});
			}
		}
		if (matched + remaining < minimum)
			return null;
	}
	if (missing && !highlights.length)
		return null;
	return {
		entry, highlights, exact: entry.labelField.text === query.text,
		score: score / query.weight + adjacency(entry.labelField.words, placed),
	};
}

// query words matched in order on neighbouring label words
// shrunk by each label word left unmatched so a long label gains less
function adjacency(words, placed) {
	if (placed.length < 2)
		return 0;
	const wordAt = pos => words.findIndex(({word, start}) => pos >= start && pos < start + word.length);
	placed.sort((a, b) => a.order - b.order);
	let pairs = 0;
	for (let i = 1; i < placed.length; i++) {
		const end = wordAt(Math.max(...placed[i - 1].positions));
		pairs += Number(end >= 0 && wordAt(Math.min(...placed[i].positions)) === end + 1);
	}
	const touched = new Set(placed.flatMap(({positions}) => positions.map(wordAt)).filter(at => at >= 0));
	return ADJACENT * pairs / Math.max(1, words.length - touched.size);
}

const MODIFIER = /^(?:<(ctrl|control|primary|shift|alt|super|cmd)>|(ctrl|control|primary|shift|alt|super|cmd)\b|\^)/;
const LEAD_WORDS = /^(?:(?:press|hit|type|key|keys|shortcut|hotkey)\s+)+/;

const KEY_ALIASES = new Map([['esc', 'escape'], ['enter', 'return']]);

// only a query that is wholly a chord sequence or a modifier set is a shortcut
function shortcutWords(query) {
	let rest = query.trim().toLowerCase().replace(LEAD_WORDS, '');
	if (!MODIFIER.test(rest))
		return null;
	rest = rest.replace(/\bpage\s+(up|down)\b/g, 'page_$1');
	const chords = [];
	while (rest) {
		let mods = '';
		let match;
		while ((match = MODIFIER.exec(rest))) {
			const mod = match[1] ?? match[2] ?? 'ctrl';
			mods += `<${mod === 'cmd' ? 'super' : mod}>`;
			rest = rest.slice(match[0].length).trimStart().replace(/^\+\s*(?=\S)/, '');
		}
		const [key] = rest.split(/\s/, 1);
		if (!key) {
			const parsed = !chords.length && parseAccelerator(`${mods}space`);
			return parsed ? {modifiers: parsed[0].modifiers, single: mods.split('>').length === 2} : null;
		}
		chords.push(mods + (KEY_ALIASES.get(key) ?? key));
		rest = rest.slice(key.length).trimStart();
	}
	const key = shortcutKey(parseAccelerator(chords.join(' ')));
	// cmd means super here but people coming from a mac mean ctrl
	const fallback = /\bcmd\b/.test(query.toLowerCase()) &&
		shortcutKey(parseAccelerator(chords.join(' ').replaceAll('<super>', '<ctrl>')));
	return key ? {key, fallback} : null;
}

function shortcutKey(chords) {
	return chords?.map(({modifiers, keyval}) =>
		[...modifiers].sort((a, b) => a - b).concat(keyval).join('+')).join(' ') ?? null;
}

function toRanges(target, positions) {
	const ranges = [];
	for (const pos of [...new Set(positions)].sort((a, b) => a - b)) {
		const start = target.starts[pos];
		const end = target.ends[pos];
		if (start < 0)
			continue;
		const last = ranges.at(-1);
		if (last && start <= last[1])
			last[1] = Math.max(last[1], end);
		else
			ranges.push([start, end]);
	}
	return ranges;
}

const compareEntries = (a, b) =>
	(a.label.length - b.label.length) || (a.path.length - b.path.length) || (a.order - b.order);

const compareHits = (a, b) =>
	(b.exact - a.exact) || (b.score - a.score) || compareEntries(a.entry, b.entry);

const indexStats = new WeakMap();

function usageAction(spec, shortcut) {
	if (spec.searchAction)
		return ['action', spec.searchAction];
	if (typeof spec.action === 'string')
		return ['action', [spec.action, spec.target]];
	if (typeof spec.key === 'string' && spec.key.startsWith('\x1f')) {
		const separator = spec.key.indexOf('\x1f', 1);
		return separator < 0 ? ['dbus', spec.key.slice(1)] : ['gtk', spec.key.slice(separator + 1)];
	}
	return shortcut ? ['shortcut', shortcut] : null;
}

export function buildIndex(menus) {
	const entries = [];
	const frequencies = new Map();
	const pathWords = new Set();
	const walk = (specs, path, pathField) => {
		for (const spec of specs ?? []) {
			if (spec.separator || spec.enabled === false)
				continue;
			const label = (spec.mnemonic ? stripMnemonic(spec.label) : spec.label ?? '').trim();
			if (spec.submenu || spec.children) {
				const childPath = label ? [...path, label] : path;
				const childField = label ? field(childPath.join(' ')) : pathField;
				for (const {word} of childField.words)
					pathWords.add(word);
				walk(spec.children, childPath, childField);
			} else if (label && spec.action !== false && typeof spec.onActivate === 'function') {
				const labelField = field(label);
				const shortcut = shortcutKey(parseAccelerator(spec.accel));
				for (const word of new Set(labelField.words.map(part => part.word)))
					frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
				entries.push({
					label,
					path,
					accel: spec.accel ?? null,
					onActivate: spec.onActivate,
					id: JSON.stringify([path, label, spec.key, spec.accel, spec.searchAction]),
					order: entries.length,
					labelField,
					pathField,
					shortcutKey: shortcut,
					usageAction: usageAction(spec, shortcut),
				});
			}
		}
	};
	walk(menus, [], field(''));
	indexStats.set(entries, {size: entries.length, frequencies, pathWords});
	return entries;
}

function searchShortcut(entries, {key, modifiers, fallback}, limit) {
	if (fallback && !entries.some(entry => entry.shortcutKey === key))
		key = fallback;
	const matches = entries.filter(entry => {
		if (key)
			return entry.shortcutKey === key;
		const firstChord = entry.shortcutKey?.split(' ', 1)[0];
		return firstChord && modifiers.every(mod => firstChord.includes(`${mod}+`));
	});
	return matches.sort(compareEntries).slice(0, limit).map(entry => ({...entry, ranges: []}));
}

export function search(entries, query, limit = MAX_RESULTS, usage = null) {
	const shortcut = shortcutWords(query ?? '');
	if (shortcut && !shortcut.single)
		return searchShortcut(entries, shortcut, limit);
	const parsed = parseQuery(query, indexStats.get(entries));
	if (parsed.units.length === 0)
		return [];
	const hits = [];
	for (const entry of entries) {
		const hit = evaluate(entry, parsed);
		if (!hit)
			continue;
		if (usage && hit.score >= ACRONYM)
			hit.score += USAGE_BONUS * Math.min(USAGE_BONUS_LIMIT, Math.max(0, usage(entry) || 0));
		hits.push(hit);
	}
	hits.sort(compareHits);
	// a lone modifier word lists its shortcuts unless a label word starts with it
	if (shortcut && !(hits[0]?.score >= PREFIX))
		return searchShortcut(entries, shortcut, limit);
	return hits.slice(0, limit).map(hit => ({
		...hit.entry,
		ranges: toRanges(hit.entry.labelField, hit.highlights.flat()),
	}));
}

const usageKey = (appId, entry) => JSON.stringify(entry.usageAction
	? [appId ?? '', entry.path, entry.label, entry.usageAction] : [appId ?? '', entry.path, entry.label]);

function mergeUsageRows(saved, current, limit) {
	const merged = new Map();
	const valid = Array.isArray(saved) ? saved.filter(row => Array.isArray(row) &&
		typeof row[0] === 'string' && Number.isSafeInteger(row[1]) && row[1] > 0) : [];
	for (const [key, count] of [...valid, ...current]) {
		const total = Math.min(Number.MAX_SAFE_INTEGER, count + (merged.get(key) ?? 0));
		merged.delete(key);
		merged.set(key, total);
	}
	return [...merged].slice(-limit);
}

export class UsageHistory {
	constructor(limit = USAGE_LIMIT) {
		this._limit = limit;
		this._counts = new Map();
	}

	record(appId, entry) {
		const key = usageKey(appId, entry);
		const count = Math.min(Number.MAX_SAFE_INTEGER, (this._counts.get(key) ?? 0) + 1);
		this._counts.delete(key);
		this._counts.set(key, count);
		if (this._counts.size > this._limit)
			this._counts.delete(this._counts.keys().next().value);
	}

	toJSON() {
		return [...this._counts];
	}

	// saved rows go under anything recorded before the load finished
	restore(rows) {
		this._counts = new Map(mergeUsageRows(rows, this._counts, this._limit));
	}

	count(appId, entry) {
		return this._counts.get(usageKey(appId, entry)) ?? 0;
	}

	recent(appId, entries, limit = MAX_RESULTS) {
		const byKey = new Map(entries.map(entry => [usageKey(appId, entry), entry]));
		const out = [];
		for (const key of [...this._counts.keys()].reverse()) {
			const entry = byKey.get(key);
			if (entry)
				out.push({...entry, ranges: []});
			if (out.length >= limit)
				break;
		}
		return out;
	}

	clear() {
		this._counts.clear();
	}
}

const isError = (e, code) => e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, code);

function logUsageError(what, e) {
	if (!isError(e, Gio.IOErrorEnum.CANCELLED))
		console.warn(`[global-menu] could not ${what} search usage: ${e.message}`);
}

function usageIO(object, method, ...args) {
	const finish = method === 'replace_contents_bytes' ? 'replace_contents_finish' : `${method}_finish`;
	return new Promise((resolve, reject) => {
		object[`${method}_async`](...args, (_object, result) => {
			try {
				resolve(object[finish](result));
			} catch (e) {
				reject(e);
			}
		});
	});
}

async function readUsage(file, cancellable) {
	const priority = GLib.PRIORITY_LOW;
	try {
		const info = await usageIO(file, 'query_info', 'standard::size,standard::type',
			Gio.FileQueryInfoFlags.NONE, priority, cancellable);
		if (info.get_file_type() !== Gio.FileType.REGULAR || info.get_size() > USAGE_MAX_BYTES)
			return null;
		const stream = await usageIO(file, 'read', priority, cancellable);
		const buffer = Gio.BufferedInputStream.new_sized(stream, USAGE_MAX_BYTES + 1);
		try {
			// eslint-disable-next-line no-await-in-loop
			while (await usageIO(buffer, 'fill', -1, priority, cancellable)) {
				if (buffer.get_available() > USAGE_MAX_BYTES)
					return null;
			}
			return JSON.parse(new TextDecoder().decode(buffer.peek_buffer())).usage;
		} finally {
			await usageIO(buffer, 'close', priority, null);
		}
	} catch (e) {
		if (!isError(e, Gio.IOErrorEnum.NOT_FOUND))
			logUsageError('read', e);
		return null;
	}
}

async function makeUsageDirectory(dir, cancellable) {
	const make = () => usageIO(dir, 'make_directory', GLib.PRIORITY_LOW, cancellable).catch(e => {
		if (!isError(e, Gio.IOErrorEnum.EXISTS))
			throw e;
	});
	try {
		await make();
	} catch (e) {
		const parent = dir.get_parent();
		if (!parent || !isError(e, Gio.IOErrorEnum.NOT_FOUND))
			throw e;
		await makeUsageDirectory(parent, cancellable);
		await make();
	}
}

let pendingUsageWrites = Promise.resolve();

function queueUsageRead(file, reader) {
	return pendingUsageWrites.then(() => reader.cancellable.is_cancelled() ? null : readUsage(file, reader.cancellable)).then(rows => {
		const onLoaded = reader.onLoaded;
		reader.onLoaded = null;
		if (!onLoaded)
			return rows;
		onLoaded(rows);
		return null;
	});
}

// a write owns its snapshot and never needs the store again
function queueUsageWrite(file, job, load = null) {
	pendingUsageWrites = pendingUsageWrites.then(async () => {
		try {
			if (!job.rows)
				return;
			if (load)
				job.rows = mergeUsageRows(await load, job.rows, USAGE_LIMIT);
			await makeUsageDirectory(file.get_parent(), job.cancellable ?? null);
			if (!job.rows)
				return;
			const bytes = new GLib.Bytes(new TextEncoder().encode(JSON.stringify({version: 1, usage: job.rows})));
			job.rows = null;
			await usageIO(file, 'replace_contents_bytes', bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
		} finally {
			job.rows = null;
		}
	}).catch(e => logUsageError('save', e));
}

export class UsageStore {
	constructor(path, usage, delay = USAGE_SAVE_DELAY) {
		this._file = Gio.File.new_for_path(path);
		this._usage = usage;
		this._delay = delay;
		this._reader = {cancellable: new Gio.Cancellable(), onLoaded: null};
		this._load = null;
		this._loaded = false;
		this._destroyed = false;
		this._dirty = false;
		this._saveId = 0;
		this._queued = null;
	}

	load() {
		if (this._load || this._destroyed)
			return this._load;
		this._reader.onLoaded = rows => {
			this._usage.restore(rows);
			this._loaded = true;
			if (this._dirty)
				this.schedule();
		};
		this._load = queueUsageRead(this._file, this._reader);
		return this._load;
	}

	schedule() {
		if (this._destroyed)
			return;
		this._dirty = true;
		if (!this._loaded)
			return;
		if (this._saveId)
			GLib.source_remove(this._saveId);
		this._saveId = GLib.timeout_add(GLib.PRIORITY_LOW, this._delay, () => {
			this._saveId = 0;
			this._dirty = false;
			const rows = this._usage.toJSON();
			if (this._queued?.rows) {
				this._queued.rows = rows;
			} else {
				this._queued = {rows, cancellable: new Gio.Cancellable()};
				queueUsageWrite(this._file, this._queued);
			}
			return GLib.SOURCE_REMOVE;
		});
	}

	destroy() {
		if (this._destroyed)
			return;
		this._destroyed = true;
		if (this._saveId)
			GLib.source_remove(this._saveId);
		this._saveId = 0;
		this._reader.onLoaded = null;
		const flush = this._dirty || this._queued?.rows;
		if (this._queued) {
			this._queued.rows = null;
			this._queued.cancellable.cancel();
		}
		if (!flush) {
			this._reader.cancellable.cancel();
			return;
		}
		const load = this._loaded ? null : this._load ?? queueUsageRead(this._file, this._reader);
		queueUsageWrite(this._file, {rows: this._usage.toJSON()}, load);
	}
}
