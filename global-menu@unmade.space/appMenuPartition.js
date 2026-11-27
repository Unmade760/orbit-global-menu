import {labelKey} from './menuLabels.js';

function trimSeparators(items) {
	let start = 0;
	let end = items.length;
	while (start < end && items[start].separator)
		start++;
	while (end > start && items[end - 1].separator)
		end--;
	return items.slice(start, end);
}

// fold only one nonempty submenu whose label is the app name
export function partitionAppMenu(menus, appName, labelOf, childrenOf) {
	const name = labelKey(appName);
	const matches = name ? menus.filter(menu => labelKey(labelOf(menu)) === name) : [];
	const folded = matches.length === 1 && trimSeparators(childrenOf(matches[0]) ?? []).length > 0
		? matches[0] : null;
	return {folded, kept: folded ? menus.filter(menu => menu !== folded) : menus};
}

export function joinSections(sections) {
	const specs = [];
	for (const items of sections) {
		const section = trimSeparators(items);
		if (section.length === 0)
			continue;
		if (specs.length > 0)
			specs.push({separator: true});
		specs.push(...section);
	}
	return specs;
}
