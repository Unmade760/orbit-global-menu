import GLib from 'gi://GLib';

import {test, run, assert} from './lib/testlib.js';
import {labelPath, mappingSpecs} from './lib/search-fixtures.js';
import {EXT_DIR, importWithStubs} from './lib/stubbed.js';

const {buildIndex, search, MAX_RESULTS, UsageHistory, UsageStore} = await import(`file://${EXT_DIR}/searchIndex.js`);

const act = () => {};

const MENUS = [
    {label: 'File', children: [
        {label: 'New', accel: '<Ctrl>n', onActivate: act},
        {separator: true},
        {label: 'Open Recent', children: [
            {label: 'blur-notes.txt', onActivate: act},
        ]},
        {label: 'Print', enabled: false, onActivate: act},
        {label: 'Header only'},
    ]},
    {label: 'Filters', children: [
        {label: 'Blur', children: [
            {label: 'Gaussian Blur', onActivate: act},
            {label: 'Motion Blur', accel: '<Shift><Ctrl>m', onActivate: act},
        ]},
        {label: 'Disabled', enabled: false, children: [
            {label: 'Hidden Blur', onActivate: act},
        ]},
        {label: 'Distorts', children: [
            {label: 'Ripple', onActivate: act},
        ]},
    ]},
];

const labels = results => results.map(e => e.label);

test('open new tab ranks the Firefox New Tab command first', () => {
    const [result] = search(buildIndex(mappingSpecs('firefox')), 'open new tab');
    assert.equal(result && labelPath(result), 'File > New Tab');
});

test('conversational words can be skipped and filler alone never qualifies', () => {
    const entries = buildIndex(mappingSpecs('firefox'));
    for (const [query, expect] of [
        ['create new window', 'File > New Window'],
        ['show downloads', 'Tools > Downloads'],
        ['make it full screen', 'View > Full Screen'],
    ]) {
        const [result] = search(entries, query);
        assert.equal(result && labelPath(result), expect);
    }
    assert.deepEqual(search(entries, 'open the quasar'), []);
    assert.deepEqual(search(entries, 'screenshot quasar nebula galaxy'), []);
});

test('matching rarer label words contributes more to ranking', () => {
    const top = common => {
        const entries = buildIndex([
            {label: 'Alpha Anchor', onActivate: act},
            {label: 'Bravo Anchor', onActivate: act},
            ...Array.from({length: 20}, (_v, i) => ({label: `${common} Item ${i}`, onActivate: act})),
        ]);
        return search(entries, 'open alpha bravo anchor')[0].label;
    };
    assert.equal(top('Alpha'), 'Bravo Anchor');
    assert.equal(top('Bravo'), 'Alpha Anchor');
});

test('Firefox path words work in either order and prefixes highlight typed characters', () => {
    const entries = buildIndex(mappingSpecs('firefox'));
    for (const [query, expect] of [
        ['file new tab', 'File > New Tab'],
        ['tab new file', 'File > New Tab'],
        ['view zoom in', 'View > Zoom > Zoom In'],
        ['npw', 'File > New Private Window'],
    ]) {
        assert.equal(labelPath(search(entries, query)[0]), expect);
    }
    const [partial] = search(entries, 'new ta');
    assert.equal(labelPath(partial), 'File > New Tab');
    assert.deepEqual(partial.ranges, [[0, 3], [4, 6]]);
    assert.equal(search(buildIndex(mappingSpecs('text-editor')), 'pref')[0].label, 'Preferences');
});

test('typos work with split words and other exact or synonymous terms', () => {
    const firefox = buildIndex(mappingSpecs('firefox'));
    assert.equal(search(firefox, 'fulscreen')[0].label, 'Full Screen');
    assert.equal(search(firefox, 'bokmark')[0].label, 'Bookmarks');
    assert.equal(search(firefox, 'prefrences')[0].label, 'Settings');
    assert.equal(search(buildIndex(mappingSpecs('text-editor')), 'prefrences')[0].label, 'Preferences');
    const entries = buildIndex([
        {label: 'Setings Profil', onActivate: act},
        {label: 'Preferences Profile', onActivate: act},
        {label: 'Settings Profile', onActivate: act},
    ]);
    assert.deepEqual(labels(search(entries, 'settings profile')),
        ['Settings Profile', 'Preferences Profile', 'Setings Profil']);
    assert.equal(search(entries, 'preferences profils')[0].label, 'Preferences Profile');
});

test('common synonyms work in both directions', () => {
    for (const [a, b] of [['settings', 'preferences'], ['options', 'settings'], ['quit', 'exit'],
        ['find', 'search'], ['delete', 'remove']]) {
        for (const [label, query] of [[a, b], [b, a]])
            assert.equal(search(buildIndex([{label, onActivate: act}]), query)[0]?.label, label);
    }
});

test('shortcut lookup uses the key and modifier set from the mapping', () => {
    const entries = buildIndex(mappingSpecs('firefox'));
    for (const query of ['ctrl t', 'ctrl+t', '^t', 'CONTROL + T', 'press control t']) {
        const results = search(entries, query);
        assert.deepEqual(results.map(labelPath), ['File > New Tab']);
        assert.deepEqual(results[0].ranges, []);
    }
    assert.equal(search(entries, 'shift ctrl+p')[0].label, 'New Private Window');
    assert.equal(search(entries, 'ctrl + +')[0].label, 'Zoom In');
    assert.equal(search(entries, 'alt left')[0].label, 'Back');
    assert.ok(search(entries, 'shift ctrl').some(entry => entry.label === 'New Private Window'));
    assert.deepEqual(search(entries, 'ctrl f12'), []);
    const chords = buildIndex([
        {label: 'Overview', accel: '<Super>space', onActivate: act},
        {label: 'Open Keybindings', accel: '<Ctrl>k <Ctrl>s', onActivate: act},
    ]);
    assert.equal(search(chords, 'cmd+space')[0].label, 'Overview');
    assert.equal(search(chords, 'ctrl+k ctrl+s')[0].label, 'Open Keybindings');
});

