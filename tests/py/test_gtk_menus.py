"""org.gtk.Menus to the JSON tree the extension renders.

Covers globalmenu/menu_model/menu_model.py (DbusGtkMenu, MenuModel) and the
tree to JSON conversion in globalmenu/utils/menu.py (DbusMenu._children_list),
against a scripted GTK application: a menubar with sections, a submenu, a
disabled item, a checkbox and a radio group.
"""

import json
import logging

import dbus
import pytest
from gi.repository import GLib

from fakes import (FakeSession, FakeWindow, GTK_APP_MENU_PROPS, GTK_BUS, GTK_PROPS, gtk_item,
	gtk_describe, install_gtk_app, no_registrar, pump)

from globalmenu.menu_model.menu_item import DbusAppMenuItem
from globalmenu.menu_model.menu_model import CLIENT_TIMEOUT, MenuModel
from globalmenu.treelib import Tree
from globalmenu.utils.menu import DbusMenu
from globalmenu.utils.search_menu import SearchableDbusMenu
from globalmenu.utils.service import MyService
from globalmenu.utils import window as window_module
from globalmenu.utils.window import WindowManager


MENUS = {
	(0, 0): [gtk_item(section=(0, 1))],
	(0, 1): [gtk_item(label='_File', submenu=(1, 0)), gtk_item(label='_View', submenu=(2, 0))],
	(1, 0): [gtk_item(section=(1, 1)), gtk_item(section=(1, 2))],
	(1, 1): [
		gtk_item(label='_New', action='app.new', accel='<Primary>n'),
		gtk_item(label='_Open', action='win.open'),
		gtk_item(label='Recent', submenu=(1, 3)),
	],
	(1, 2): [gtk_item(label='_Quit', action='app.quit')],
	(1, 3): [gtk_item(label='a.txt', action='win.open')],
	(2, 0): [gtk_item(section=(2, 1)), gtk_item(section=(2, 2))],
	(2, 1): [gtk_item(label='Show _Grid', action='win.grid')],
	(2, 2): [
		gtk_item(label='_Small', action='win.size', target='small'),
		gtk_item(label='_Large', action='win.size', target='large'),
	],
}

ACTIONS = {
	'app.new': gtk_describe(True),
	'win.open': gtk_describe(False),
	'app.quit': gtk_describe(True),
	'win.grid': gtk_describe(True, True),
	'win.size': gtk_describe(True, 'small'),
}


APP_PATH = GTK_PROPS['_GTK_APPLICATION_OBJECT_PATH']
WIN_PATH = GTK_PROPS['_GTK_WINDOW_OBJECT_PATH']
MENUBAR_PATH = GTK_PROPS['_GTK_MENUBAR_OBJECT_PATH']


def actions_changed(session, path, removed=(), enabled=None, state=None, added=None):
	"""org.gtk.Actions.Changed as GTK emits it at the app or window path."""
	session.emit(GTK_BUS, path, 'org.gtk.Actions', 'Changed',
		list(removed), enabled or {}, state or {}, added or {})


def menus_changed(session, *changes):
	"""org.gtk.Menus.Changed: (group, menu, position, removed, [added items])."""
	session.emit(GTK_BUS, MENUBAR_PATH, 'org.gtk.Menus', 'Changed', [
		(dbus.UInt32(g), dbus.UInt32(m), dbus.UInt32(pos), dbus.UInt32(rm), dbus.Array(added, signature='a{sv}'))
		for g, m, pos, rm, added in changes])


def started_groups(session):
	return sorted(int(g) for c in session.calls_to('Start') for g in c[4][0])


def ended_groups(session):
	return sorted(int(g) for c in session.calls_to('End') for g in c[4][0])


def json_tree(model):
	tree = model.tree
	if tree.root is None:
		return []
	return DbusMenu._children_list(DbusMenu.__new__(DbusMenu), tree, tree[tree.root])


def find(nodes, *labels):
	"""Walk the JSON tree by labels, e.g. find(tree, '_File', '_New')."""
	node = None
	for label in labels:
		node = next(n for n in nodes if n.get('label') == label)
		nodes = node.get('children', [])
	return node


def load(menus, actions, props=GTK_PROPS, **kwargs):
	session = FakeSession()
	no_registrar(session)
	install_gtk_app(session, menus, actions, props=props, **kwargs)
	model = MenuModel(session, FakeWindow(props))
	model._update_menus()
	return session, model


@pytest.fixture
def app():
	return load(MENUS, ACTIONS)


def test_top_level_menus(app):
	_, model = app
	assert model.top_level_menus == ['_File', '_View']
	assert [n['label'] for n in json_tree(model)] == ['_File', '_View']


def test_sections_become_separators(app):
	_, model = app
	file_menu = find(json_tree(model), '_File')['children']
	shape = ['---' if n.get('separator') else n['label'] for n in file_menu]
	assert shape == ['_New', '_Open', 'Recent', '---', '_Quit']


