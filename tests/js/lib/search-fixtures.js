import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const mappings = Gio.File.new_for_uri(import.meta.url).get_parent()
    .resolve_relative_path('../../../global-menu@unmade.space/shortcuts/apps');
const activate = () => {};

export function readSearchJson(path) {
    return JSON.parse(new TextDecoder().decode(GLib.file_get_contents(path)[1]));
}

export function mappingSpecs(app) {
    if (!/^[a-z0-9_-]+$/i.test(app))
        throw new Error(`Invalid app stem ${app}`);
    const mapping = readSearchJson(mappings.get_child(`${app}.json`).get_path());
    const specs = items => items.map(item => {
        if (item.separator)
            return {separator: true};
        if (item.items)
            return {label: item.label, children: specs(item.items)};
        return {label: item.label, accel: item.shortcut, onActivate: activate};
    });
    return mapping.menus.map(menu => ({label: menu.label, children: specs(menu.items)}));
}

export const labelPath = entry => [...entry.path, entry.label].join(' > ');

export function evaluateSearch(cases, buildIndex, search) {
    const indices = new Map();
    const misses = [];
    let top1 = 0;
    let top3 = 0;
    let reciprocal = 0;
    for (const {app, query, expect} of cases) {
        if (!indices.has(app)) {
            const entries = buildIndex(mappingSpecs(app));
            indices.set(app, {entries, paths: new Set(entries.map(labelPath))});
        }
        const {entries, paths} = indices.get(app);
        if (!expect.length || expect.some(path => !paths.has(path)))
            throw new Error(`Invalid expected path for ${app} ${JSON.stringify(query)}: ${expect.join(' | ')}`);
        const results = search(entries, query, entries.length).map(labelPath);
        const rank = results.findIndex(path => expect.includes(path)) + 1;
        top1 += Number(rank === 1);
        top3 += Number(rank > 0 && rank <= 3);
        reciprocal += rank ? 1 / rank : 0;
        if (rank !== 1)
            misses.push({app, query, expect, rank, found: results.slice(0, 3)});
    }
    return {top1: top1 / cases.length, top3: top3 / cases.length, mrr: reciprocal / cases.length, misses};
}

export function formatSearchMetrics({top1, top3, mrr, misses}, count) {
    const summary = `${count} queries | top-1 ${top1.toFixed(4)} | top-3 ${top3.toFixed(4)} | MRR ${mrr.toFixed(4)}`;
    return [summary, ...misses.map(({app, query, expect, rank, found}) =>
        `${app} ${JSON.stringify(query)} | rank ${rank || 'none'} | expected ${expect.join(' | ')} | got ${found.join(' | ') || 'none'}`)].join('\n');
}