test('CJK substrings highlight within decoded mnemonic labels', () => {
    const entries = buildIndex([{label: '選択範囲をコピー(_C)…', mnemonic: true, onActivate: act}]);
    const [result] = search(entries, '範囲');
    assert.equal(result.label, '選択範囲をコピー…');
    assert.deepEqual(result.ranges, [[2, 4]]);
});

test('ties prefer shorter labels and then shallower paths before stable order', () => {
    const entries = buildIndex([
        {label: 'Root', children: [{label: 'Sub', children: [{label: 'Copy X', onActivate: act}]}]},
        {label: 'Copy Long', onActivate: act},
        {label: 'Copy Y', onActivate: act},
        {label: 'Copy Z', onActivate: act},
    ]);
    assert.deepEqual(labels(search(entries, 'copy')), ['Copy Y', 'Copy Z', 'Copy X', 'Copy Long']);
    assert.equal(search(entries, 'copy', undefined, entry => entry.label === 'Copy Z' ? 1 : 0)[0].label, 'Copy Z');
    const tabs = buildIndex([{label: 'Tab Export', onActivate: act}, {label: 'Tablet', onActivate: act}]);
    assert.equal(search(tabs, 'tab', undefined, entry => entry.label === 'Tablet' ? 1000 : 0)[0].label, 'Tab Export');
});

test('flattening keeps only enabled leaf items with an activation', () => {
    const entries = buildIndex(MENUS);
    assert.deepEqual(labels(entries), ['New', 'blur-notes.txt', 'Gaussian Blur', 'Motion Blur', 'Ripple']);
});

test('paths hold the display labels supplied by the provider', () => {
    const entries = buildIndex(MENUS);
    assert.deepEqual(entries[1].path, ['File', 'Open Recent']);
    assert.deepEqual(entries[2].path, ['Filters', 'Blur']);
    assert.equal(entries[0].accel, '<Ctrl>n');
    assert.equal(entries[2].accel, null);
});

test('an empty or blank query finds nothing', () => {
    const entries = buildIndex(MENUS);
    assert.deepEqual(search(entries, ''), []);
    assert.deepEqual(search(entries, '   '), []);
});

test('matching is case-insensitive across labels and paths', () => {
    const entries = buildIndex(MENUS);
    assert.deepEqual(labels(search(entries, 'GAUSS')), ['Gaussian Blur']);
    assert.deepEqual(labels(search(entries, 'n_ew')), []);
    assert.deepEqual(labels(search(entries, 'recent')), ['blur-notes.txt']);
});

test('disabled roots hide their whole branch and only actionable leaves enter the index', () => {
    const entries = buildIndex([
        {label: 'Disabled', enabled: false, children: [{label: 'Hidden', onActivate: act}]},
        {label: 'Root', children: [
            {label: 'Unloaded', submenu: true, onActivate: act},
            {label: 'Empty', children: [], onActivate: act},
            {label: 'Placeholder', action: false, onActivate: act},
            {label: 'Command', action: true, onActivate: act},
        ]},
        {label: 'Top-level action', action: true, onActivate: act},
    ]);
    assert.deepEqual(labels(entries), ['Command', 'Top-level action']);
    assert.equal(entries[0].onActivate, act);
    assert.deepEqual(entries[1].path, []);
});

test('literal single and double underscores survive in display labels and paths', () => {
    const entries = buildIndex([
        {label: 'App__Name', children: [{label: 'Open_Recent', onActivate: act}]},
    ]);
    assert.deepEqual(entries[0].path, ['App__Name']);
    assert.deepEqual(labels(search(entries, 'APP__NAME OPEN_RECENT')), ['Open_Recent']);
    assert.deepEqual(search(entries, 'App_Name'), []);
    assert.deepEqual(search(entries, 'OpenRecent'), []);
});

test('raw GTK mnemonic labels are decoded once before matching and display', () => {
    const entries = buildIndex([{label: '_App__Name', mnemonic: true, children: [
        {label: 'Open_Recent', mnemonic: true, onActivate: act}, {label: '_New', mnemonic: true, onActivate: act},
    ]}]);
    assert.deepEqual(entries[0].path, ['App_Name']);
    assert.deepEqual(labels(search(entries, 'app_name openrecent')), ['OpenRecent']);
    assert.deepEqual(search(entries, 'appname'), []);
    assert.deepEqual(labels(search(entries, 'new')), ['New']);
    assert.deepEqual(search(entries, 'new')[0].ranges, [[0, 3]]);
});

test('matching uses Unicode case folding and canonical equivalence', () => {
    const entries = buildIndex([
        {label: 'Café', children: [{label: 'Straße ΟΣ', onActivate: act}]},
    ]);
    assert.deepEqual(labels(search(entries, 'CAFE\u0301 STRASSE οσ')), ['Straße ΟΣ']);
    assert.deepEqual(labels(search(entries, 'ος')), ['Straße ΟΣ']);
});