def test_labelled_section_is_followed():
	# GTK exports <section><attribute name="label"> as an item with both
	# label and :section; the menu tracker follows the section link
	_, model = load({
		(0, 0): [gtk_item(label='_File', submenu=(1, 0))],
		(1, 0): [
			gtk_item(label='_New', action='app.new'),
			gtk_item(label='Recent', section=(1, 1)),
		],
		(1, 1): [gtk_item(label='_Quit', action='app.quit')],
	}, {'app.new': gtk_describe(True), 'app.quit': gtk_describe(True)})
	file_menu = find(json_tree(model), '_File')['children']
	shape = ['---' if n.get('separator') else n['label'] for n in file_menu]
	assert shape == ['_New', '---', '_Quit']
	assert '_File  \u00bb  _Quit' in model.actions


def test_submenu_and_keys(app):
	session, model = app
	recent = find(json_tree(model), '_File', 'Recent')
	assert [c['label'] for c in recent['children']] == ['a.txt']
	model.activate(recent['children'][0]['key'])
	assert [c[4][0] for c in session.calls_to('Activate')] == ['open']


def test_enabled_state_from_describe(app):
	_, model = app
	tree = json_tree(model)
	assert find(tree, '_File', '_New')['enabled'] is True
	assert find(tree, '_File', '_Open')['enabled'] is False


def test_checkbox_state(app):
	_, model = app
	grid = find(json_tree(model), '_View', 'Show _Grid')
	assert (grid['toggleType'], grid['toggleState']) == ('checkmark', True)


def test_radio_marks_only_the_item_whose_target_is_the_state(app):
	# GTK radio items share one stateful action; an item is selected when
	# the action's state equals the item's own "target"
	_, model = app
	small = find(json_tree(model), '_View', '_Small')
	large = find(json_tree(model), '_View', '_Large')
	assert small['toggleType'] == large['toggleType'] == 'radio'
	assert (small['toggleState'], large['toggleState']) == (True, False)


@pytest.mark.parametrize('states, want', [
	(['large'], (False, True)),
	(['large', 'small'], (True, False)),
])
def test_radio_state_change_signal_moves_the_dot(app, states, want):
	session, model = app
	for state in states:
		actions_changed(session, WIN_PATH, state={'size': state})
	small = find(json_tree(model), '_View', '_Small')
	large = find(json_tree(model), '_View', '_Large')
	assert (small['toggleState'], large['toggleState']) == want


def test_stateful_item_without_target_is_a_plain_item():
	# gtkmenutrackeritem.c: an item is a radio item when it has a target and
	# its action a state, a check item when the state is boolean
	_, model = load({
		(0, 0): [gtk_item(label='_Mode', submenu=(1, 0))],
		(1, 0): [gtk_item(label='Mode _A', action='win.mode')],
	}, {'win.mode': gtk_describe(True, 'a')})
	node = find(json_tree(model), '_Mode', 'Mode _A')
	assert (node['toggleType'], node['toggleState']) == ('', False)


def test_actions_are_described_once_per_group(app):
	# One DescribeAll per exported action group, not one Describe per item:
	# the tree is rebuilt on every menu change
	session, _ = app
	assert sorted(c[1] for c in session.calls_to('DescribeAll')) == sorted([APP_PATH, WIN_PATH])
	assert session.calls_to('Describe') == []


def test_failed_describe_is_asked_again():
	# A freshly started app may not answer DescribeAll yet. That failure must
	# not be cached, or Open stays enabled until the next window switch.
	session = FakeSession()
	no_registrar(session)
	install_gtk_app(session, MENUS, ACTIONS)
	answer = session.handlers[(GTK_BUS, WIN_PATH, 'org.gtk.Actions', 'DescribeAll')]
	replies = iter([None, answer])

	def flaky():
		reply = next(replies)
		if reply is None:
			raise dbus.exceptions.DBusException('not ready', name='org.freedesktop.DBus.Error.NoReply')
		return reply()
	session.on(GTK_BUS, WIN_PATH, 'org.gtk.Actions', 'DescribeAll', flaky)

	model = MenuModel(session, FakeWindow(GTK_PROPS))
	model._update_menus()
	model._update_menus()
	assert len([c for c in session.calls_to('DescribeAll') if c[1] == WIN_PATH]) == 2
	assert find(json_tree(model), '_File', '_Open')['enabled'] is False


def test_item_whose_action_is_missing_is_greyed():
	# gtkmenutrackeritem.c leaves an item insensitive until its action
	# exists. A prefix nobody exports over D-Bus says nothing either way.
	_, model = load({
		(0, 0): [gtk_item(label='_File', submenu=(1, 0))],
		(1, 0): [
			gtk_item(label='_Gone', action='win.gone'),
			gtk_item(label='_Save', action='doc.save'),
		],
	}, {'win.other': gtk_describe(True)})
	tree = json_tree(model)
	assert find(tree, '_File', '_Gone')['enabled'] is False
	assert find(tree, '_File', '_Save')['enabled'] is True


