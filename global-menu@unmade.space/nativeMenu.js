
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {joinSections, partitionAppMenu} from './appMenuPartition.js';
import {MenuBarButton} from './menuBarButton.js';
import {stripMnemonic} from './menuLabels.js';
import {addBarButton} from './panelBar.js';

const barNodes = nodes => nodes.filter(n => !n.separator && !n.appMenu && stripMnemonic(n.label));
const nodeId = node => node.key || stripMnemonic(node.label);
const nativeVersion = Symbol('native menu version');
const hasRows = specs => specs.some(spec => !spec.separator);

function menuParts(nodes, foldName) {
	const {folded, kept} = partitionAppMenu(barNodes(nodes), foldName,
		node => stripMnemonic(node.label), node => node.children);
	return {topLevel: kept, sections: [nodes.find(n => n.appMenu), folded].filter(Boolean)};
}

function descendantIds(node, ids = new Set()) {
	for (const child of node.children ?? []) {
		if (!child.separator) {
			ids.add(nodeId(child));
			descendantIds(child, ids);
		}
	}
	return ids;
}

function groupMenus(nodes) {
	const groups = new Map();
	for (const [index, node] of nodes.entries()) {
		const id = nodeId(node);
		if (!groups.has(id))
			groups.set(id, []);
		groups.get(id).push({index, node});
	}
	return groups;
}

function matchMenus(previous, nodes) {
	const matched = Array(previous.length).fill(null);
	const current = groupMenus(nodes);
	for (const [id, old] of groupMenus(previous)) {
		const peers = current.get(id);
		if (!peers)
			continue;
		if (old.length === 1 && peers.length === 1) {
			matched[old[0].index] = peers[0].node;
			continue;
		}

		const candidates = [];
		const next = peers.map(({node}) => ({
			node, tree: JSON.stringify(node), descendants: descendantIds(node),
		}));
		for (const {index, node} of old) {
			const tree = JSON.stringify(node);
			const descendants = descendantIds(node);
			for (const peer of next) {
				const shared = [...descendants].filter(key => peer.descendants.has(key)).length;
				const score = tree === peer.tree ? 2 : shared / (descendants.size + peer.descendants.size - shared);
				if (score > 0)
					candidates.push({index, node: peer.node, score});
			}
		}

		// exact matches outrank shared descendant keys
		const used = new Set();
		for (const match of candidates.sort((a, b) => b.score - a.score)) {
			const {index, node, score} = match;
			if (matched[index] || used.has(node))
				continue;
			if (score < 2 && candidates.some(other => other !== match && other.score === score &&
				(other.index === index || other.node === node) && !matched[other.index] && !used.has(other.node)))
				continue;
			matched[index] = node;
			used.add(node);
		}
		const unmatched = old.filter(({index}) => !matched[index]);
		const available = peers.filter(({node}) => !used.has(node));
		if (unmatched.length === 1 && available.length === 1)
			matched[unmatched[0].index] = available[0].node;
	}
	return matched;
}

function rowKey(spec) {
	if (spec.separator)
		return '';
	return JSON.stringify([
		spec.key, spec.children && spec.key ? null : spec.label, !!spec.children,
		spec.accel, !!spec.onActivate, spec[nativeVersion] !== undefined,
		spec.onActivate ? spec[nativeVersion] : null,
	]);
}

function sameRows(previous, specs) {
	return previous.length === specs.length && previous.every((old, index) => {
		const spec = specs[index];
		return rowKey(old) === rowKey(spec) && old.label === spec.label &&
			old.enabled === spec.enabled && old.ornament === spec.ornament &&
			(!spec.children || sameRows(old.children, spec.children));
	});
}

function pressedActions(menu, actions = []) {
	for (const item of menu._getMenuItems()) {
		const action = item._clickGesture ?? item._clickAction;
		if (action?.pressed)
			actions.push(action);
		if (item.menu)
			pressedActions(item.menu, actions);
	}
	return actions;
}

function focusPath(menu) {
	const rows = menu._getMenuItems();
	for (const [index, item] of rows.entries()) {
		if (item.has_key_focus())
			return [{rows, index}];
		if (item.menu?.isOpen) {
			const path = focusPath(item.menu);
			if (path.length)
				return [{rows, index}, ...path];
		}
	}
	return [];
}

function focusAfterRebuild(menu, path) {
	const [{rows, index}, ...descendants] = path;
	const current = menu._getMenuItems();
	const focusable = item => item?.can_focus && item.is_mapped();
	const item = rows[index];
	if (current.includes(item)) {
		const nested = item.menu?.isOpen && descendants.length && focusAfterRebuild(item.menu, descendants);
		if (nested || focusable(item))
			return nested || item;
	}
	for (let distance = 1; distance < rows.length; distance++) {
		for (const neighbor of [rows[index + distance], rows[index - distance]]) {
			if (current.includes(neighbor) && focusable(neighbor))
				return neighbor;
		}
	}
	return current.slice(index).find(focusable) ?? current.slice(0, index).reverse().find(focusable);
}