test('every word must appear in the label or the path', () => {
    const entries = buildIndex(MENUS);
    assert.deepEqual(labels(search(entries, 'filters ripple')), ['Ripple']);
    assert.deepEqual(labels(search(entries, 'blur ripple')), []);
    assert.deepEqual(labels(search(entries, 'motion blur')), ['Motion Blur']);
});

test('label matches rank above path-only matches, then menu order', () => {
    const entries = buildIndex(MENUS);
    assert.deepEqual(labels(search(entries, 'blur')),
        ['blur-notes.txt', 'Motion Blur', 'Gaussian Blur']);
    assert.deepEqual(labels(search(entries, 'filters')),
        ['Ripple', 'Motion Blur', 'Gaussian Blur']);
    const ranked = buildIndex([
        {label: 'Edit', children: [{label: 'Edit Paste', onActivate: act}]},
        {label: 'Paste', children: [{label: 'Special', onActivate: act}]},
        {label: 'View', children: [{label: 'Paste As', onActivate: act}]},
    ]);
    assert.deepEqual(labels(search(ranked, 'paste')), ['Paste As', 'Edit Paste', 'Special']);
});

test('results are capped', () => {
    const many = [{label: 'Big', children: Array.from({length: 3000}, (_v, i) => ({label: `Item ${i}`, onActivate: act}))}];
    const entries = buildIndex(many);
    assert.equal(entries.length, 3000);
    const results = search(entries, 'item');
    assert.equal(results.length, MAX_RESULTS);
    assert.equal(results[0].label, 'Item 0');
    assert.equal(search(entries, 'big', 5).length, 5);
});

test('a large tree builds and searches quickly', () => {
    const tree = Array.from({length: 20}, (_m, m) => ({
        label: `Menu ${m}`,
        children: Array.from({length: 10}, (_s, s) => ({
            label: `Sub ${s}`,
            children: Array.from({length: 20}, (_i, i) => ({label: `Command ${m} ${s} ${i}`, onActivate: act})),
        })),
    }));
    const start = Date.now();
    const entries = buildIndex(tree);
    for (const query of ['c', 'co', 'com', 'command 7', 'sub 3 command 1', 'zzz'])
        search(entries, query);
    assert.equal(entries.length, 4000);
    assert.ok(Date.now() - start < 500, 'index and six searches over 4000 items took too long');
});

const APP = [
    {label: 'File', children: [
        {label: 'New Tab', accel: '<Ctrl>t', onActivate: act},
        {label: 'New Window', onActivate: act},
        {label: 'Save', onActivate: act},
        {label: 'Save As…', onActivate: act},
        {label: 'Export As', children: [
            {label: 'PNG', onActivate: act},
            {label: 'PDF', onActivate: act},
        ]},
        {label: 'Close Window', onActivate: act},
        {label: 'Quit', onActivate: act},
    ]},
    {label: 'Edit', children: [
        {label: 'Undo', onActivate: act},
        {label: 'Preferences', onActivate: act},
        {label: 'Settings Sync', onActivate: act},
        {label: 'Résumé Mode', onActivate: act},
        {label: 'Straße', onActivate: act},
        {label: 'Delete', onActivate: act},
    ]},
    {label: 'View', children: [
        {label: 'Zoom In', onActivate: act},
        {label: 'Toggle Full Screen', onActivate: act},
        {label: 'Mute', onActivate: act},
    ]},
];

const appIndex = () => buildIndex(APP);
const first = (entries, query) => search(entries, query)[0]?.label;

test('an exact word outranks a word prefix', () => {
    const entries = buildIndex([{label: 'M', children: [
        {label: 'Saved Tabs', onActivate: act},
        {label: 'Tab Save', onActivate: act},
    ]}]);
    assert.deepEqual(labels(search(entries, 'save')), ['Tab Save', 'Saved Tabs']);
});

test('a word prefix outranks initials across words', () => {
    const entries = buildIndex([{label: 'M', children: [
        {label: 'Show Annotations', onActivate: act},
        {label: 'Sample', onActivate: act},
    ]}]);
    assert.deepEqual(labels(search(entries, 'sa')), ['Sample', 'Show Annotations']);
});

test('initials and word starts across words find a command', () => {
    const entries = appIndex();
    assert.equal(first(entries, 'ntab'), 'New Tab');
    assert.equal(first(entries, 'nw'), 'New Window');
    assert.deepEqual(search(entries, 'ntab')[0].ranges, [[0, 1], [4, 7]]);
    assert.equal(first(entries, 'tfs'), 'Toggle Full Screen');
});

test('initials outrank a substring and a substring outranks a scattered subsequence', () => {
    const entries = buildIndex([{label: 'M', children: [
        {label: 'Batch Edit', onActivate: act},
        {label: 'Embed', onActivate: act},
        {label: 'Bleed Edges', onActivate: act},
    ]}]);
    assert.deepEqual(labels(search(entries, 'be')), ['Batch Edit', 'Bleed Edges', 'Embed']);
    const loose = buildIndex([{label: 'M', children: [
        {label: 'Mute Tab', onActivate: act},
        {label: 'Automatic', onActivate: act},
    ]}]);
    assert.equal(first(loose, 'tom'), 'Automatic');
    assert.equal(first(loose, 'mtab'), 'Mute Tab');
});

test('a subsequence scores word starts and penalizes gaps', () => {
    const entries = buildIndex([{label: 'M', children: [
        {label: 'Motion Blur', onActivate: act},
        {label: 'Monochrome Tablet', onActivate: act},
    ]}]);
    assert.equal(first(entries, 'mtnblr'), 'Motion Blur');
    assert.deepEqual(search(entries, 'mnbl')[0].ranges, [[0, 1], [5, 6], [7, 9]]);
    assert.equal(first(buildIndex([{label: 'Zoom', onActivate: act}]), 'zm'), 'Zoom');
    const scattered = buildIndex([{label: 'Automatic', onActivate: act}, {label: 'Ttac', onActivate: act}]);
    assert.deepEqual(labels(search(scattered, 'ttc')), ['Ttac', 'Automatic']);
});

