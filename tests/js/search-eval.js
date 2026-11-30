import System from 'system';

import {buildIndex, search} from '../../global-menu@unmade.space/searchIndex.js';
import {evaluateSearch, formatSearchMetrics, readSearchJson} from './lib/search-fixtures.js';

if (ARGV.length !== 1) {
    printerr('Usage: search-eval.js QUERIES.json');
    System.exit(2);
}

const {cases} = readSearchJson(ARGV[0]);
if (!Array.isArray(cases) || cases.length === 0) {
    printerr('Expected a nonempty cases array');
    System.exit(2);
}
print(formatSearchMetrics(evaluateSearch(cases, buildIndex, search), cases.length));
