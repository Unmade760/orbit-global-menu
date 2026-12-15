#!/usr/bin/python3

import dbus
import functools
import logging
import traceback
import time
import xml.etree.ElementTree as ET

from gi.repository import GLib

from ..treelib import Tree

from globalmenu.menu_model.menu_item import DbusGtkMenuItem, DbusAppMenuItem

# a frozen app would hold the daemon for 25 seconds
# so time out client calls early
CLIENT_TIMEOUT = 2

GONE_ERRORS = ('org.freedesktop.DBus.Error.ServiceUnknown', 'org.freedesktop.DBus.Error.NameHasNoOwner')
HUNG_ERRORS = ('org.freedesktop.DBus.Error.NoReply', 'org.freedesktop.DBus.Error.Timeout')


# an app that quits while it is read fails the queued call anyway
# so the proxy introspection error for it is noise
def _keep_proxy_record(record):
	error = record.args[-1] if isinstance(record.args, tuple) and record.args else None
	return not (str(record.msg).startswith('Introspect error')
		and isinstance(error, dbus.exceptions.DBusException)
		and error.get_dbus_name() in GONE_ERRORS)


logging.getLogger('dbus.proxies').addFilter(_keep_proxy_record)


DBUSMENU_IFACE = 'com.canonical.dbusmenu'
# qt exports its menu bar as /MenuBar/<n>
QT_MENUBAR_PATH = '/MenuBar'
# appmenu-gtk-module exports each GtkMenuBar as <path>/<n>
APPMENU_GTK_PATH = '/org/appmenu/gtk/window/menus/menubar'


# the lookup asks every connection of a process and a window switch
# waits on it so a connection gets a short time to answer
DISCOVERY_TIMEOUT = 0.5
# qt keeps a connection that never answers introspection
# so one that timed out is skipped for a while but a busy app gets asked again later
SILENT_RETRY_SECONDS = 60
_silent_connections = {}


def _introspect(session, name, path):
	# a proxy introspects itself with a 25 second timeout
	obj = session.get_object(name, path, introspect=False)
	iface = dbus.Interface(obj, 'org.freedesktop.DBus.Introspectable')
	try:
		xml = iface.Introspect(timeout=DISCOVERY_TIMEOUT)
	except dbus.exceptions.DBusException as error:
		if error.get_dbus_name() in HUNG_ERRORS:
			_silent_connections[name] = time.monotonic()
		raise
	node = ET.fromstring(str(xml))
	interfaces = {i.get('name') for i in node.findall('interface')}
	children = [n.get('name') for n in node.findall('node') if n.get('name')]
	return interfaces, children


def _child_order(child):
	return (not child.isdigit(), int(child) if child.isdigit() else 0, child)


# unique names are never reused and a connection keeps its pid
# so only names new since the last scan are asked for theirs
_connection_pids = {}


def _connections_of_process(session, pid):
	try:
		pid = int(pid)
	except (TypeError, ValueError):
		return []
	if pid <= 0:
		return []

	bus = dbus.Interface(session.get_object('org.freedesktop.DBus', '/org/freedesktop/DBus'),
		'org.freedesktop.DBus')
	try:
		names = [str(n) for n in bus.ListNames(timeout=CLIENT_TIMEOUT)]
	except dbus.exceptions.DBusException:
		return []

	known = _connection_pids.setdefault(session, {})
	live = [name for name in names if name.startswith(':')]
	for name in set(known) - set(live):
		del known[name]
	now = time.monotonic()
	for name in list(_silent_connections):
		if name not in live or now - _silent_connections[name] > SILENT_RETRY_SECONDS:
			del _silent_connections[name]
	for name in live:
		if name in known:
			continue
		try:
			known[name] = int(bus.GetConnectionUnixProcessID(name, timeout=CLIENT_TIMEOUT))
		except dbus.exceptions.DBusException:
			# a name that left between the two calls
			continue
	return [name for name in live if known.get(name) == pid and name not in _silent_connections]


def _numbered_children(session, name, path):
	try:
		_, children = _introspect(session, name, path)
	except (dbus.exceptions.DBusException, ET.ParseError):
		return []
	return ['%s/%s' % (path, c) for c in sorted(children, key=_child_order)]