test('typos are tolerated by length against label words only', () => {
    const entries = appIndex();
    assert.equal(first(entries, 'udno'), 'Undo');
    assert.equal(first(entries, 'qiut'), 'Quit');
    assert.equal(first(entries, 'prefereces'), 'Preferences');
    assert.equal(first(entries, 'prefetemces'), 'Preferences');
    assert.equal(first(buildIndex([{label: 'qqqqqqabc', onActivate: act}]), 'qqqqqqca'), 'qqqqqqabc');
    assert.deepEqual(search(entries, 'qiutt'), [], 'two edits are too many below eight characters');
    assert.deepEqual(search(entries, 'mtu'), [], 'no typo tolerance below four characters');
    assert.deepEqual(search(entries, 'xedit'), [], 'no typo match against the path');
    assert.deepEqual(search(entries, 'pnfx'), []);
});

test('a label typo outranks a direct hit in the path and highlights the label', () => {
    const entries = buildIndex([{label: 'Saev', children: [
        {label: 'X', onActivate: act}, {label: 'Save', onActivate: act},
    ]}]);
    const results = search(entries, 'saev');
    assert.deepEqual(labels(results), ['Save', 'X']);
    assert.deepEqual(results[0].ranges, [[0, 4]]);
});

test('every token must match somewhere in any order', () => {
    const entries = appIndex();
    assert.deepEqual(labels(search(entries, 'export png')), ['PNG']);
    assert.deepEqual(labels(search(entries, 'png export')), ['PNG']);
    assert.deepEqual(labels(search(entries, 'file save')), ['Save', 'Save As…']);
    assert.deepEqual(search(entries, 'export zebra'), []);
});

test('a label match outranks a path-only match and a whole-label match comes first', () => {
    const entries = buildIndex([
        {label: 'Export', children: [{label: 'Image', onActivate: act}]},
        {label: 'File', children: [{label: 'Export Image Later', onActivate: act}, {label: 'Export', onActivate: act}]},
    ]);
    assert.deepEqual(labels(search(entries, 'export')), ['Export', 'Export Image Later', 'Image']);
    assert.deepEqual(labels(search(entries, 'export image')), ['Export Image Later', 'Image']);
    const exact = appIndex();
    assert.equal(first(exact, 'save as'), 'Save As…');
});

test('shorter labels win ties and then menu order', () => {
    const entries = buildIndex([{label: 'M', children: [
        {label: 'Copy Link Address', onActivate: act},
        {label: 'Copy Link', onActivate: act},
        {label: 'Copy Path', onActivate: act},
    ]}]);
    assert.deepEqual(labels(search(entries, 'copy')), ['Copy Link', 'Copy Path', 'Copy Link Address']);
});

test('synonyms find commands and rank below every strong direct hit', () => {
    const entries = appIndex();
    assert.deepEqual(labels(search(entries, 'settings')), ['Settings Sync', 'Preferences']);
    assert.equal(first(entries, 'options'), 'Preferences');
    assert.equal(first(entries, 'exit'), 'Quit');
    assert.equal(first(entries, 'remove'), 'Delete');
    assert.equal(first(entries, 'revert'), 'Undo');
    assert.equal(first(entries, 'enlarge'), 'Zoom In');
    assert.equal(first(entries, 'fullscreen'), 'Toggle Full Screen');
    assert.equal(first(entries, 'exit window'), 'Close Window');
    assert.equal(first(entries, 'sett'), 'Settings Sync');
    assert.deepEqual(search(entries, 'enlarge')[0].ranges, [[0, 4], [5, 7]]);
});

test('a direct path hit ranks ahead of a label synonym even with a usage boost', () => {
    const entries = buildIndex([
        {label: 'Preferences', onActivate: act},
        {label: 'Settings', children: [{label: 'Brightness', onActivate: act}]},
    ]);
    assert.deepEqual(labels(search(entries, 'settings', undefined, entry => entry.label === 'Preferences' ? 3 : 0)),
        ['Brightness', 'Preferences']);
});

test('multi-word synonyms match in either order alongside other tokens', () => {
    const entries = buildIndex([{label: 'File', children: [{label: 'Close', onActivate: act}]}]);
    assert.equal(first(entries, 'exit window'), 'Close');
    assert.equal(first(entries, 'window exit'), 'Close');
    assert.equal(first(entries, 'window file exit'), 'Close');
});

test('apostrophe variants match and punctuation distinguishes the whole label', () => {
    const entries = buildIndex(['Cant', "Can't", 'Can’t', 'Canʼt'].map(label => ({label, onActivate: act})));
    for (const query of ["Can't", 'Can’t', 'Canʼt']) {
        const results = search(entries, query);
        assert.deepEqual(labels(results).slice(0, 3), ["Can't", 'Can’t', 'Canʼt']);
        assert.deepEqual(results[0].ranges, [[0, 5]]);
    }
    assert.equal(first(entries, 'cant'), 'Cant');
});