def test_enabled_change_signal_updates_every_item_of_the_action(app):
	# win.open backs both File > Open and File > Recent > a.txt
	session, model = app
	actions_changed(session, WIN_PATH, enabled={'open': True})
	tree = json_tree(model)
	assert find(tree, '_File', '_Open')['enabled'] is True
	assert find(tree, '_File', 'Recent', 'a.txt')['enabled'] is True


def test_checkbox_change_signal(app):
	session, model = app
	actions_changed(session, WIN_PATH, state={'grid': False})
	assert find(json_tree(model), '_View', 'Show _Grid')['toggleState'] is False


def test_action_changes_are_heard_where_gtk_exports_actions(app):
	# GTK exports org.gtk.Actions at the application and window paths only,
	# never at the menubar path
	session, _ = app
	paths = {s[1] for s in session.signals if s[2] == 'org.gtk.Actions' and s[3].signal == 'Changed'}
	assert {APP_PATH, WIN_PATH} <= paths


def test_change_at_the_app_path_leaves_win_actions_alone(app):
	session, model = app
	actions_changed(session, APP_PATH, enabled={'grid': False}, state={'grid': False})
	grid = find(json_tree(model), '_View', 'Show _Grid')
	assert (grid['enabled'], grid['toggleState']) == (True, True)


def test_enabled_and_state_change_in_one_signal(app):
	session, model = app
	actions_changed(session, WIN_PATH, enabled={'grid': False}, state={'grid': False})
	grid = find(json_tree(model), '_View', 'Show _Grid')
	assert (grid['enabled'], grid['toggleState']) == (False, False)


def test_removed_and_added_actions(app):
	# gtkmenutrackeritem.c: an item whose action goes away is insensitive and
	# plain; when the action comes back it takes the new description
	session, model = app
	actions_changed(session, WIN_PATH, removed=['grid'])
	grid = find(json_tree(model), '_View', 'Show _Grid')
	assert (grid['enabled'], grid['toggleType'], grid['toggleState']) == (False, '', False)
	actions_changed(session, WIN_PATH, added={'grid': (dbus.Boolean(True), dbus.Signature(''),
		dbus.Array([dbus.Boolean(True, variant_level=1)], signature='v'))})
	grid = find(json_tree(model), '_View', 'Show _Grid')
	assert (grid['enabled'], grid['toggleType'], grid['toggleState']) == (True, 'checkmark', True)


def test_activate_sends_the_action_to_the_right_object(app):
	session, model = app
	model.activate('_File  »  _New')
	model.activate('_View  »  Show _Grid')
	sent = [(c[1], c[4][0]) for c in session.calls_to('Activate')]
	assert sent == [(GTK_PROPS['_GTK_APPLICATION_OBJECT_PATH'], 'new'), (GTK_PROPS['_GTK_WINDOW_OBJECT_PATH'], 'grid')]
	assert all(c[0] == GTK_BUS for c in session.calls_to('Activate'))


def test_every_call_to_the_app_has_a_timeout():
	# A frozen app must not hold the main loop for libdbus' 25 second default
	session, model = load(MENUS, ACTIONS, props=GTK_APP_MENU_PROPS, app_menus={
		(0, 0): [gtk_item(label='About', action='app.about')],
	})
	model.activate('_File  »  _New')
	assert {c[3] for c in session.calls} >= {'Start', 'DescribeAll', 'Activate'}
	assert session.untimed_calls(CLIENT_TIMEOUT) == []


def test_activating_a_radio_item_passes_its_target(app):
	# GIO docs (GMenuModel, "String Parameter and State"): selecting a radio
	# item activates the action with the item's target as the parameter
	session, model = app
	model.activate('_View  »  _Large')
	sent = [(c[4][0], [str(v) for v in c[4][1]]) for c in session.calls_to('Activate')]
	assert sent == [('size', ['large'])]


def test_activating_any_targeted_item_passes_its_target():
	# A stateless action with a parameter, as Mousepad's targeted items are
	session, model = load({
		(0, 0): [gtk_item(label='_Go', submenu=(1, 0))],
		(1, 0): [
			gtk_item(label='Tab _2', action='win.go-tab', target='2'),
			gtk_item(label='_Home', action='win.home'),
		],
	}, {'win.go-tab': gtk_describe(True), 'win.home': gtk_describe(True)})
	model.activate('_Go  »  Tab _2')
	model.activate('_Go  »  _Home')
	sent = [(c[4][0], [str(v) for v in c[4][1]]) for c in session.calls_to('Activate')]
	assert sent == [('go-tab', ['2']), ('home', [])]


def test_same_named_items_each_activate_their_own_target():
	# Two recent files with one name, in different folders
	session, model = load({
		(0, 0): [gtk_item(label='_File', submenu=(1, 0))],
		(1, 0): [
			gtk_item(label='notes.txt', action='app.open-recent', target='/a/notes.txt'),
			gtk_item(label='notes.txt', action='app.open-recent', target='/b/notes.txt'),
		],
	}, {'app.open-recent': gtk_describe(True)})
	keys = [n['key'] for n in find(json_tree(model), '_File')['children']]
	assert len(set(keys)) == 2
	for key in keys:
		model.activate(key)
	sent = [[str(v) for v in c[4][1]] for c in session.calls_to('Activate')]
	assert sent == [['/a/notes.txt'], ['/b/notes.txt']]