# a native wayland window has no xid for the registrar and qt does not register it
# so look for com.canonical.dbusmenu below /MenuBar on the connections of its process
def find_dbusmenu_of_process(session, pid):
	for name in _connections_of_process(session, pid):
		for path in _numbered_children(session, name, QT_MENUBAR_PATH):
			try:
				interfaces, _ = _introspect(session, name, path)
			except (dbus.exceptions.DBusException, ET.ParseError):
				continue
			if DBUSMENU_IFACE in interfaces:
				return name, path
	return None


def _gtk_menu_has_items(session, name, path):
	menus_iface = dbus.Interface(session.get_object(name, path, introspect=False), 'org.gtk.Menus')
	try:
		results = menus_iface.Start(dbus.Array([0], signature='u'), timeout=DISCOVERY_TIMEOUT)
	except dbus.exceptions.DBusException:
		return False
	menus = {(int(g), int(m)): list(items) for g, m, items in results}
	try:
		menus_iface.End(dbus.Array([0], signature='u'), ignore_reply=True)
	except dbus.exceptions.DBusException:
		pass

	# the root menu holds sections whose items are the top level menus
	todo, seen = [(0, 0)], set()
	while todo:
		key = todo.pop()
		if key in seen:
			continue
		seen.add(key)
		for item in menus.get(key, []):
			if item.get('label'):
				return True
			if ':section' in item:
				todo.append((int(item[':section'][0]), int(item[':section'][1])))
	return False


# on wayland appmenu-gtk-module cannot tell the shell where its menu bar is
# so take the first one of the process that has items as it also exports empty ones
def find_gtk_menubar_of_process(session, pid):
	for name in _connections_of_process(session, pid):
		for path in _numbered_children(session, name, APPMENU_GTK_PATH):
			if _gtk_menu_has_items(session, name, path):
				return name, path
	return None


# the hud lists items by label so a repeated label gets an ordinal
# but an open popup keeps old rows and an ordinal moves to a sibling
# so the extension gets a key from the exporter identity instead
def claim_key(item, actions, keys, identity):
	key, n = item.text, 2
	while key in actions:
		key = '%s  #%d' % (item.text, n)
		n += 1
	item.text = '\x1f' + identity
	keys[item.text] = key
	return key