test('accents and case folding match on both sides', () => {
    const entries = appIndex();
    assert.equal(first(entries, 'resume'), 'Résumé Mode');
    assert.equal(first(entries, 'RÉSUMÉ'), 'Résumé Mode');
    assert.equal(first(entries, 'strasse'), 'Straße');
    assert.deepEqual(search(entries, 'resume')[0].ranges, [[0, 6]]);
    assert.deepEqual(search(entries, 'strass')[0].ranges, [[0, 5]]);
    const decomposed = buildIndex([{label: 'Café Menu', onActivate: act}]);
    assert.deepEqual(search(decomposed, 'cafe')[0].ranges, [[0, 5]]);
});

test('ellipses and trailing punctuation are ignored', () => {
    const entries = buildIndex([{label: 'M', children: [
        {label: 'Open…', onActivate: act},
        {label: 'Print...', onActivate: act},
        {label: 'Really?', onActivate: act},
    ]}]);
    assert.deepEqual(labels(search(entries, 'open')), ['Open…']);
    assert.deepEqual(search(entries, 'open')[0].ranges, [[0, 4]]);
    assert.equal(search(entries, 'print')[0].label, 'Print...');
    assert.equal(first(entries, 'really'), 'Really?');
});

test('highlight ranges cover only label characters', () => {
    const entries = appIndex();
    assert.deepEqual(search(entries, 'export png')[0].ranges, [[0, 3]]);
    assert.deepEqual(search(entries, 'save as')[0].ranges, [[0, 4], [5, 7]]);
    assert.deepEqual(search(entries, 'tab new')[0].ranges, [[0, 3], [4, 7]]);
});

test('highlight ranges use UTF-16 offsets within and after astral letters', () => {
    const entries = buildIndex([{label: '𐐀A', onActivate: act}]);
    assert.deepEqual(search(entries, '𐐀')[0].ranges, [[0, 2]]);
    assert.deepEqual(search(entries, 'a')[0].ranges, [[2, 3]]);
});

test('disabled items and separators never appear', () => {
    const entries = buildIndex(MENUS);
    for (const query of ['print', 'hidden', 'disabled', 'header'])
        assert.deepEqual(search(entries, query).filter(r => ['Print', 'Hidden Blur', 'Header only'].includes(r.label)), []);
});

test('items run through search rank higher next time for the same app only', () => {
    const entries = buildIndex([{label: 'M', children: [
        {label: 'Copy Link', onActivate: act},
        {label: 'Copy Path', onActivate: act},
    ]}]);
    const usage = new UsageHistory();
    const boost = app => entry => usage.count(app, entry);
    assert.deepEqual(labels(search(entries, 'copy', undefined, boost('a'))), ['Copy Link', 'Copy Path']);
    usage.record('a', entries[1]);
    assert.deepEqual(labels(search(entries, 'copy', undefined, boost('a'))), ['Copy Path', 'Copy Link']);
    assert.deepEqual(labels(search(entries, 'copy', undefined, boost('b'))), ['Copy Link', 'Copy Path']);
    assert.deepEqual(labels(usage.recent('a', entries)), ['Copy Path']);
    usage.record('a', entries[0]);
    assert.deepEqual(labels(usage.recent('a', entries)), ['Copy Link', 'Copy Path']);
    assert.deepEqual(usage.recent('b', entries), []);
});

test('usage history is capped', () => {
    const usage = new UsageHistory(3);
    const entries = buildIndex([{label: 'M', children: Array.from({length: 5}, (_v, i) => ({label: `Item ${i}`, onActivate: act}))}]);
    entries.forEach(entry => usage.record('a', entry));
    assert.deepEqual(labels(usage.recent('a', entries)), ['Item 4', 'Item 3', 'Item 2']);
    assert.equal(usage.count('a', entries[0]), 0);
});

test('usage follows the app and the label path, not the row key', () => {
    const usage = new UsageHistory();
    const specs = key => [{label: 'File', children: [{label: 'Save', key, onActivate: act}]}];
    usage.record('a', buildIndex(specs('old:1'))[0]);
    assert.equal(usage.count('a', buildIndex(specs('new/save'))[0]), 1);
    assert.equal(usage.count('b', buildIndex(specs('new/save'))[0]), 0);
    assert.equal(usage.count('a', buildIndex([{label: 'Edit', children: [{label: 'Save', onActivate: act}]}])[0]), 0);
});

test('usage and recents distinguish shortcuts and targets with the same label path', () => {
    const gnote = buildIndex(mappingSpecs('gnote')).filter(entry => entry.label === 'Open Actions Menu');
    const targets = buildIndex(['one', 'two'].map(target => ({
        label: 'Open Tab', searchAction: ['app.open-tab', target], onActivate: act,
    })));
    const native = buildIndex(['one', 'two'].map(target => ({
        label: 'Open Tab', key: `\x1f_Open Tab\x1fapp.open-tab\x1f${target}`, onActivate: act,
    })));
    const actions = buildIndex(['app.open-tab', 'app.close-tab'].map(action => ({label: 'Tab', action, onActivate: act})));
    for (const entries of [gnote, targets, native, actions]) {
        const usage = new UsageHistory();
        usage.record('app', entries[0]);
        assert.equal(usage.count('app', entries[1]), 0);
        assert.deepEqual(usage.recent('app', entries).map(entry => entry.usageAction), [entries[0].usageAction]);
        usage.record('app', entries[1]);
        usage.record('app', entries[1]);
        assert.equal(usage.count('app', entries[0]), 1);
        assert.equal(usage.count('app', entries[1]), 2);
        assert.deepEqual(usage.recent('app', entries).map(entry => entry.usageAction), [entries[1].usageAction, entries[0].usageAction]);
    }
});

