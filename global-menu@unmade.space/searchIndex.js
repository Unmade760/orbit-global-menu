import GLib from 'gi://GLib';

import {stripMnemonic} from './menuLabels.js';

export const MAX_RESULTS = 50;

const EXACT = 1000;
const PREFIX = 800;
const ACRONYM = 650;
const SUBSTRING = 500;
const SUBSEQUENCE = 300;
const TYPO = 200;
const SYNONYM = 100;
const USAGE_BONUS = 150;
const USAGE_LIMIT = 200;
const STRONG = 2;
const SYNONYM_TIER = 1;
const WEAK = 0;
const LARGE_GAP = 2;

const SYNONYM_GROUPS = [
	['preferences', 'settings', 'options'],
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
	return {...normalized, words, segments, offset: 0};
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
	return {score: ACRONYM - 10 * skipped + (first === 0 ? 20 : 0), positions};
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
	return {score: Math.max(TYPO + 1, Math.min(SUBSTRING - 1, score)), positions, weak};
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

function matchTypo(words, {chars, max, distances}) {
	let best = null;
	for (const {word, start} of words) {
		if (word.includes('_'))
			continue;
		let d = distances.get(word);
		if (d === undefined) {
			d = typoDistance(chars, ASTRAL.test(word) ? [...word] : word, max);
			distances.set(word, d);
		}
		if (d <= max && (!best || TYPO - 20 * d > best.score)) {
			best = {score: TYPO - 20 * d, positions: span(start, word.length)};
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

function matchField(token, target, typoCache) {
	let best = null;
	target.words.forEach(({word, start}, index) => {
		if (!word.startsWith(token))
			return;
		const score = (word.length === token.length
			? EXACT : PREFIX + Math.round(50 * token.length / word.length)) + (index === 0 ? 20 : 0);
		if (!best || score > best.score)
			best = {score, positions: span(start, token.length)};
	});
	if (best)
		return best;
	if (token.length === 1 || token.includes('_')) {
		const at = target.text.indexOf(token);
		return at >= 0 ? {score: SUBSTRING, positions: span(at, token.length)} : null;
	}
	if (target.segments) {
		for (const segment of target.segments) {
			const hit = matchLoose(token, segment);
			if (hit && (!best || hit.score > best.score))
				best = hit;
		}
	} else {
		best = matchLoose(token, target);
	}
	if (best && best.weak === undefined)
		return best;
	return (typoCache ? matchTypo(target.words, typoCache) : null) ?? best;
}

function matchToken(token, entry, {pathCache, typoCache}) {
	const label = matchField(token, entry.labelField, typoCache);
	if (label && !label.weak)
		return label;
	let path = pathCache.get(entry.pathField);
	if (path === undefined) {
		const hit = matchField(token, entry.pathField, null);
		path = hit ? {score: hit.score / 2, weak: hit.weak} : null;
		pathCache.set(entry.pathField, path);
	}
	return label && (!path || path.weak) ? label : path;
}

function matchSynonym(alts, target) {
	const padded = ` ${target.text} `;
	for (const alt of alts) {
		const at = padded.indexOf(` ${alt} `);
		if (at >= 0)
			return span(at, alt.length);
	}
	return null;
}

function synonymsOf(term) {
	const alts = new Set(SYNONYMS.get(term) ?? []);
	if (term.length >= 3 && !term.includes(' ')) {
		for (const [key, others] of SYNONYMS) {
			if (key !== term && !key.includes(' ') && key.startsWith(term))
				[key, ...others].forEach(other => alts.add(other));
		}
	}
	alts.delete(term);
	return [...alts];
}

function parseQuery(query) {
	const tokens = normalize(query).text.split(' ').filter(Boolean);
	const units = [];
	const remaining = [...tokens];
	for (const term of SYNONYMS.keys()) {
		if (!term.includes(' '))
			continue;
		const [a, b] = term.split(' ');
		if (!remaining.includes(a) || !remaining.includes(b))
			continue;
		units.push({tokens: [a, b], alts: synonymsOf(term)});
		remaining.splice(remaining.indexOf(a), 1);
		remaining.splice(remaining.indexOf(b), 1);
	}
	for (const token of remaining)
		units.push({tokens: [token], alts: synonymsOf(token)});
	return {text: tokens.join(' '), tokens, units};
}

function evaluate(entry, query, caches) {
	let score = 0;
	let tokens = 0;
	let inLabel = 0;
	let tier = STRONG;
	const positions = [];
	for (const unit of query.units) {
		let unitScore = 0;
		let unitLabel = 0;
		let unitWeak = false;
		const unitPositions = [];
		const direct = unit.tokens.every(token => {
			const hit = matchToken(token, entry, caches.get(token));
			if (!hit)
				return false;
			unitScore += hit.score;
			unitWeak ||= Boolean(hit.weak);
			if (hit.positions) {
				unitLabel++;
				unitPositions.push(...hit.positions);
			}
			return true;
		});
		const alt = (!direct || unitWeak) && unit.alts.length > 0 ? matchSynonym(unit.alts, entry.labelField) : null;
		if (alt) {
			score += SYNONYM;
			tier = Math.min(tier, SYNONYM_TIER);
			inLabel += unit.tokens.length;
			positions.push(...alt);
		} else if (direct) {
			score += unitScore;
			inLabel += unitLabel;
			positions.push(...unitPositions);
			if (unitWeak)
				tier = WEAK;
		} else {
			return null;
		}
		tokens += unit.tokens.length;
	}
	return {
		entry,
		score,
		positions,
		tier,
		exact: entry.labelField.text === query.text,
		labelClass: (inLabel > 0 ? 1 : 0) + (inLabel === tokens ? 1 : 0),
	};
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

const compareHits = (a, b) =>
	(b.exact - a.exact) ||
	(b.tier - a.tier) ||
	(b.labelClass - a.labelClass) ||
	(b.score - a.score) ||
	(a.entry.label.length - b.entry.label.length) ||
	(a.entry.order - b.entry.order);

export function buildIndex(menus) {
	const entries = [];
	const walk = (specs, path, pathField) => {
		for (const spec of specs ?? []) {
			if (spec.separator || spec.enabled === false)
				continue;
			const label = (spec.mnemonic ? stripMnemonic(spec.label) : spec.label ?? '').trim();
			if (spec.submenu || spec.children) {
				const childPath = label ? [...path, label] : path;
				walk(spec.children, childPath, label ? field(childPath.join(' ')) : pathField);
			} else if (label && spec.action !== false && typeof spec.onActivate === 'function') {
				entries.push({
					label,
					path,
					accel: spec.accel ?? null,
					onActivate: spec.onActivate,
					id: JSON.stringify([path, label, spec.key, spec.accel, spec.searchAction]),
					order: entries.length,
					labelField: field(label),
					pathField,
				});
			}
		}
	};
	walk(menus, [], field(''));
	return entries;
}

export function search(entries, query, limit = MAX_RESULTS, usage = null) {
	const parsed = parseQuery(query);
	if (parsed.tokens.length === 0)
		return [];
	const caches = new Map(parsed.tokens.map(token => {
		const chars = ASTRAL.test(token) ? [...token] : token;
		const typoCache = chars.length >= 4 ? {chars, max: chars.length >= 8 ? 2 : 1, distances: new Map()} : null;
		return [token, {pathCache: new Map(), typoCache}];
	}));
	const hits = [];
	for (const entry of entries) {
		const hit = evaluate(entry, parsed, caches);
		if (!hit)
			continue;
		if (usage)
			hit.score += USAGE_BONUS * Math.min(usage(entry), 3);
		hits.push(hit);
	}
	hits.sort(compareHits);
	return hits.slice(0, limit).map(hit => ({
		...hit.entry,
		ranges: toRanges(hit.entry.labelField, hit.positions),
	}));
}

const usageKey = (appId, entry) => `${appId ?? ''}\u0000${entry.id}`;

export class UsageHistory {
	constructor(limit = USAGE_LIMIT) {
		this._limit = limit;
		this._counts = new Map();
	}

	record(appId, entry) {
		const key = usageKey(appId, entry);
		const count = (this._counts.get(key) ?? 0) + 1;
		this._counts.delete(key);
		this._counts.set(key, count);
		if (this._counts.size > this._limit)
			this._counts.delete(this._counts.keys().next().value);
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