class DbusGtkMenu(object):

	def __init__(self, session, window, on_changed=None):
		self.results      = {}
		self.groups       = {}
		self.menu_interfaces = {}
		self.actions      = {}
		self.keys         = {}
		self.targets      = {}
		self.accels       = {}
		self.tree         = Tree()
		self.nodes_by_action = {}
		self.action_groups = {}
		self._node_seq    = 0
		self._rebuild_id = 0
		self._hung       = False
		self.session      = session
		self.bus_name     = window.get_utf8_prop('_GTK_UNIQUE_BUS_NAME')
		self.app_path     = window.get_utf8_prop('_GTK_APPLICATION_OBJECT_PATH')
		self.win_path     = window.get_utf8_prop('_GTK_WINDOW_OBJECT_PATH')
		self.menubar_path = window.get_utf8_prop('_GTK_MENUBAR_OBJECT_PATH')
		self.appmenu_path = window.get_utf8_prop('_GTK_APP_MENU_OBJECT_PATH')

		# on wayland appmenu-gtk-module leaves these unset
		if not self.bus_name and not self.menubar_path:
			found = find_gtk_menubar_of_process(session, window.get_utf8_prop('_PID'))
			if found:
				self.bus_name, self.menubar_path = found

		self.top_level_menus = []
		self.signal_matcher = []
		self.on_changed = on_changed

	def activate(self, selection):
		selection = self.keys.get(selection, selection)
		action = self.actions.get(selection, '')
		target = self.targets.get(selection)

		prefix, dot, name = action.partition('.')
		path = self._actions_path(prefix + dot)
		if path:
			self.send_action(name, path, target)

	def send_action(self, name, path, target=None):
		obj       = self.session.get_object(self.bus_name, path)
		interface = dbus.Interface(obj, dbus_interface='org.gtk.Actions')

		# target keeps its dbus type which must match the action parameter type
		parameter = dbus.Array([] if target is None else [target], signature='v')
		interface.Activate(name, parameter, dbus.Dictionary({}, signature='sv'), timeout=CLIENT_TIMEOUT)

	def get_results(self):
		for path in filter(None, (self.menubar_path, self.appmenu_path)):
			obj       = self.session.get_object(self.bus_name, path)
			interface = dbus.Interface(obj, dbus_interface='org.gtk.Menus')
			# listen before start so no change is missed
			s = interface.connect_to_signal('Changed', functools.partial(self.on_menus_changed, path))
			self.signal_matcher.append(s)
			self.menu_interfaces[path] = interface
			self.results[path] = {}
			self.groups[path] = set()
			try:
				self._sync_groups(path)
			except dbus.exceptions.DBusException:
				pass
			if not self.groups[path]:
				del self.results[path]

		if self.results:
			self.watch_actions()
		self.build_tree()

	def _sync_groups(self, path):
		menus = self.results[path]
		groups = self.groups[path]
		interface = self.menu_interfaces[path]
		while True:
			linked = self._linked_groups(menus)
			new = sorted(linked - groups)
			if not new or self._hung:
				break
			# a group counts only once started so the next change burst retries it
			try:
				reply = interface.Start(dbus.Array(new, signature='u'), timeout=CLIENT_TIMEOUT)
			except dbus.exceptions.DBusException as error:
				# a hung exporter blocks every start so it gets no more
				if error.get_dbus_name() in HUNG_ERRORS:
					self._hung = True
					interface.End(dbus.Array(new, signature='u'), ignore_reply=True)
				break
			groups.update(new)
			for group, menu, items in reply:
				menus[(int(group), int(menu))] = list(items)

		dead = sorted(groups - linked)
		if dead:
			groups.difference_update(dead)
			for key in [k for k in menus if k[0] in dead]:
				del menus[key]
			interface.End(dbus.Array(dead, signature='u'), ignore_reply=True)

	@staticmethod
	def _linked_groups(menus):
		groups = set()
		seen = set()
		todo = [(0, 0)]
		while todo:
			key = todo.pop()
			if key in seen:
				continue
			seen.add(key)
			groups.add(key[0])
			for item in menus.get(key, []):
				for link in (':section', ':submenu'):
					if link in item:
						todo.append((int(item[link][0]), int(item[link][1])))
		return groups

	def on_menus_changed(self, path, changes):
		menus = self.results.get(path)
		if menus is None:
			return
		changed = False
		for group, menu, position, removed, added in changes:
			if group not in self.groups.get(path, ()):
				continue
			items = menus.setdefault((int(group), int(menu)), [])
			items[position:position + removed] = list(added)
			changed = True
		# gtk sends one signal per changed menu so rebuild once per burst
		if changed and not self._rebuild_id:
			self._rebuild_id = GLib.idle_add(self._rebuild)

	def _rebuild(self):
		self._rebuild_id = 0
		try:
			for path in self.results:
				self._sync_groups(path)
		except dbus.exceptions.DBusException:
			pass
		self.build_tree()
		self._notify()
		return False

	def _notify(self):
		if self.on_changed is not None:
			self.on_changed()

	def build_tree(self):
		self.tree = Tree()
		self.tree.create_node('Root', 'Root')
		self.actions = {}
		self.keys = {}
		self.targets = {}
		self.nodes_by_action = {}
		self.top_level_menus = []
		self._node_seq = 0

		menubar = self.results.get(self.menubar_path)
		if menubar:
			self.collect_entries(menubar, [], 'Root')

		app_menu = self.results.get(self.appmenu_path)
		if app_menu:
			menu_item = DbusGtkMenuItem({'label': ''})
			menu_item.app_menu = True
			node_id = self._new_node_id()
			self.tree.create_node('', node_id, 'Root', data=menu_item)
			self.collect_entries(app_menu, [''], node_id)
			if not self.tree.children(node_id):
				self.tree.remove_node(node_id)

		if not self.tree.children('Root'):
			self.tree = Tree()

	def collect_entries(self, menus, labels, treelib_parent, link=(0, 0)):
		section = (link[0], link[1])
		for menu in menus.get(section, []):
			if ':section' in menu:
				self.collect_entries(menus, labels, treelib_parent, menu[':section'])

			elif 'label' in menu:
				if len(labels) == 0:
					self.top_level_menus.append(menu.get('label', None))

				menu_item = DbusGtkMenuItem(menu, labels)
				menu_item.section = section
				self._apply_action(menu_item)

				menu_path = labels + [menu_item.label]

				node_id = self._new_node_id()
				self.tree.create_node(menu_item.label, node_id, treelib_parent, data=menu_item)
				if menu_item.action:
					self.nodes_by_action.setdefault(menu_item.action, []).append(node_id)

				if ':submenu' in menu:
					self.collect_entries(menus, menu_path, node_id, menu[':submenu'])
				elif 'action' in menu:
					identity = [menu_item.text, menu_item.action] + ([] if menu_item.target is None else [str(menu_item.target)])
					key = claim_key(menu_item, self.actions, self.keys, '\x1f'.join(identity))
					self.actions[key] = menu_item.action
					if menu_item.target is not None:
						self.targets[key] = menu_item.target

	def _new_node_id(self):
		self._node_seq += 1
		return 'n%d' % self._node_seq

	def _actions_path(self, prefix):
		# gtk exports actions at application and window paths
		# unity gtk module serves unity there
		return {'app.': self.app_path, 'win.': self.win_path, 'unity.': self.menubar_path}.get(prefix)

	def _action_group(self, prefix):
		if prefix in self.action_groups:
			return self.action_groups[prefix]
		path = self._actions_path(prefix)
		if not path:
			self.action_groups[prefix] = None
			return None
		try:
			group = self._describe_all(path)
		except dbus.exceptions.DBusException:
			return None
		self.action_groups[prefix] = group
		return group

	def _describe_all(self, path):
		obj = self.session.get_object(self.bus_name, path)
		described = dbus.Interface(obj, dbus_interface='org.gtk.Actions').DescribeAll(timeout=CLIENT_TIMEOUT)
		return {str(name): (desc[0], list(desc[2])) for name, desc in described.items()}

	def _apply_action(self, item):
		prefix, dot, name = item.action.partition('.')
		group = self._action_group(prefix + dot)
		if group is None:
			return
		enabled, state = group.get(name, (False, []))
		item.enabled = bool(enabled)
		item.toggle_type = ''
		item.toggle_state = False
		item.set_toggle(state)

	def watch_actions(self):
		for prefix in ('app.', 'win.', 'unity.'):
			path = self._actions_path(prefix)
			if not path:
				continue
			obj = self.session.get_object(self.bus_name, path)
			iface = dbus.Interface(obj, dbus_interface='org.gtk.Actions')
			s = iface.connect_to_signal('Changed', functools.partial(self.on_gtk_actions_changed, prefix))
			self.signal_matcher.append(s)

	def on_gtk_actions_changed(self, prefix, removed, enabled_changed, state_changed, added):
		group = self.action_groups.get(prefix)
		if group is not None:
			for name in removed:
				group.pop(name, None)
			for name, (enabled, _parameter_type, state) in added.items():
				group[name] = (enabled, list(state))
			for name, enabled in enabled_changed.items():
				group[name] = (enabled, group.get(name, (True, []))[1])
			for name, state in state_changed.items():
				group[name] = (group.get(name, (True, []))[0], [state])

		touched = False
		for name in {*removed, *enabled_changed, *state_changed, *added}:
			for node_id in self.nodes_by_action.get(prefix + name, []):
				node = self.tree.get_node(node_id)
				if node is not None:
					self._apply_action(node.data)
					touched = True
		if touched:
			self._notify()

	def remove_actions_listener(self):
		for s in self.signal_matcher:
			s.remove()
		self.signal_matcher = []
		if self._rebuild_id:
			GLib.source_remove(self._rebuild_id)
			self._rebuild_id = 0
		for path, groups in self.groups.items():
			if not groups:
				continue
			try:
				self.menu_interfaces[path].End(dbus.Array(sorted(groups), signature='u'), ignore_reply=True)
			except dbus.exceptions.DBusException:
				pass
		self.groups = {}