test('restored usage keeps order, drops bad rows and stays capped', () => {
    const entries = buildIndex([{label: 'M', children: Array.from({length: 5}, (_v, i) => ({label: `Item ${i}`, onActivate: act}))}]);
    const source = new UsageHistory();
    entries.forEach(entry => source.record('a', entry));
    source.record('a', entries[1]);
    const saved = JSON.parse(JSON.stringify(source.toJSON()));
    const usage = new UsageHistory(3);
    usage.record('a', entries[0]);
    usage.restore([...saved, ['x', -1], ['y', 'many'], 'junk', [7, 2]]);
    assert.deepEqual(labels(usage.recent('a', entries)), ['Item 0', 'Item 1', 'Item 4']);
    assert.equal(usage.count('a', entries[0]), 2, 'a count from before the load adds up');
    assert.equal(usage.count('a', entries[1]), 2);
    assert.equal(usage.toJSON().length, 3);
    usage.restore(null);
    assert.equal(usage.toJSON().length, 3);
});

const wait = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));
const usageEntries = buildIndex([{label: 'File', children: [
    {label: 'Save', onActivate: act}, {label: 'Print', onActivate: act},
]}]);
const readUsage = path => GLib.file_test(path, GLib.FileTest.EXISTS)
    ? JSON.parse(new TextDecoder().decode(GLib.file_get_contents(path)[1])) : null;

test('usage is saved once after a quiet spell and loaded again after a restart', async () => {
    const path = `${GLib.dir_make_tmp('gm-usage-XXXXXX')}/global-menu/search-usage.json`;
    const usage = new UsageHistory();
    const store = new UsageStore(path, usage, 60);
    let writes = 0;
    const file = store._file;
    const write = file.replace_contents_bytes_async.bind(file);
    file.replace_contents_bytes_async = (...args) => {
        writes++;
        write(...args);
    };
    await store.load();
    for (const entry of [usageEntries[0], usageEntries[1], usageEntries[0]]) {
        usage.record('editor', entry);
        store.schedule();
        assert.equal(readUsage(path), null, 'nothing is written at once');
    }
    await wait(30);
    assert.equal(writes, 0, 'a burst waits for the debounce');
    await wait(120);
    assert.equal(writes, 1);
    assert.equal(readUsage(path).usage.length, 2);
    store.destroy();
    assert.equal(writes, 1, 'nothing new to save on disable');

    const restarted = new UsageHistory();
    const again = new UsageStore(path, restarted, 60);
    await again.load();
    assert.equal(restarted.count('editor', usageEntries[0]), 2);
    assert.deepEqual(labels(restarted.recent('editor', usageEntries)), ['Save', 'Print']);
    again.destroy();
});

test('disable saves pending usage and never overwrites a file it has not loaded', async () => {
    const path = `${GLib.dir_make_tmp('gm-usage-XXXXXX')}/search-usage.json`;
    const usage = new UsageHistory();
    const store = new UsageStore(path, usage);
    await store.load();
    usage.record('editor', usageEntries[1]);
    store.schedule();
    store.destroy();
    assert.equal(readUsage(path), null, 'the write is asynchronous');
    await wait(50);
    const saved = readUsage(path);
    assert.equal(saved.usage.length, 1);

    const early = new UsageStore(path, new UsageHistory());
    early.load();
    early.destroy();
    await wait(50);
    assert.deepEqual(readUsage(path), saved, 'a load still in flight keeps the old file');
});

test('quick re-enable waits for a disable flush and merges uses recorded before loading', async () => {
    const path = `${GLib.dir_make_tmp('gm-usage-XXXXXX')}/search-usage.json`;
    const saved = new UsageHistory();
    saved.record('editor', usageEntries[0]);
    GLib.file_set_contents(path, JSON.stringify({version: 1, usage: saved.toJSON()}));

    const early = new UsageHistory();
    const store = new UsageStore(path, early);
    store.load();
    early.record('editor', usageEntries[0]);
    early.record('editor', usageEntries[1]);
    store.schedule();
    store.destroy();
    early.clear();

    const usage = new UsageHistory();
    const restarted = new UsageStore(path, usage);
    await restarted.load();
    assert.equal(usage.count('editor', usageEntries[0]), 2);
    assert.deepEqual(labels(usage.recent('editor', usageEntries)), ['Print', 'Save']);
    restarted.destroy();
});

test('disable replaces a queued save with one final snapshot while a write is in flight', async () => {
    const path = `${GLib.dir_make_tmp('gm-usage-XXXXXX')}/search-usage.json`;
    const usage = new UsageHistory();
    const store = new UsageStore(path, usage, 0);
    const file = store._file;
    const replace = file.replace_contents_bytes_async.bind(file);
    const writes = [];
    let releaseWrite;
    let writeStarted;
    const started = new Promise(resolve => { writeStarted = resolve; });
    file.replace_contents_bytes_async = (...args) => {
        writes.push(JSON.parse(new TextDecoder().decode(args[0].get_data())).usage);
        if (writes.length === 1) {
            releaseWrite = () => replace(...args);
            writeStarted();
        } else {
            replace(...args);
        }
    };
    store.load();
    const record = () => {
        usage.record('editor', usageEntries[0]);
        store.schedule();
    };
    record();
    await started;
    record();
    await wait(30);
    record();
    store.destroy();
    store.destroy();
    record();

    const after = new UsageHistory();
    const restarted = new UsageStore(path, after);
    const loaded = restarted.load();
    await wait(30);
    assert.equal(writes.length, 1);
    releaseWrite();
    await loaded;
    assert.deepEqual(writes.map(rows => rows[0][1]), [1, 3]);
    assert.equal(after.count('editor', usageEntries[0]), 3);
    restarted.destroy();
});

