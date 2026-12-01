import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {buildIndex, search} from '../../global-menu@unmade.space/searchIndex.js';
import {evaluateSearch, formatSearchMetrics, labelPath, mappingSpecs, readSearchJson} from './lib/search-fixtures.js';
import {assert, run, test} from './lib/testlib.js';

const here = Gio.File.new_for_uri(import.meta.url).get_parent();
const {cases} = readSearchJson(here.get_child('search-devset.json').get_path());

test('natural language queries rank across real menu mappings', () => {
    assert.ok(cases.length >= 100);
    assert.ok(new Set(cases.map(({app}) => app)).size >= 10);
    const metrics = evaluateSearch(cases, buildIndex, search);
    assert.ok(metrics.top1 >= 0.85 && metrics.top3 >= 0.95, formatSearchMetrics(metrics, cases.length));
    print(`# ${formatSearchMetrics({...metrics, misses: []}, cases.length)}`);
});

const act = () => {};
const top = (entries, query) => {
    const [result] = search(entries, query);
    return result && labelPath(result);
};
const leaves = labels => buildIndex(labels.map(label => ({label, onActivate: act})));

test('modifier words inside ordinary queries stay words and only whole chords look up shortcuts', () => {
    assert.equal(top(buildIndex(mappingSpecs('vscode')), 'source control'), 'View > Source Control');
    assert.equal(top(buildIndex(mappingSpecs('gimp')), 'shift'), 'Filters > Distorts > Shift…');
    const firefox = buildIndex(mappingSpecs('firefox'));
    for (const query of ['ctrl t', 'ctrl+t', '^t', '<ctrl>t'])
        assert.deepEqual(search(firefox, query).map(labelPath), ['File > New Tab']);
    assert.equal(top(firefox, 'ctrl shift n'), 'History > Recently Closed Windows > Reopen Closed Window');
    assert.equal(top(firefox, 'cmd n'), 'File > New Window');
    const entries = buildIndex([
        {label: 'Paste', accel: '<Ctrl>v', onActivate: act},
        {label: 'Control Panel', onActivate: act},
        {label: 'Alt Text', onActivate: act},
    ]);
    assert.equal(top(entries, 'control panel'), 'Control Panel');
    assert.equal(top(entries, 'alt text'), 'Alt Text');
    assert.equal(top(entries, 'ctrl'), 'Paste');
});

test('synonyms reach menu path words and beat a typo of an unrelated word', () => {
    const kate = buildIndex(mappingSpecs('kate'));
    assert.equal(top(kate, 'preferences'), 'Settings > Configure Editor…');
    assert.equal(top(kate, 'options'), 'Settings > Configure Editor…');
    const entries = buildIndex([
        {label: 'Find References', onActivate: act},
        {label: 'Settings', children: [{label: 'Show Toolbar', onActivate: act}]},
    ]);
    assert.deepEqual(search(entries, 'preferences').map(labelPath), ['Settings > Show Toolbar', 'Find References']);
});

test('query words in order on neighbouring label words rank first without a short word bias', () => {
    assert.equal(top(buildIndex(mappingSpecs('firefox')), 'new t'), 'File > New Tab');
    assert.equal(top(leaves(['Tab New Group', 'New Tab Group']), 'new tab'), 'New Tab Group');
    assert.equal(top(leaves(['Go to Top', 'Toggle Tree']), 'tog t'), 'Toggle Tree');
});

test('a prefix of a synonym beats an acronym that mixes prefixes and initials', () => {
    assert.equal(top(buildIndex(mappingSpecs('firefox')), 'pref'), 'Edit > Settings');
    assert.equal(top(leaves(['Move to Previous Frame', 'Settings']), 'prefs'), 'Settings');
});

test('an exact word segment beats a typo', () => {
    assert.equal(top(leaves(['Café Crème', 'snake_case_name']), 'case'), 'snake_case_name');
});

test('generic and unknown words weigh little and stems of label words match', () => {
    assert.equal(top(buildIndex(mappingSpecs('chrome')), 'incognito mode'), 'File > New Incognito Window');
    assert.equal(top(buildIndex(mappingSpecs('libreoffice-writer')), 'spell check'), 'Tools > Spelling');
    assert.equal(top(buildIndex(mappingSpecs('firefox')), 'refresh page'), 'View > Reload');
    assert.equal(top(buildIndex(mappingSpecs('gimp')), 'invert the selection'), 'Select > Invert');
    assert.equal(top(leaves(['Zoom Tool', 'Rotate Tool']), 'zooming'), 'Zoom Tool');
    assert.equal(top(leaves(['Spell Check Document', 'Word Count']), 'spelling'), 'Spell Check Document');
    assert.deepEqual(search(leaves(['Blur', 'Ripple']), 'blur ripple'), []);
});