def test_key_of_a_removed_item_never_moves_to_its_namesake():
	# a popup left open keeps the rows it was built with
	session, model = load({
		(0, 0): [gtk_item(label='_Window', submenu=(1, 0))],
		(1, 0): [
			gtk_item(label='Untitled', action='app.show-doc', target='a'),
			gtk_item(label='Untitled', action='app.show-doc', target='b'),
		],
	}, {'app.show-doc': gtk_describe(True)})
	first, second = [n['key'] for n in find(json_tree(model), '_Window')['children']]
	menus_changed(session, (1, 0, 0, 1, []))
	pump()
	assert [n['key'] for n in find(json_tree(model), '_Window')['children']] == [second]
	model.activate(first)
	assert session.calls_to('Activate') == []
	model.activate(second)
	assert [[str(v) for v in c[4][1]] for c in session.calls_to('Activate')] == [['b']]


def test_starts_only_the_groups_the_menus_link_and_keeps_them(app):
	# GMenuExporter reports changes only in groups somebody has started, and
	# a Start for a group that does not exist yet makes a placeholder that a
	# later submenu replaces (gmenuexporter.c), so End on it would trip
	# g_assert in the app. The menus link groups 0, 1 and 2.
	session, model = app
	assert started_groups(session) == [0, 1, 2]
	assert ended_groups(session) == []
	model.gtkmenu.remove_actions_listener()
	assert ended_groups(session) == [0, 1, 2]


def test_item_the_app_adds_reaches_the_tree(app):
	session, model = app
	menus_changed(session, (2, 1, 1, 0, [gtk_item(label='Added _Later', action='app.new')]))
	pump()
	view = find(json_tree(model), '_View')['children']
	assert [n.get('label', '---') for n in view] == ['Show _Grid', 'Added _Later', '---', '_Small', '_Large']
	model.activate(view[1]['key'])
	assert [c[4][0] for c in session.calls_to('Activate')] == ['new']


def test_a_new_submenu_is_started_and_read():
	menus = dict(MENUS)
	session, model = load(menus, ACTIONS)
	menus[(3, 0)] = [gtk_item(label='_Zoom In', action='app.new')]
	menus_changed(session, (2, 1, 1, 0, [gtk_item(label='_Zoom', submenu=(3, 0))]))
	pump()
	assert started_groups(session) == [0, 1, 2, 3]
	zoom = find(json_tree(model), '_View', '_Zoom')
	assert [c['label'] for c in zoom['children']] == ['_Zoom In']


def test_a_removed_submenu_group_is_ended(app):
	session, model = app
	menus_changed(session, (0, 1, 1, 1, []))
	pump()
	assert [n['label'] for n in json_tree(model)] == ['_File']
	assert ended_groups(session) == [2]


def test_change_in_a_group_not_started_is_ignored(app):
	# Changed is a broadcast: another client's groups show up too
	session, model = app
	before = json_tree(model)
	menus_changed(session, (7, 0, 0, 0, [gtk_item(label='Stray', action='app.new')]))
	pump()
	assert json_tree(model) == before


def test_only_changes_to_menu_actions_are_announced():
	# Editors flip actions such as undo on every keystroke; a change that
	# no item uses must not cost a tree push
	announced = []
	session = FakeSession()
	no_registrar(session)
	install_gtk_app(session, MENUS, ACTIONS)
	model = MenuModel(session, FakeWindow(GTK_PROPS), lambda: announced.append(True))
	model._update_menus()
	actions_changed(session, WIN_PATH, enabled={'not-in-a-menu': False})
	assert announced == []
	actions_changed(session, WIN_PATH, enabled={'grid': False})
	assert announced == [True]


def daemon_for(session):
	"""DbusMenu without its bus service: the model for one window and the
	trees it sends."""
	sent = []
	session.on(MyService.BUS_NAME, MyService.BUS_PATH, None, 'EchoSendMenuTree',
		lambda tree, request: sent.append(json.loads(tree)))
	menu = DbusMenu.__new__(DbusMenu)
	menu.session = session
	menu.window = FakeWindow(GTK_PROPS)
	menu._push_timer = 0
	menu._sent_json = None
	menu._menu_model = MenuModel(session, FakeWindow(GTK_PROPS), menu._on_menu_changed)
	menu._menu_model._update_menus()
	menu._send_tree()
	return menu, sent


