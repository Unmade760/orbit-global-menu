import GLib from 'gi://GLib';

export const MAX_RESULTS = 12;

const fold = text => GLib.utf8_casefold(text.normalize('NFC'), -1).normalize('NFC');

export function buildIndex(menus) {
	const entries = [];
	const walk = (specs, path) => {
		for (const spec of specs ?? []) {
			if (spec.separator || spec.enabled === false)
				continue;
			const label = (spec.label ?? '').trim();
			if (spec.submenu || spec.children) {
				walk(spec.children, label ? [...path, label] : path);
			} else if (label && spec.action !== false && typeof spec.onActivate === 'function') {
				entries.push({
					label,
					path,
					accel: spec.accel ?? null,
					onActivate: spec.onActivate,
					labelKey: fold(label),
					pathKey: fold(path.join(' ')),
				});
			}
		}
	};
	walk(menus, []);
	return entries;
}

export function search(entries, query, limit = MAX_RESULTS) {
	const words = fold(query).split(/\s+/u).filter(Boolean);
	if (words.length === 0)
		return [];
	const labelHits = [];
	const pathHits = [];
	for (const entry of entries) {
		let inLabel = true;
		let found = true;
		for (const word of words) {
			if (entry.labelKey.includes(word))
				continue;
			inLabel = false;
			if (!entry.pathKey.includes(word)) {
				found = false;
				break;
			}
		}
		if (!found)
			continue;
		if (inLabel) {
			labelHits.push(entry);
			if (labelHits.length >= limit)
				break;
		} else if (pathHits.length < limit) {
			pathHits.push(entry);
		}
	}
	return [...labelHits, ...pathHits].slice(0, limit);
}