function loadSettings() {
	const directory = Gio.File.new_for_uri(import.meta.url).get_parent().get_child('schemas');
	const parent = Gio.SettingsSchemaSource.get_default();
	const source = directory.get_child('gschemas.compiled').query_exists(null)
		? Gio.SettingsSchemaSource.new_from_directory(directory.get_path(), parent, false) : parent;
	const schema = source?.lookup('org.gnome.shell.extensions.global-menu', true);
	return schema ? new Gio.Settings({settings_schema: schema}) : null;
}

function submenuStyle(btn, settings) {
	const box = btn.menu.box;
	const stage = box?.get_stage();
	if (!settings || !stage)
		return null;
	const {St} = globalThis.imports.gi;
	const node = box.get_theme_node();
	const scale = St.ThemeContext.get_for_stage(stage).scale_factor;
	const padding = (node.get_padding(St.Side.TOP) + node.get_border_width(St.Side.TOP)) / scale;
	const radius = Math.max(0, settings.get_int('popup-corner-radius') - padding);
	return `border-radius: 0 0 ${radius}px ${radius}px;`;
}

function styleNewRow(item, showAccels, wellStyle) {
	for (const child of item.get_children()) {
		if (child.has_style_class_name?.('global-menu-accel'))
			child.visible = showAccels;
	}
	if (item.menu) {
		if (wellStyle)
			item.menu.actor.set_style(wellStyle);
		for (const child of item.menu._getMenuItems())
			styleNewRow(child, showAccels, wellStyle);
	}
}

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
		this._rememberedMenus = [];
		this._liveMenus = [];
		this._live = {topLevel: [], sections: []};
		this._shownJson = null;
		this._menuVersion = 0;
		this._stateByKey = new Map();
		this._pendingNodes = null;
		this._pendingFold = null;
		this._rebuildIdleId = 0;
		this._popups = new WeakMap();
		this._pressHandlers = new Map();
		this._appButton = null;
		this._appButtonId = 0;
	}

	trackAppButton(button) {
		this._appButton = button;
		if (typeof button._itemsSource === 'function')
			this._setPopupSource(button, button._itemsSource);
		this._appButtonId = button.menu.connect('open-state-changed', (_menu, open) => {
			if (!open)
				this._scheduleRebuildIfPending();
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
		// the bar buttons wait until all menus are closed
		// open popups refill their rows from the new tree
		if (unchanged || this._anyOpen()) {
			this._pendingNodes = unchanged ? null : nodes;
			this._pendingFold = foldName;
			this._live = menuParts(nodes, foldName);
			this._liveMenus = matchMenus(this._rememberedMenus, this._live.topLevel);
			this._rememberedMenus = this._rememberedMenus.map((node, index) => this._liveMenus[index] ?? node);
			if (!this._appMenuSource && this._live.sections.length)
				this._publishAppMenu();
			for (const btn of [...this._buttons, this._appButton]) {
				if (btn && !this._popups.get(btn)?.specs)
					this._applyToMenu(btn.itemsMenu);
			}
			this._scheduleUpdate();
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
		this._cancelUpdate();
	}

	clear() {
		this.invalidate();
		this._buttons.forEach(btn => btn.destroy());
		this._buttons = [];
		this._rememberedMenus = [];
		this._liveMenus = [];
		this._live = {topLevel: [], sections: []};
		this._setAppMenu(null);
	}

	destroy() {
		if (this._appButtonId) {
			this._appButton.menu.disconnect(this._appButtonId);
			this._appButtonId = 0;
		}
		if (this._appButton) {
			const popup = this._popups.get(this._appButton);
			if (popup)
				this._appButton._itemsSource = popup.source;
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
		this._menuVersion++;
		this._live = menuParts(nodes, foldName);
		const {topLevel} = this._live;
		this._rememberedMenus = topLevel;
		this._liveMenus = topLevel;
		while (this._buttons.length > topLevel.length)
			this._buttons.pop().destroy();
		topLevel.forEach((node, index) => {
			let btn = this._buttons[index];
			if (btn) {
				btn.setLabel(stripMnemonic(node.label));
			} else {
				btn = new MenuBarButton(stripMnemonic(node.label), {
					onOpen: () => {
						const specs = this._popups.get(btn)?.specs;
						if (specs && !hasRows(specs))
							this._scheduleUpdate();
						this._proxy.RequestMenuTree();
					},
					onClose: () => this._scheduleRebuildIfPending(),
				});
				addBarButton(`${this._uuid}-native-${index}`, btn, 1 + index);
				this._buttons.push(btn);
			}
			this._setPopupSource(btn, () => {
				const live = this._liveMenus[index];
				return live ? this._panelSpecs(live) : [];
			});
		});
		this._publishAppMenu();
		this._shownJson = json;
	}

	_panelSpecs(node) {
		const version = this._menuVersion;
		const activate = key => {
			const state = this._stateByKey.get(key);
			if (version === this._menuVersion && state?.enabled && state.actionable)
				this._proxy.ActivateMenuItem(key);
		};
		return this._toSpecs(node.children ?? [], activate, {parentEnabled: isEnabled(node)});
	}

	_setPopupSource(btn, source) {
		const popup = {source, specs: null};
		this._popups.set(btn, popup);
		btn.setItems(() => {
			popup.specs = source();
			return popup.specs;
		});
	}

	_publishAppMenu() {
		this._setAppMenu(this._live.sections.length
			? () => joinSections(this._live.sections.map(node => this._panelSpecs(node))) : null);
	}

	_refill(btn) {
		const popup = this._popups.get(btn);
		if (!popup?.specs)
			return;
		const specs = popup.source();
		const nonempty = hasRows(specs);
		if (nonempty && sameRows(popup.specs, specs))
			return;

		const pressed = pressedActions(btn.itemsMenu);
		if (pressed.length) {
			for (const action of pressed) {
				const id = action.connect('notify::pressed', () => {
					if (!action.pressed)
						this._scheduleUpdate();
				});
				this._pressHandlers.set(action, id);
			}
			return;
		}
		if (!nonempty) {
			btn.menu.close();
			return;
		}

		const path = focusPath(btn.itemsMenu);
		const created = [];
		this._rebuildRows(btn, btn.itemsMenu, popup.specs, specs, created);
		popup.specs = specs;
		if (created.length) {
			if (this._settings === undefined)
				this._settings = loadSettings();
			const showAccels = this._settings?.get_string('shortcut-labels') !== 'never';
			const wellStyle = created.some(item => item.menu) ? submenuStyle(btn, this._settings) : null;
			for (const item of created)
				styleNewRow(item, showAccels, wellStyle);
		}
		if (path.length) {
			const focus = focusAfterRebuild(btn.itemsMenu, path) ?? btn.menu.actor;
			if (!focus.has_key_focus())
				focus.grab_key_focus();
		}
	}

	_rebuildRows(btn, menu, previous, specs, created) {
		const old = menu._getMenuItems();
		const byKey = new Map();
		for (const [index, spec] of previous.entries()) {
			const key = rowKey(spec);
			if (!byKey.has(key))
				byKey.set(key, []);
			byKey.get(key).push({spec, item: old[index]});
		}

		const matches = specs.map(spec => byKey.get(rowKey(spec))?.shift());
		const added = specs.filter((_, index) => !matches[index]);
		let rebuilt = [];
		if (added.length) {
			btn._buildInto(added, menu);
			rebuilt = menu._getMenuItems().slice(old.length);
			created.push(...rebuilt);
		}
		let rebuiltIndex = 0;
		const rows = specs.map((spec, index) => {
			const match = matches[index];
			if (!match)
				return rebuilt[rebuiltIndex++];
			const {item, spec: before} = match;
			if (spec.label !== before.label)
				item.label.text = spec.label;
			if (spec.enabled !== before.enabled)
				item.setSensitive(spec.enabled !== false);
			if (spec.ornament !== before.ornament && !item.menu)
				item.setOrnament(spec.ornament ?? PopupMenu.Ornament.HIDDEN);
			if (spec.children && !sameRows(before.children, spec.children))
				this._rebuildRows(btn, item.menu, before.children, spec.children, created);
			return item;
		});
		for (const remaining of byKey.values()) {
			for (const {item} of remaining)
				item.destroy();
		}

		let index = 0;
		for (const item of rows) {
			if (menu.box.get_child_at_index(index) !== item.actor)
				menu.box.set_child_at_index(item.actor, index);
			index++;
			if (item.menu) {
				if (menu.box.get_child_at_index(index) !== item.menu.actor)
					menu.box.set_child_at_index(item.menu.actor, index);
				index++;
			}
		}
		for (const [row, spec] of specs.entries()) {
			if (spec.separator)
				menu._updateSeparatorVisibility(rows[row]);
		}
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
			else
				spec[nativeVersion] = this._menuVersion;
			if (node.submenu || node.children)
				spec.children = this._toSpecs(node.children ?? [], activate, {forSearch, parentEnabled: spec.enabled});
			else if (node.key && (node.action === true || (!forSearch && node.action !== false)))
				spec.onActivate = forSearch ? (dispatched, revision) => activate(node.key, dispatched, revision) : () => activate(node.key);
			specs.push(spec);
		}
		return specs;
	}

	_scheduleRebuildIfPending() {
		if (this._pendingNodes || this._pressHandlers.size)
			this._scheduleUpdate();
	}

	_cancelUpdate() {
		if (this._rebuildIdleId) {
			GLib.source_remove(this._rebuildIdleId);
			this._rebuildIdleId = 0;
		}
		this._disconnectPressHandlers();
	}

	_disconnectPressHandlers() {
		for (const [action, id] of this._pressHandlers)
			action.disconnect(id);
		this._pressHandlers.clear();
	}

	_scheduleUpdate() {
		if (this._rebuildIdleId)
			return;
		// let the menu manager finish acquiring the grab before closing an empty popup
		this._rebuildIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
			this._rebuildIdleId = 0;
			this._disconnectPressHandlers();
			for (const btn of [...this._buttons, this._appButton]) {
				if (btn?.menu.isOpen)
					this._refill(btn);
			}
			if (this._pendingNodes && !this._anyOpen())
				this._rebuild(this._pendingNodes, this._pendingFold);
			return GLib.SOURCE_REMOVE;
		});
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