def test_menu_mnemonics_are_not_grabbed_as_global_keys():
	# The panel draws the menus. A global Alt+letter grab would take the key
	# from the focused application.
	class Recorder:
		def __init__(self):
			self.bound = []

		def add_keybinding(self, character):
			self.bound.append(character)

		def remove_all_keybindings(self):
			pass

	session = FakeSession()
	no_registrar(session)
	install_gtk_app(session, MENUS, ACTIONS)
	session.on(MyService.BUS_NAME, MyService.BUS_PATH, None, 'EchoSendTopLevelMenus', lambda menus: None)
	session.on(MyService.BUS_NAME, MyService.BUS_PATH, None, 'EchoSendMenuTree', lambda tree, request: None)
	menu = DbusMenu.__new__(DbusMenu)
	menu.session = session
	menu.keyb = Recorder()
	menu.tries = 0
	menu._push_timer = 0
	menu._sent_json = None
	menu.window = FakeWindow(GTK_PROPS)
	menu._menu_model = MenuModel(session, menu.window, menu._on_menu_changed)
	menu._update()
	assert menu._menu_model.top_level_menus == ['_File', '_View']
	assert menu.keyb.bound == []


def test_a_tree_carries_the_request_of_the_window_it_was_built_for():
	session = FakeSession()
	no_registrar(session)
	install_gtk_app(session, MENUS, ACTIONS)
	requests = []
	session.on(MyService.BUS_NAME, MyService.BUS_PATH, None, 'EchoSendMenuTree',
		lambda tree, request: requests.append(request))
	menu = DbusMenu.__new__(DbusMenu)
	menu.session = session
	menu._push_timer = 0
	menu._sent_json = None
	menu.window = FakeWindow(dict(GTK_PROPS, _REQUEST='7'))
	menu._menu_model = MenuModel(session, menu.window, menu._on_menu_changed)
	menu._menu_model._update_menus()
	menu._send_tree()
	assert requests == ['7']


def service_with_reader_calls(monkeypatch):
	session = FakeSession()
	no_registrar(session)
	install_gtk_app(session, MENUS, ACTIONS)
	monkeypatch.setattr(dbus, 'SessionBus', lambda: session)
	monkeypatch.setattr(dbus.service, 'BusName', lambda name, bus: None)
	monkeypatch.setattr(dbus.service.Object, '__init__', lambda self, name, path: None)
	monkeypatch.setattr(WindowManager, 'listeners', [])
	monkeypatch.setattr(window_module, 'Bamf', None)
	monkeypatch.setattr(MyService, 'WindowSwitchedSignal', lambda self, data: None)
	service = MyService()
	service.WindowSwitched({'request': 'old'})
	service.WindowSwitched({key[1:].lower(): value for key, value in GTK_PROPS.items() if value} | {'request': 'latest'})
	address = (MyService.BUS_NAME, MyService.BUS_PATH, None)
	sent = []

	def get_focused_window():
		assert any(s[3].signal == 'WindowSwitchedSignal' for s in session.signals)
		return service.GetFocusedWindow()

	session.on(*address, 'GetFocusedWindow', get_focused_window)
	session.on(*address, 'EchoSendTopLevelMenus', lambda menus: None)
	session.on(*address, 'EchoSendMenuTree', lambda tree, request: sent.append((json.loads(tree), request)))
	return session, service, sent


def test_reader_starts_with_the_latest_window_reported_to_the_service(monkeypatch):
	_, _, sent = service_with_reader_calls(monkeypatch)
	reader = DbusMenu()
	try:
		assert len(sent) == 1
		tree, request = sent[0]
		assert request == 'latest'
		assert find(tree, '_File', '_New')['enabled'] is True
	finally:
		reader.reset_timeout()


def test_service_forgets_the_focused_window_when_its_app_quits(monkeypatch):
	session, service, _ = service_with_reader_calls(monkeypatch)
	session.quit(':1.99')
	assert service.GetFocusedWindow()['request'] == 'latest'
	session.quit(GTK_BUS)
	assert service.GetFocusedWindow() == {}


def test_reader_does_not_read_a_cached_window_whose_app_has_quit(monkeypatch):
	# the app quit before the service saw its bus name go
	session, _, sent = service_with_reader_calls(monkeypatch)
	session.gone.add(GTK_BUS)
	reader = DbusMenu()
	try:
		assert not [c for c in session.calls if c[0] == GTK_BUS]
		assert sent == [([], '')]
	finally:
		reader.reset_timeout()


def test_introspection_error_for_a_gone_app_is_not_logged(caplog):
	logger = logging.getLogger('dbus.proxies')
	for name in ('org.freedesktop.DBus.Error.ServiceUnknown', 'org.freedesktop.DBus.Error.AccessDenied'):
		error = dbus.exceptions.DBusException('gone', name=name)
		logger.error('Introspect error on %s:%s: %s.%s: %s', GTK_BUS, GTK_PROPS['_GTK_MENUBAR_OBJECT_PATH'],
			error.__class__.__module__, error.__class__.__name__, error)
	assert [r.args[-1].get_dbus_name() for r in caplog.records] == ['org.freedesktop.DBus.Error.AccessDenied']