test('disable during directory creation starts only the final replacement', async () => {
    const path = `${GLib.dir_make_tmp('gm-usage-XXXXXX')}/global-menu/search-usage.json`;
    const usage = new UsageHistory();
    const store = new UsageStore(path, usage, 0);
    const file = store._file;
    const dir = file.get_parent();
    file.get_parent = () => dir;
    const make = dir.make_directory_async.bind(dir);
    const replace = file.replace_contents_bytes_async.bind(file);
    const writes = [];
    let releaseDirectory;
    let directoryStarted;
    const started = new Promise(resolve => { directoryStarted = resolve; });
    dir.make_directory_async = (...args) => {
        dir.make_directory_async = make;
        releaseDirectory = () => make(...args);
        directoryStarted();
    };
    file.replace_contents_bytes_async = (...args) => {
        writes.push(JSON.parse(new TextDecoder().decode(args[0].get_data())).usage[0][1]);
        replace(...args);
    };
    await store.load();
    usage.record('editor', usageEntries[0]);
    store.schedule();
    await started;
    usage.record('editor', usageEntries[0]);
    store.schedule();
    store.destroy();
    releaseDirectory();

    const restarted = new UsageStore(path, new UsageHistory());
    await restarted.load();
    assert.deepEqual(writes, [2]);
    restarted.destroy();
});

test('usage saves when multiple levels of the cache path are missing', async () => {
    const path = `${GLib.dir_make_tmp('gm-usage-XXXXXX')}/missing/cache/global-menu/search-usage.json`;
    const usage = new UsageHistory();
    const store = new UsageStore(path, usage);
    await store.load();
    usage.record('editor', usageEntries[0]);
    store.schedule();
    store.destroy();
    const restarted = new UsageStore(path, new UsageHistory());
    await restarted.load();
    assert.deepEqual(readUsage(path)?.usage, usage.toJSON());
    restarted.destroy();
});

test('usage starts empty when the file is much larger than the history limit', async () => {
    const path = `${GLib.dir_make_tmp('gm-usage-XXXXXX')}/search-usage.json`;
    const usage = new UsageHistory();
    usage.record('editor', usageEntries[0]);
    GLib.file_set_contents(path, JSON.stringify({version: 1, usage: usage.toJSON()}) + ' '.repeat(8 * 1024 * 1024));
    const empty = new UsageHistory();
    const store = new UsageStore(path, empty);
    await store.load();
    assert.deepEqual(empty.toJSON(), []);
    store.destroy();
});

const item = label => ({label, mnemonic: true, onActivate: act});
const EDITOR = [
    {label: '_File', mnemonic: true, children: [
        item('_New'), item('New _Window'), item('New _Tab'), item('_Open…'),
        {label: 'Open _Recent', mnemonic: true, children: [item('notes.txt'), item('todo.md')]},
        item('_Save'), item('Save _As…'), item('Save A_ll'), item('_Revert'), item('_Print…'), item('Export _Initials'),
        item('_Close Tab'), item('Close _Window'), item('_Quit'),
    ]},
    {label: '_Edit', mnemonic: true, children: [
        item('_Undo'), item('_Redo'), item('Cu_t'), item('_Copy'), item('_Paste'), item('_Delete'),
        item('Select _All'), item('_Duplicate Line'), item('_Join Lines'), item('Toggle _Comment'),
        item('Sort _Lines'), item('Convert to _Uppercase'), item('Convert to _Lowercase'),
        {label: 'Line _Endings', mnemonic: true, children: [item('_Unix (LF)'), item('_Windows (CRLF)')]},
        item('_Preferences'),
    ]},
    {label: '_View', mnemonic: true, children: [
        item('_Statusbar'), item('_Line Numbers'), item('_Highlight Current Line'), item('Show _Right Margin'),
        item('_Wrap Text'), item('_Fullscreen'), item('Zoom _In'), item('Zoom _Out'), item('_Reset Zoom'),
        {label: '_Tab Width', mnemonic: true, children: [item('_Two Spaces'), item('_Four Spaces'), item('_Eight Spaces')]},
        {label: 'Highlight _Mode', mnemonic: true, children: [
            item('_Automatic'), item('_Plain Text'), item('P_ython'), item('_Markdown'), item('_JavaScript'),
        ]},
    ]},
    {label: '_Search', mnemonic: true, children: [
        item('_Find…'), item('Find _Next'), item('Find _Previous'), item('_Replace…'),
        item('_Clear Highlight'), item('Go to _Line…'),
    ]},
    {label: '_Tools', mnemonic: true, children: [
        item('_Check Spelling'), item('Set _Language…'), item('_Insert Date and Time'), item('_Document Statistics'),
    ]},
    {label: '_Help', mnemonic: true, children: [
        item('_Help'), item('_Keyboard Shortcuts'), item('_About Text Editor'),
    ]},
];

const before = (results, a, b) => {
    const order = labels(results);
    assert.ok(order.includes(a) && order.includes(b), `${a} and ${b} both listed in ${order}`);
    assert.ok(order.indexOf(a) < order.indexOf(b), `${a} before ${b} in ${order}`);
};

test('a synonym outranks a scattered subsequence in a text editor menu', () => {
    const entries = buildIndex(EDITOR);
    assert.ok(entries.length >= 60, `editor fixture has ${entries.length} items`);
    const results = search(entries, 'exit');
    before(results, 'Quit', 'About Text Editor');
    before(results, 'Quit', 'Export Initials');
});