def send_dbusmenu_event(interface, item_id, event_id, data, timestamp=0):
	# Event takes isvu. the jetbrains global menu plugin introspects as
	# com.canonical.Dbusmenu, so dbus-python finds no signature to follow
	# and would send the data as a plain string or int, which it refuses
	interface.Event(dbus.Int32(item_id), event_id, data, dbus.UInt32(timestamp), timeout=CLIENT_TIMEOUT)


def _click_data():
	return dbus.Int32(0, variant_level=1)


def _unused_data():
	return dbus.String('not used', variant_level=1)


class DbusAppMenu(object):

	def __init__(self, session, window, on_changed=None):
		self.actions   = {}
		self.keys      = {}
		self.accels    = {}
		self.tree      = Tree()
		self.session   = session
		self.window    = window
		self._update_timer = 0
		self.signal_matcher = []
		self.on_changed = on_changed
		self.interface = self.get_interface()
		self.top_level_menus = []
		self.results = None

	def activate(self, selection):
		action = self.actions.get(self.keys.get(selection, selection))
		if action is None:
			return
		try:
			send_dbusmenu_event(self.interface, action, 'clicked', _click_data())
		except Exception as error:
			self.retry_activate(action, error)

	def retry_activate(self, action, error):
		path = self._label_path(action) if self.tree.contains(action) else None
		previous = self._actions_at_path(path)
		self.clear()
		self.get_results()

		if previous != [action] or not self._can_retry_click(error):
			return
		matches = self._actions_at_path(path)
		if len(matches) != 1 or matches[0] == action:
			return
		try:
			send_dbusmenu_event(self.interface, matches[0], 'clicked', _click_data())
		except Exception:
			self.clear()

	def _actions_at_path(self, path):
		items = (node.data for node in self.tree.all_nodes_itr())
		return [
			item.action for item in items
			if not item.separator and self.actions.get(self.keys.get(item.text)) == item.action and self._label_path(item.action) == path
		]

	def _label_path(self, action):
		return tuple(
			self.tree[item_id].data.label for item_id in self.tree.rsearch(action)
			if item_id != self.tree.root
		)

	@staticmethod
	def _can_retry_click(error):
		if not isinstance(error, dbus.exceptions.DBusException) or not error.get_dbus_name():
			return False
		details = f'{error.get_dbus_name()} {error.get_dbus_message()}'
		words = ''.join(char for char in details.lower() if char.isalnum())
		return not any(term in words for term in (
			'timeout', 'timedout', 'timingout', 'noreply', 'withoutreply',
			'didnotreceiveareply', 'replynotreceived', 'noresponse', 'cancel', 'deadlineexceeded',
		))

	def clear(self):
		self.actions = {}
		self.keys = {}
		self.accels = {}
		self.tree = Tree()
		self.top_level_menus = []

	def get_interface(self):
		name, path = self._registered_menu() or self._process_menu() or (None, None)
		if name is None:
			return None

		try:
			obj        = self.session.get_object(name, path)
			interface  = dbus.Interface(obj, DBUSMENU_IFACE)

			s = interface.connect_to_signal('ItemsPropertiesUpdated', self.on_actions_changed)
			self.signal_matcher.append(s)
			s = interface.connect_to_signal('LayoutUpdated', self.layout_updated)
			self.signal_matcher.append(s)

			return interface
		except dbus.exceptions.DBusException:
			return None

	def _registered_menu(self):
		bus_name = 'com.canonical.AppMenu.Registrar'
		bus_path = '/com/canonical/AppMenu/Registrar'

		try:
			obj        = self.session.get_object(bus_name, bus_path)
			interface  = dbus.Interface(obj, bus_name)
			name, path = interface.GetMenuForWindow(self.window.get_xid(), timeout=CLIENT_TIMEOUT)
			return name, path
		except (dbus.exceptions.DBusException, TypeError):
			return None

	def _process_menu(self):
		return find_dbusmenu_of_process(self.session, self.window.get_utf8_prop('_PID'))

	def get_results(self):
		if self.interface:
			try:
				self.results = self.interface.GetLayout(0, -1, dbus.Array(signature="s"), timeout=CLIENT_TIMEOUT)
				self.collect_entries(self.results[1])
			except dbus.exceptions.DBusException:
				self.clear()
				return

			if not len(self.tree.children(self.tree[self.tree.root].identifier)):
				self.tree = Tree()

	def collect_entries(self, item=None, labels=None, treelib_parent=None):
		if self.results is None:
			return
		if item is None:
			item = self.results[1]
		if labels is None:
			labels = []
		menu_item = DbusAppMenuItem(item, labels)
		menu_path = labels

		# the root was read a moment ago, and the jetbrains plugin takes
		# a second or two to refresh its whole menu bar when it is opened
		if 'children-display' in item[1] and item[0] != 0:
			item_id = item[0]
			try:
				self.interface.AboutToShow(item_id, timeout=CLIENT_TIMEOUT)
			except Exception:
				pass
			try:
				try:
					send_dbusmenu_event(self.interface, item_id, 'opened', _unused_data(), int(time.time()))
				except dbus.exceptions.DBusException as error:
					# a slow refresh still leaves the layout read below to decide,
					# a client that is gone does not
					if error.get_dbus_name() not in HUNG_ERRORS:
						raise
				item = self.interface.GetLayout(item_id, -1, dbus.Array(signature="s"), timeout=CLIENT_TIMEOUT)[1]
			finally:
				try:
					# qt apps stay in menu open state and stop taking keys
					# unless the menu is closed again
					send_dbusmenu_event(self.interface, item_id, 'closed', _unused_data(), int(time.time()))
				except Exception:
					pass

		if bool(menu_item.label) and menu_item.label != 'Root' and menu_item.label != 'DBusMenuRoot':
			menu_path = labels + [menu_item.label]

		if self.tree.contains(menu_item.action):
			# an exporter that reuses an id cannot tell its items apart either,
			# so only the first one is kept and the rest of the menu still loads
			return
		self.tree.create_node(menu_item.label, menu_item.action, treelib_parent, data=menu_item)
		if len(item[2]):
			if not self.top_level_menus:
				self.top_level_menus = list(map(lambda c: c[1].get('label', ''), item[2]))

			for child in item[2]:
				self.collect_entries(child, menu_path, menu_item.action)

		elif bool(menu_item.label) or menu_item.separator:
			self.actions[claim_key(menu_item, self.actions, self.keys, str(menu_item.action))] = menu_item.action

	def on_actions_changed(self, updated, removed):
		updates = dict(updated)
		removals = dict(removed)
		touched = False
		for item_id in updates.keys() | removals.keys():
			item = self.tree.get_node(int(item_id))
			if item is not None:
				props = updates.get(item_id, {})
				removed_props = removals.get(item_id, ())
				item.data.update_props(props, removed_props)
				item.tag = item.data.label
				if 'children-display' in props or 'children-display' in removed_props:
					self.add_timer()
				touched = True
		if touched:
			self._notify()

	def _notify(self):
		if self.on_changed is not None:
			self.on_changed()

	def layout_updated(self, revision, parent):
		self.add_timer()

	def add_timer(self):
		if self._update_timer == 0:
			self._update_timer = GLib.timeout_add(200, self._update)

	def _update(self):
		self._update_timer = 0
		self.actions = {}
		self.keys = {}
		self.accels = {}
		self.tree = Tree()
		self.get_results()
		self._notify()
		return False

	def remove_actions_listener(self):
		for s in self.signal_matcher:
			s.remove()
		self.signal_matcher = []
		if self._update_timer != 0:
			GLib.source_remove(self._update_timer)