def test_search_tree_marks_empty_submenus_placeholders_and_actions():
	_, model = load({
		(0, 0): [gtk_item(label='_File', submenu=(1, 0))],
		(1, 0): [
			gtk_item(label='Empty', submenu=(1, 1)),
			gtk_item(label='Placeholder'),
			gtk_item(label='_New', action='app.new'),
		],
	}, ACTIONS)
	menu = SearchableDbusMenu.__new__(SearchableDbusMenu)
	tree = model.tree
	file = menu._children_list(tree, tree[tree.root])[0]
	assert (file['submenu'], file['action']) == (True, False)
	assert [(node['label'], node['submenu'], node['action']) for node in file['children']] == [
		('Empty', True, False), ('Placeholder', False, False), ('_New', False, True),
	]


def test_search_tree_marks_unloaded_dbusmenu_submenus():
	tree = Tree()
	tree.create_node('Root', 'root')
	tree.create_node('Menu', 'menu', 'root', data=DbusAppMenuItem((1, {'label': 'Menu', 'children-display': 'submenu'}, [])))
	tree.create_node('Command', 'command', 'root', data=DbusAppMenuItem((2, {'label': 'Command'}, [])))
	menu = SearchableDbusMenu.__new__(SearchableDbusMenu)
	assert [(node['submenu'], node['action']) for node in menu._children_list(tree, tree['root'])] == [
		(True, False), (False, True),
	]


def test_search_activation_requires_the_window_request_and_enabled_ancestors(app, monkeypatch):
	session, model = app
	menu = SearchableDbusMenu.__new__(SearchableDbusMenu)
	menu.session = session
	menu.window = FakeWindow(dict(GTK_PROPS, _REQUEST='current'))
	menu._menu_model = model
	menu._listen_menu_tree_signals()
	monkeypatch.setattr(GLib, 'timeout_add', lambda *_args: None)

	def activate(request, key):
		session.emit(MyService.BUS_NAME, MyService.BUS_PATH, None, 'ActivateSearchItemSignal', request, key)

	key = find(json_tree(model), '_File', '_New')['key']
	activate('previous', key)
	activate('current', '_File')
	activate('current', find(json_tree(model), '_File', '_Open')['key'])
	root = next(node for node in model.tree.children(model.tree.root) if node.tag == '_File')
	root.data.enabled = False
	activate('current', key)
	assert not session.calls_to('Activate')
	root.data.enabled = True
	activate('current', key)
	assert [call[4][0] for call in session.calls_to('Activate')] == ['new']


def test_changes_are_pushed_once_and_only_when_the_tree_differs():
	session = FakeSession()
	no_registrar(session)
	install_gtk_app(session, MENUS, ACTIONS)
	_menu, sent = daemon_for(session)
	assert len(sent) == 1

	actions_changed(session, WIN_PATH, state={'grid': False})
	menus_changed(session, (2, 1, 1, 0, [gtk_item(label='Added _Later', action='app.new')]))
	pump(0.3)
	assert len(sent) == 2
	assert find(sent[1], '_View', 'Show _Grid')['toggleState'] is False
	assert find(sent[1], '_View', 'Added _Later') is not None

	actions_changed(session, WIN_PATH, state={'grid': False})
	pump(0.3)
	assert len(sent) == 2


APP_MENU = {
	(0, 0): [gtk_item(section=(0, 1)), gtk_item(section=(0, 2))],
	(0, 1): [gtk_item(label='_About Demo', action='app.about')],
	(0, 2): [gtk_item(label='_Quit', action='app.quit')],
}
APP_MENU_ACTIONS = {'app.new': gtk_describe(True), 'app.about': gtk_describe(True), 'app.quit': gtk_describe(True)}


def test_app_menu_and_menubar_both_reach_the_tree():
	# Each export numbers its groups from (0, 0), so neither may overwrite
	# the other. The app menu is one more top-level node, after the menubar
	session, model = load({
		(0, 0): [gtk_item(label='_File', submenu=(1, 0))],
		(1, 0): [gtk_item(label='_New', action='app.new')],
	}, APP_MENU_ACTIONS, props=GTK_APP_MENU_PROPS, app_menus=APP_MENU)
	tree = json_tree(model)
	assert [(n['label'], n.get('appMenu', False)) for n in tree] == [('_File', False), ('', True)]
	assert {'_File  »  _New', '  »  _About Demo'} <= set(model.actions)
	app_menu = tree[1]
	assert [n.get('label', '---') for n in app_menu['children']] == ['_About Demo', '---', '_Quit']
	assert model.top_level_menus == ['_File']

	model.activate(app_menu['children'][0]['key'])
	model.activate('_File  »  _New')
	sent = [(c[1], c[4][0]) for c in session.calls_to('Activate')]
	assert sent == [(APP_PATH, 'about'), (APP_PATH, 'new')]


def test_app_menu_only():
	_, model = load({}, APP_MENU_ACTIONS, props=GTK_APP_MENU_PROPS, app_menus=APP_MENU)
	tree = json_tree(model)
	assert [(n['label'], n.get('appMenu', False)) for n in tree] == [('', True)]
	assert model.top_level_menus == []


