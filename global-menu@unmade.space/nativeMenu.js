
import GLib from 'gi://GLib';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {joinSections, partitionAppMenu} from './appMenuPartition.js';
import {MenuBarButton} from './menuBarButton.js';
import {stripMnemonic} from './menuLabels.js';
import {addBarButton} from './panelBar.js';

const barNodes = nodes => nodes.filter(n => !n.separator && !n.appMenu && stripMnemonic(n.label));

export function hasBarMenus(nodes) {
	return barNodes(nodes).length > 0;
}

function toOrnament(toggleType, toggleState) {
	if (toggleType === 'checkmark')
		return toggleState ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE;
	if (toggleType === 'radio')
		return toggleState ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE;
	return undefined;
}

function isEnabled(node) {
	return node.enabled !== false && (node.submenu || !!node.children || node.action !== false);
}

function collectState(nodes, parentEnabled = true, state = new Map()) {
	for (const node of nodes) {
		if (node.separator)
			continue;
		const enabled = parentEnabled && isEnabled(node);
		if (node.key) {
			state.set(node.key, {
				enabled,
				actionable: !node.submenu && !node.children,
				ornament: toOrnament(node.toggleType, node.toggleState),
			});
		}
		if (node.children)
			collectState(node.children, enabled, state);
	}
	return state;
}

export class NativeMenu {
	constructor(proxy, uuid, onMenusChanged) {
		this._proxy = proxy;
		this._uuid = uuid;
		this._onMenusChanged = onMenusChanged;
		this._appMenuSource = null;
		this._buttons = [];
		this._shownJson = null;
		this._menuVersion = 0;
		this._stateByKey = new Map();
		this._pendingNodes = null;
		this._pendingFold = null;
		this._rebuildIdleId = 0;
		this._appButton = null;
		this._appButtonId = 0;
	}

	trackAppButton(button) {
		this._appButton = button;
		this._appButtonId = button.menu.connect('open-state-changed', (_menu, open) => {
			if (open) {
				if (this._pendingNodes)
					this._applyToMenu(button.itemsMenu);
			} else {
				this._scheduleRebuildIfPending();
			}
		});
	}

	hasMenus() {
		return this._buttons.length > 0;
	}

	setItems(nodes, foldName = null) {
		const json = JSON.stringify([foldName, nodes]);
		const unchanged = json === this._shownJson;
		if (unchanged && !this._pendingNodes)
			return;
		this._stateByKey = collectState(nodes);
		if (unchanged) {
			this._pendingNodes = null;
			this._applyState();
			return;
		}
		// rebuilding would destroy a menu the user is navigating
		// so wait until all menus are closed
		if (this._anyOpen()) {
			this._pendingNodes = nodes;
			this._pendingFold = foldName;
			this._applyState();
			return;
		}
		this._rebuild(nodes, foldName, json);
	}

	closeAllMenus() {
		this._buttons.forEach(btn => btn.menu.close());
	}

	appMenuSource() {
		return this._appMenuSource;
	}

	searchMenus(nodes, appName, activate) {
		const menus = this._toSpecs(nodes.filter(n => !n.appMenu), activate, {forSearch: true});
		const appNode = nodes.find(n => n.appMenu);
		if (appNode) {
			menus.unshift({
				label: appName,
				enabled: appNode.enabled !== false,
				children: this._toSpecs(appNode.children ?? [], activate, {forSearch: true}),
			});
		}
		return menus;
	}

	invalidate() {
		this._shownJson = null;
		this._pendingNodes = null;
		this._menuVersion++;
		this._stateByKey.clear();
	}

	clear() {
		this.invalidate();
		this._buttons.forEach(btn => btn.destroy());
		this._buttons = [];
		this._setAppMenu(null);
	}

	destroy() {
		if (this._rebuildIdleId) {
			GLib.source_remove(this._rebuildIdleId);
			this._rebuildIdleId = 0;
		}
		if (this._appButtonId) {
			this._appButton.menu.disconnect(this._appButtonId);
			this._appButtonId = 0;
		}
		this._appButton = null;
		this._onMenusChanged = null;
		this.clear();
	}