test('exact label words and truncated stems still match', () => {
    const kate = buildIndex(mappingSpecs('kate'));
    assert.equal(top(kate, 'spelling'), 'Tools > Spelling > Spelling…');
    assert.equal(top(leaves(['Zoom Tool', 'Rotate Tool']), 'zoomi'), 'Zoom Tool');
    assert.equal(top(leaves(['Save', 'Close']), 'saved'), 'Save');
});

test('inflected words can match a label stem regardless of language', () => {
    assert.equal(top(leaves(['Ajouter', 'Supprimer']), 'ajouterais'), 'Ajouter');
});

test('the in order bonus does not lift a long label over a short one with the same words', () => {
    const kate = buildIndex(mappingSpecs('kate'));
    assert.equal(top(kate, 'vertical split view'), 'View > Split View > Split Vertical');
    assert.equal(top(kate, 'vertical split'), 'View > Split View > Split Vertical');
    assert.equal(top(kate, 'new vertical split'), 'View > Split View > Move Document to New Vertical Split');
});

test('software synonym groups work in both directions and stay below direct label hits', () => {
    const groups = [
        ['Settings', 'Preferences', 'Options', 'Configure', 'Configuration'],
        ['Keyboard Shortcuts', 'Keybindings', 'Key Bindings', 'Hotkeys'],
        ['Extensions', 'Add-ons', 'Addons', 'Plugins', 'Plug-ins'],
        ['Private', 'Incognito'],
        ['Spelling', 'Spell Check', 'Spellcheck'],
        ['Reload', 'Refresh'],
        ['Folder', 'Directory'],
        ['Full Screen', 'Fullscreen'],
        ['Bookmark', 'Favourite', 'Favorite'],
        ['Screenshot', 'Screen Capture'],
    ];
    for (const group of groups) {
        for (const label of group) {
            const entries = leaves(['Unrelated Thing', `${label} Panel`]);
            for (const query of group.filter(term => term !== label))
                assert.equal(top(entries, query.toLowerCase()), `${label} Panel`, `${query} for ${label}`);
        }
    }
    assert.equal(top(leaves(['Favorites', 'Close']), 'bookmarks'), 'Favorites');
    assert.equal(top(leaves(['Reload', 'Refresh Feeds']), 'refresh'), 'Refresh Feeds');
    assert.equal(top(leaves(['Reload', 'Refresh Feeds']), 'refr'), 'Refresh Feeds');
    assert.equal(top(leaves(['Reload Page', 'Refresh']), 'reload'), 'Reload Page');
});

function measure(app, entries, queries) {
    const samples = [];
    for (let i = 0; i < 20; i++)
        queries.forEach(query => search(entries, query));
    for (let i = 0; i < 30; i++) {
        for (const query of queries) {
            const start = GLib.get_monotonic_time();
            search(entries, query);
            samples.push((GLib.get_monotonic_time() - start) / 1000);
        }
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.ceil(0.95 * samples.length) - 1];
    print(`# ${app} at ${entries.length} items over ${samples.length} searches: p95 ${p95.toFixed(3)} ms`);
}

test('query timing for the largest mapping and a 2000 item tree', () => {
    const gimp = buildIndex(mappingSpecs('gimp'));
    const synthetic = buildIndex(Array.from({length: 20}, (_v, i) => ({
        label: `Workspace ${i + 1}`,
        children: ['File Actions', 'Project Tools', 'View Options', 'Recent Documents', 'History'].map((label, j) => ({
            label,
            children: Array.from({length: 20}, (_w, k) => ({
                label: `${['Open', 'Build', 'Copy', 'Render', 'Inspect'][j]} ` +
                    `${['Document', 'Project', 'Archive', 'Selection'][k % 4]} ${i * 20 + k + 1}`,
                accel: '<Ctrl>t',
                onActivate() {},
            })),
        })),
    })));
    assert.equal(synthetic.length, 2000);
    measure('gimp', gimp, [
        'g', 'open a recent file', 'gausian blur', 'select all layers', 'edit layer mask',
        'view zoom in', 'render color curves', 'swtich to prefrences', 'ctrl shift n', 'unsharp',
    ]);
    measure('synthetic', synthetic, [
        'o', 'open', 'open recent doc', 'copy selection', 'inspect archive 47',
        'render selecton', 'project tool build', 'workspace 7 open doc', 'no matching commands heard', 'ctrl+t',
    ]);
});

await run();