class MenuModel:
	def __init__(self, session, window, on_changed=None):
		self.appmenu = None
		self.gtkmenu = None
		self._session = session
		self.window = window
		self._init_window(session, window, on_changed)

	def _init_window(self, session, window, on_changed):
		self.appmenu = DbusAppMenu(session, window, on_changed)
		self.gtkmenu = DbusGtkMenu(session, window, on_changed)

	def _update_menus(self):
		try:
			self.gtkmenu.get_results()
		except Exception:
			# a malformed gtk menu must not cost the dbusmenu path
			traceback.print_exc()
			self.gtkmenu.tree = Tree()
			self.gtkmenu.actions = {}
			self.gtkmenu.keys = {}
			self.gtkmenu.top_level_menus = []

		if not len(self.gtkmenu.tree):
			try:
				self.appmenu.get_results()
			except Exception:
				traceback.print_exc()
				self.appmenu.clear()

	@property
	def prompt(self):
		return self.window.get_app_name()

	@property
	def actions(self):
		actions = self.gtkmenu.actions
		if not len(actions):
			actions = self.appmenu.actions

		self.handle_empty(actions)

		return actions.keys()

	@property
	def accel(self):
		accel = self.gtkmenu.accels
		if not len(accel):
			accel = self.appmenu.accels
		return accel

	@property
	def tree(self):
		tree = self.appmenu.tree
		if tree.root is None:
			tree = self.gtkmenu.tree
		return tree

	@property
	def top_level_menus(self):
		if len(self.gtkmenu.top_level_menus):
			return self.gtkmenu.top_level_menus
		else:
			return self.appmenu.top_level_menus

	def activate(self, selection):
		if selection in self.gtkmenu.actions or selection in self.gtkmenu.keys:
			self.gtkmenu.activate(selection)

		elif selection in self.appmenu.actions or selection in self.appmenu.keys:
			self.appmenu.activate(selection)

	def handle_empty(self, actions):
		if not len(actions):
			alert = 'No menu items available!'
			promt = ''
			try:
				promt = self.prompt
			except Exception:
				pass
			print('Gnome HUD: WARNING: (%s) %s' % (promt, alert))

	def __del__(self):
		if self.appmenu is not None:
			self.appmenu.remove_actions_listener()
		if self.gtkmenu is not None:
			self.gtkmenu.remove_actions_listener()