	_anyOpen() {
		return this._buttons.some(btn => btn.menu.isOpen) || !!this._appButton?.menu.isOpen;
	}

	_rebuild(nodes, foldName, json = JSON.stringify([foldName, nodes])) {
		this._pendingNodes = null;
		const version = ++this._menuVersion;
		const activate = key => {
			const state = this._stateByKey.get(key);
			if (version === this._menuVersion && state?.enabled && state.actionable)
				this._proxy.ActivateMenuItem(key);
		};
		const panelSpecs = node => this._toSpecs(node.children ?? [], activate, {parentEnabled: isEnabled(node)});
		const {folded, kept: topLevel} = partitionAppMenu(barNodes(nodes), foldName,
			node => stripMnemonic(node.label), node => node.children);
		while (this._buttons.length > topLevel.length)
			this._buttons.pop().destroy();
		topLevel.forEach((node, index) => {
			let btn = this._buttons[index];
			if (btn) {
				btn.setLabel(stripMnemonic(node.label));
			} else {
				btn = new MenuBarButton(stripMnemonic(node.label), {
					onOpen: () => {
						if (this._pendingNodes)
							this._applyToMenu(btn.itemsMenu);
						this._proxy.RequestMenuTree();
					},
					onClose: () => this._scheduleRebuildIfPending(),
				});
				addBarButton(`${this._uuid}-native-${index}`, btn, 1 + index);
				this._buttons.push(btn);
			}
			btn.setItems(() => panelSpecs(node));
		});
		const sections = [nodes.find(n => n.appMenu), folded].filter(Boolean);
		this._setAppMenu(sections.length > 0
			? () => joinSections(sections.map(panelSpecs)) : null);
		this._shownJson = json;
	}

	_setAppMenu(source) {
		this._appMenuSource = source;
		this._onMenusChanged?.(source);
	}

	_toSpecs(nodes, activate, {forSearch = false, parentEnabled = true} = {}) {
		const specs = [];
		for (const node of nodes) {
			if (node.separator) {
				specs.push({separator: true});
				continue;
			}
			const spec = {
				label: forSearch ? node.label : stripMnemonic(node.label),
				enabled: parentEnabled && isEnabled(node),
				key: node.key,
				accel: node.accel,
				ornament: toOrnament(node.toggleType, node.toggleState),
			};
			if (forSearch)
				spec.mnemonic = true;
			if (node.submenu || node.children)
				spec.children = this._toSpecs(node.children ?? [], activate, {forSearch, parentEnabled: spec.enabled});
			else if (node.key && (node.action === true || (!forSearch && node.action !== false)))
				spec.onActivate = forSearch ? (dispatched, revision) => activate(node.key, dispatched, revision) : () => activate(node.key);
			specs.push(spec);
		}
		return specs;
	}

	_scheduleRebuildIfPending() {
		if (!this._pendingNodes || this._rebuildIdleId)
			return;
		// deferred because this runs from the close signal
		// and the button must not die mid emission
		this._rebuildIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
			this._rebuildIdleId = 0;
			if (this._pendingNodes && !this._anyOpen())
				this._rebuild(this._pendingNodes, this._pendingFold);
			return GLib.SOURCE_REMOVE;
		});
	}

	_applyState() {
		for (const btn of this._buttons)
			this._applyToMenu(btn.itemsMenu);
		if (this._appButton)
			this._applyToMenu(this._appButton.itemsMenu);
	}

	_applyToMenu(menu) {
		for (const item of menu._getMenuItems()) {
			if (item._globalMenuKey) {
				const state = this._stateByKey.get(item._globalMenuKey);
				item.setSensitive(state?.enabled ?? false);
				if (state?.ornament !== undefined && item.setOrnament)
					item.setOrnament(state.ornament);
			}
			if (item.menu)
				this._applyToMenu(item.menu);
		}
	}
}