def test_json_carries_the_accel(app):
	# Feature F2: the extension draws the label from this key. Items with
	# no shortcut leave it out, which keeps large menus small
	_, model = app
	tree = json_tree(model)
	assert find(tree, '_File', '_New').get('accel') == '<Primary>n'
	assert 'accel' not in find(tree, '_File', '_Open')


def test_remove_listener_disconnects_every_signal(app):
	session, model = app
	assert session.signals, 'the model subscribed to Changed signals'
	model.gtkmenu.remove_actions_listener()
	assert all(s[3].removed for s in session.signals)


def test_window_without_menus_gives_an_empty_tree():
	session = FakeSession()
	no_registrar(session)
	model = MenuModel(session, FakeWindow({}))
	model._update_menus()
	assert json_tree(model) == []
	assert model.top_level_menus == []


def test_dotted_action_names_go_to_their_own_group():
	# gio action names may hold dots so only the first dot ends the prefix
	session, model = load({
		(0, 0): [gtk_item(label='_Run', submenu=(1, 0))],
		(1, 0): [
			gtk_item(label='_Launch', action='win.example.app.launch'),
			gtk_item(label='_Sync', action='app.x.y'),
		],
	}, {'win.example.app.launch': gtk_describe(True), 'app.x.y': gtk_describe(True)})
	tree = json_tree(model)
	assert find(tree, '_Run', '_Launch')['enabled'] is True
	model.activate('_Run  »  _Launch')
	model.activate('_Run  »  _Sync')
	sent = [(c[1], c[4][0]) for c in session.calls_to('Activate')]
	assert sent == [(WIN_PATH, 'example.app.launch'), (APP_PATH, 'x.y')]


HUNG = ('org.freedesktop.DBus.Error.NoReply', 'org.freedesktop.DBus.Error.Timeout')


def failing_start(session, fail, path=MENUBAR_PATH):
	# fail gets the groups and returns a dbus error name to raise or None
	start = session.handlers[(GTK_BUS, path, 'org.gtk.Menus', 'Start')]

	def wrapped(groups):
		name = fail(sorted(int(g) for g in groups))
		if name:
			raise dbus.exceptions.DBusException('start failed', name=name)
		return start(groups)
	session.on(GTK_BUS, path, 'org.gtk.Menus', 'Start', wrapped)


def fail_once(groups_to_fail, name='org.freedesktop.DBus.Error.Failed'):
	left = [True]

	def fail(groups):
		if left and set(groups_to_fail) & set(groups):
			left.pop()
			return name
		return None
	return fail


def build(menus, fail, props=GTK_PROPS, app_menus=None):
	session = FakeSession()
	no_registrar(session)
	install_gtk_app(session, menus, ACTIONS, props=props, app_menus=app_menus)
	failing_start(session, fail)
	model = MenuModel(session, FakeWindow(props))
	model._update_menus()
	return session, model


def add_help_menu(session):
	menus_changed(session, (0, 1, 2, 0, [gtk_item(label='_Help', action='app.new')]))
	pump()


def test_a_submenu_start_that_failed_at_load_is_retried_on_the_next_change():
	session, model = build(MENUS, fail_once([1, 2]))
	assert [n['label'] for n in json_tree(model)] == ['_File', '_View']
	add_help_menu(session)
	assert started_groups(session) == [0, 1, 1, 2, 2]
	assert find(json_tree(model), '_View', 'Show _Grid')['enabled'] is True
	model.gtkmenu.remove_actions_listener()
	assert ended_groups(session) == [0, 1, 2]


def test_a_new_submenu_whose_start_failed_is_retried_on_the_next_change():
	menus = dict(MENUS)
	session, model = build(menus, fail_once([3]))
	menus[(3, 0)] = [gtk_item(label='_Zoom In', action='app.new')]
	menus_changed(session, (2, 1, 1, 0, [gtk_item(label='_Zoom', submenu=(3, 0))]))
	pump()
	assert find(json_tree(model), '_View', '_Zoom').get('children', []) == []
	add_help_menu(session)
	assert started_groups(session) == [0, 1, 2, 3, 3]
	assert [c['label'] for c in find(json_tree(model), '_View', '_Zoom')['children']] == ['_Zoom In']


def test_a_failed_group_and_a_newer_one_are_both_started_on_the_next_change():
	# the earlier retry let an older failure hold back a newer group
	menus = dict(MENUS)
	session, model = build(menus, fail_once([3]))
	menus[(3, 0)] = [gtk_item(label='_Zoom In', action='app.new')]
	menus[(4, 0)] = [gtk_item(label='_Fit', action='app.new')]
	menus_changed(session, (2, 1, 1, 0, [gtk_item(label='_Zoom', submenu=(3, 0))]))
	pump()
	menus_changed(session, (2, 1, 2, 0, [gtk_item(label='_Page', submenu=(4, 0))]))
	pump()
	tree = json_tree(model)
	assert [c['label'] for c in find(tree, '_View', '_Zoom')['children']] == ['_Zoom In']
	assert [c['label'] for c in find(tree, '_View', '_Page')['children']] == ['_Fit']


