
import {partitionAppMenu} from './appMenuPartition.js';
import {MenuBarButton} from './menuBarButton.js';
import {addBarButton} from './panelBar.js';
import {activateActionAfterMenu, sendShortcutAfterMenu} from './keySynth.js';

export class ShortcutMenu {
	constructor(uuid, onMenusChanged) {
		this._uuid = uuid;
		this._onMenusChanged = onMenusChanged;
		this._buttons = [];
		this._activeCount = 0;
		this._mapping = null;
		this._foldName = null;
		this._window = null;
		this._mappingVersion = 0;
		this._appMenuSource = null;
	}

	setMapping(mapping, foldName = null, window = null) {
		// the daemon resends empty trees so rebuilding the same
		// mapping would close an open menu
		if (mapping === this._mapping && foldName === this._foldName && window === this._window)
			return;
		this._mapping = mapping;
		this._foldName = foldName;
		this._window = window;
		const version = ++this._mappingVersion;
		const canActivate = () => version === this._mappingVersion;
		const {folded, kept: menus} = partitionAppMenu(mapping?.menus ?? [], foldName,
			menu => menu.label, menu => menu.items);
		menus.forEach((menu, index) => {
			let btn = this._buttons[index];
			if (btn) {
				btn.setLabel(menu.label);
			} else {
				btn = new MenuBarButton(menu.label);
				addBarButton(`${this._uuid}-shortcut-${index}`, btn, 1 + index);
				this._buttons.push(btn);
			}
			// a large mapping costs too many actors to build on every focus change
			btn.show();
			btn.setItems(() => this._toSpecs(menu.items, canActivate));
		});
		// switching apps must not tear down the panel
		// so park the extra buttons until a mapping needs them again
		for (let index = menus.length; index < this._buttons.length; index++)
			this._hideButton(this._buttons[index]);
		this._activeCount = menus.length;
		this._setAppMenu(folded ? () => this._toSpecs(folded.items, canActivate) : null);
	}

	appMenuSource() {
		return this._appMenuSource;
	}

	hasMenus() {
		return this._activeCount > 0;
	}

	searchMenus(mapping, canActivate) {
		return (mapping?.menus ?? []).map(menu => ({
			label: menu.label,
			children: this._toSpecs(menu.items, canActivate, true),
		}));
	}

	closeAllMenus() {
		this._buttons.forEach(btn => btn.menu.close());
	}

	_hideButton(btn) {
		btn.menu.close();
		btn.hide();
	}

	clear() {
		this._mappingVersion++;
		this._mapping = null;
		this._foldName = null;
		this._window = null;
		this._activeCount = 0;
		this._buttons.forEach(btn => btn.destroy());
		this._buttons = [];
		this._setAppMenu(null);
	}

	destroy() {
		this._onMenusChanged = null;
		this.clear();
	}

	_setAppMenu(source) {
		this._appMenuSource = source;
		this._onMenusChanged?.();
	}

	_toSpecs(items, canActivate, forSearch = false) {
		const guarded = activate => (dispatched, revision) => {
			const allowed = forSearch ? () => canActivate(revision) : canActivate;
			if (!allowed || allowed())
				activate(forSearch ? dispatched : undefined, allowed);
		};
		return items.map(item => {
			if (item.separator)
				return {separator: true};
			if (item.items)
				return {label: item.label, children: this._toSpecs(item.items, canActivate, forSearch)};
			if (item.action) {
				const spec = {
					label: item.label,
					accel: item.shortcut,
					onActivate: guarded((dispatched, allowed) =>
						activateActionAfterMenu(item.action, item.target, item.shortcut, allowed, dispatched)),
				};
				if (forSearch)
					spec.searchAction = [item.action, item.target];
				return spec;
			}
			if (item.shortcut) {
				return {
					label: item.label,
					accel: item.shortcut,
					onActivate: guarded((dispatched, allowed) => sendShortcutAfterMenu(item.shortcut, allowed, dispatched)),
				};
			}
			return {label: item.label, enabled: false};
		});
	}
}