for (const query of ['ullscren', 'fulscreen']) {
    test(`fullscreen ranks first and highlights the full word for ${query}`, () => {
        const [result] = search(buildIndex(EDITOR), query);
        assert.equal(result?.label, 'Fullscreen');
        assert.deepEqual(result.ranges, [[0, 'Fullscreen'.length]]);
    });
}

test('word hits in labels and paths outrank scattered subsequences', () => {
    const entries = buildIndex(EDITOR);
    const tab = search(entries, 'tab');
    assert.deepEqual(labels(tab).slice(0, 2), ['New Tab', 'Close Tab']);
    for (const label of ['Two Spaces', 'Four Spaces', 'Eight Spaces'])
        before(tab, label, 'Statusbar');
    const line = search(entries, 'line');
    assert.deepEqual(labels(line).slice(0, 2), ['Line Numbers', 'Go to Line…']);
    for (const label of ['Go to Line…', 'Line Numbers', 'Duplicate Line', 'Unix (LF)'])
        before(line, label, 'Plain Text');
    assert.deepEqual(labels(line).slice(-1), ['Plain Text']);
});

test('weak hits stay visible and prefixes still lead in a text editor menu', () => {
    const entries = buildIndex(EDITOR);
    assert.ok(labels(search(entries, 'ttc')).includes('Automatic'));
    assert.deepEqual(labels(search(entries, 'sa')).slice(0, 3), ['Save', 'Save As…', 'Save All']);
});

test('5000 entries and a three-token query rank quickly', () => {
    const tree = [{label: 'Advanced Command Number Action', children: Array.from({length: 5000}, (_v, i) => ({
        label: `Open Document Item ${i}`, onActivate: act,
    }))}];
    const entries = buildIndex(tree);
    assert.equal(entries.length, 5000);
    const query = 'advancd commnd actin';
    assert.equal(search(entries, query).length, MAX_RESULTS);
    const runs = 12;
    const start = GLib.get_monotonic_time();
    for (let i = 0; i < runs; i++)
        search(entries, query);
    const ms = (GLib.get_monotonic_time() - start) / 1000 / runs;
    print(`# search timing: ${ms.toFixed(1)} ms for 5000 entries and ${query}`);
    assert.ok(ms < 100, `ranking took ${ms} ms`);
});

test('the subsequence comment describes the match without naming a tool', () => {
    const source = new TextDecoder().decode(GLib.file_get_contents(`${EXT_DIR}/searchIndex.js`)[1]);
    assert.ok(source.split('\n').includes('// tighten the match window then reward word starts and runs'));
});

test('delayed shortcut sends and action fallbacks recheck whether dispatch is safe', async () => {
    const [, bytes] = GLib.file_get_contents(`${EXT_DIR}/keySynth.js`);
    const keySynth = await importWithStubs('keySynth.js', {
        locals: {
            'keySynth.js': new TextDecoder().decode(bytes)
                .replace("'gi://Clutter'", "'resource:///gm-test/Clutter.js'")
                .replace("'gi://Gio'", "'resource:///gm-test/Gio.js'"),
        },
        resources: {
            'resource:///gm-test/Clutter.js':
                'export default {InputDeviceType: {KEYBOARD_DEVICE: 0}, KeyState: {PRESSED: 1, RELEASED: 0}};',
            'resource:///gm-test/Gio.js': `
export default {
    DBus: {session: {call: (...args) => globalThis.gmSearchCalls.push(args.at(-1))}},
    DBusCallFlags: {NONE: 0},
};
`,
        },
    });
    const calls = globalThis.gmSearchCalls = [];
    const keys = [];
    const window = {gtk_unique_bus_name: ':1.42', gtk_application_object_path: '/org/example/App'};
    const device = {
        notify_keyval: (_time, key, state) => keys.push([key, state]),
        run_dispose() {},
    };
    globalThis.global = {
        display: {get_focus_window: () => window},
        stage: {context: {get_backend: () => ({get_default_seat: () => ({create_virtual_device: () => device})})}},
    };
    const waitForDispatch = () => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 130, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
    let allowed = true;
    const canActivate = () => allowed;
    let dispatches = 0;
    const dispatched = () => dispatches++;
    keySynth.sendShortcutAfterMenu('space', canActivate, dispatched);
    keySynth.activateActionAfterMenu('test', undefined, 'space', canActivate, dispatched);
    allowed = false;
    await waitForDispatch();
    assert.deepEqual(keys, []);
    assert.equal(calls.length, 0);
    assert.equal(dispatches, 0);

    allowed = true;
    keySynth.activateActionAfterMenu('test', undefined, 'space', canActivate, dispatched);
    keySynth.activateActionAfterMenu('test', undefined, 'space', canActivate, dispatched);
    keySynth.activateActionAfterMenu('test', undefined, 'space', canActivate, dispatched);
    keySynth.sendShortcutAfterMenu('space', canActivate, dispatched);
    await waitForDispatch();
    assert.equal(calls.length, 3);
    assert.deepEqual(keys.splice(0), [[32, 1], [32, 0]]);
    assert.equal(dispatches, 1);
    const refused = {call_finish() { throw new Error('action refused'); }};
    allowed = false;
    calls[0](refused, null);
    assert.deepEqual(keys, []);
    allowed = true;
    calls[1](refused, null);
    assert.deepEqual(keys, [[32, 1], [32, 0]]);
    calls[2]({call_finish() {}}, null);
    assert.equal(dispatches, 3);
    keySynth.cancelPendingShortcuts();
});

await run();