@pytest.mark.parametrize('error', HUNG)
def test_a_hung_root_gets_one_start_and_the_app_menu_none(error):
	session, model = build(MENUS, lambda groups: error, props=GTK_APP_MENU_PROPS, app_menus=APP_MENU)
	assert len(session.calls_to('Start')) == 1
	assert json_tree(model) == []


@pytest.mark.parametrize('error', HUNG)
def test_a_hung_exporter_gets_one_blocking_start_however_often_it_changes(error):
	# the earlier retry made 10 blocking starts as the group left and came back
	menus = dict(MENUS)
	session, model = build(menus, lambda groups: error if 3 in groups else None)
	menus[(3, 0)] = [gtk_item(label='_Zoom In', action='app.new')]
	zoom = gtk_item(label='_Zoom', submenu=(3, 0))
	menus_changed(session, (2, 1, 1, 0, [zoom]))
	pump()
	assert started_groups(session) == [0, 1, 2, 3]
	for _ in range(3):
		add_help_menu(session)
		menus_changed(session, (2, 1, 1, 1, []))
		pump()
		menus_changed(session, (2, 1, 1, 0, [zoom]))
		pump()
	assert started_groups(session) == [0, 1, 2, 3]
	assert ended_groups(session) == [3]
	assert find(json_tree(model), '_File', '_New')['enabled'] is True


# on wayland appmenu-gtk-module exports the menu bar but the window carries
# no _GTK_* properties, so the menu bar is found through the owner process

APPMENU_BUS = ':1.88'
APPMENU_ROOT = '/org/appmenu/gtk/window/menus/menubar'


def install_appmenu_gtk_app(session, pid, menus, actions):
	props = {
		'_GTK_UNIQUE_BUS_NAME': APPMENU_BUS,
		'_GTK_APPLICATION_OBJECT_PATH': '/unused/app',
		'_GTK_WINDOW_OBJECT_PATH': '/unused/win',
		'_GTK_MENUBAR_OBJECT_PATH': APPMENU_ROOT + '/1',
		'_GTK_APP_MENU_OBJECT_PATH': None,
	}
	install_gtk_app(session, menus, {}, props=props)
	# the module also exports empty menu bars
	session.on(APPMENU_BUS, APPMENU_ROOT + '/0', 'org.gtk.Menus', 'Start',
		lambda groups: dbus.Array([], signature='(uuaa{sv})'))
	session.on(APPMENU_BUS, APPMENU_ROOT + '/0', 'org.gtk.Menus', 'End', lambda groups: None)
	session.on(APPMENU_BUS, APPMENU_ROOT + '/1', 'org.gtk.Actions', 'DescribeAll',
		lambda: dbus.Dictionary({n[len('unity.'):]: d for n, d in actions.items()}, signature='s(bgav)'))
	session.on(APPMENU_BUS, APPMENU_ROOT + '/1', 'org.gtk.Actions', 'Activate', lambda name, param, data: None)

	bus = ('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus')
	session.on(*bus, 'ListNames', lambda: dbus.Array([dbus.String(':1.5'), dbus.String(APPMENU_BUS)]))
	session.on(*bus, 'GetConnectionUnixProcessID',
		lambda name: dbus.UInt32(pid if name == APPMENU_BUS else 999))
	session.on(APPMENU_BUS, APPMENU_ROOT, 'org.freedesktop.DBus.Introspectable', 'Introspect',
		lambda: '<node><node name="1"/><node name="0"/></node>')


APPMENU_MENUS = {
	(0, 0): [gtk_item(section=(0, 1))],
	(0, 1): [gtk_item(label='_File', action='unity.-File', submenu=(1, 0))],
	(1, 0): [gtk_item(label='Save', action='unity.save'), gtk_item(label='Print', action='unity.print')],
}


def test_appmenu_gtk_menubar_found_by_process():
	session = FakeSession()
	install_appmenu_gtk_app(session, 4242, APPMENU_MENUS,
		{'unity.save': gtk_describe(True), 'unity.print': gtk_describe(False)})
	model = MenuModel(session, FakeWindow({'_PID': '4242'}, xid=0))
	model._update_menus()

	assert model.top_level_menus == ['_File']
	file_menu = find(json_tree(model), '_File')
	assert [(c['label'], c['enabled']) for c in file_menu['children']] == [('Save', True), ('Print', False)]

	model.activate(file_menu['children'][0]['key'])
	activated = session.calls_to('Activate')
	assert activated[-1][:2] == (APPMENU_BUS, APPMENU_ROOT + '/1')
	assert activated[-1][4][0] == 'save'


def test_appmenu_gtk_menubar_of_another_process_is_ignored():
	session = FakeSession()
	install_appmenu_gtk_app(session, 4242, APPMENU_MENUS, {})
	model = MenuModel(session, FakeWindow({'_PID': '7'}, xid=0))
	model._update_menus()
	assert model.top_level_menus == []
