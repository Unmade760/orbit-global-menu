"""com.canonical.dbusmenu to the JSON tree the extension renders.

Covers DbusAppMenu and MenuModel in globalmenu/menu_model/menu_model.py and
DbusAppMenuItem in menu_item.py, plus DbusMenu._children_list in
globalmenu/utils/menu.py, against a scripted Qt or appmenu-gtk-module style
exporter reached through the AppMenu registrar.
"""

import dbus
import pytest
from gi.repository import Gio, GLib

from fakes import DBUSMENU_BUS, DBUSMENU_PATH, FakeSession, FakeWindow, dm, install_dbusmenu_app, pump

from globalmenu.menu_model.menu_item import DbusAppMenuItem
from globalmenu.menu_model.menu_model import CLIENT_TIMEOUT, MenuModel
from globalmenu.utils.menu import DbusMenu


SUB = {'children-display': 'submenu'}

LAYOUT = dm(0, SUB, [
	dm(1, {'label': '_File', **SUB}, [
		dm(2, {'label': '_New', 'shortcut': [['Control', 'n']]}),
		dm(3, {'type': 'separator'}),
		dm(4, {'label': 'Word Wrap', 'toggle-type': 'checkmark', 'toggle-state': 1}),
		dm(5, {'label': 'Hidden', 'visible': False}),
		dm(6, {'label': 'Print', 'enabled': False}),
		dm(7, {'label': 'Recent', **SUB}, [
			dm(8, {'label': 'a.txt'}),
		]),
		dm(9, {'label': 'Small', 'toggle-type': 'radio', 'toggle-state': 1}),
		dm(10, {'label': 'Large', 'toggle-type': 'radio', 'toggle-state': 0}),
	]),
	dm(11, {'label': '_Help', **SUB}, [
		dm(12, {'label': 'About', 'shortcut': [['Control', 'Shift', 'F1']]}),
	]),
])


def json_tree(model):
	tree = model.tree
	if tree.root is None:
		return []
	return DbusMenu._children_list(DbusMenu.__new__(DbusMenu), tree, tree[tree.root])


def find(nodes, *labels):
	node = None
	for label in labels:
		node = next(n for n in nodes if n.get('label') == label)
		nodes = node.get('children', [])
	return node


@pytest.fixture
def app():
	session = FakeSession()
	window = FakeWindow({})
	install_dbusmenu_app(session, LAYOUT, window)
	model = MenuModel(session, window)
	model._update_menus()
	return session, model


def test_top_level_menus(app):
	_, model = app
	assert model.top_level_menus == ['_File', '_Help']
	assert [n['label'] for n in json_tree(model)] == ['_File', '_Help']


def test_items_separators_and_hidden(app):
	_, model = app
	shape = ['---' if n.get('separator') else n['label'] for n in find(json_tree(model), '_File')['children']]
	assert shape == ['_New', '---', 'Word Wrap', 'Print', 'Recent', 'Small', 'Large']


def test_states(app):
	_, model = app
	tree = json_tree(model)
	assert find(tree, '_File', 'Print')['enabled'] is False
	wrap = find(tree, '_File', 'Word Wrap')
	assert (wrap['toggleType'], wrap['toggleState']) == ('checkmark', True)
	small, large = find(tree, '_File', 'Small'), find(tree, '_File', 'Large')
	assert (small['toggleType'], small['toggleState'], large['toggleState']) == ('radio', True, False)


def test_submenu(app):
	_, model = app
	recent = find(json_tree(model), '_File', 'Recent')
	assert [c['label'] for c in recent['children']] == ['a.txt']


def test_every_opened_submenu_is_closed_again(app):
	# Qt apps stay in "menu open" state and ignore the keyboard otherwise
	session, _ = app
	events = [(int(c[4][0]), str(c[4][1])) for c in session.calls_to('Event')]
	opened = [i for i, kind in events if kind == 'opened']
	closed = [i for i, kind in events if kind == 'closed']
	assert opened and sorted(opened) == sorted(closed)
	for item_id in opened:
		assert events.index((item_id, 'opened')) < events.index((item_id, 'closed'))


def test_event_data_is_sent_as_a_variant():
	# the jetbrains global menu plugin introspects as com.canonical.Dbusmenu,
	# so dbus-python cannot learn the isvu signature and must not guess it
	session = FakeSession()
	window = FakeWindow({})
	install_dbusmenu_app(session, LAYOUT, window)

	def strict(item_id, event_id, data, timestamp):
		if not (isinstance(item_id, dbus.Int32) and getattr(data, 'variant_level', 0) >= 1 and isinstance(timestamp, dbus.UInt32)):
			raise dbus.exceptions.DBusException('no such method', name='org.freedesktop.DBus.Error.UnknownMethod')

	session.on(DBUSMENU_BUS, DBUSMENU_PATH, 'com.canonical.dbusmenu', 'Event', strict)
	model = MenuModel(session, window)
	model._update_menus()
	assert find(json_tree(model), '_File', '_New') is not None

	key = find(json_tree(model), '_Help', 'About')['key']
	model.activate(key)
	assert [int(c[4][0]) for c in session.calls_to('Event') if c[4][1] == 'clicked'] == [12]


def test_reused_id_keeps_the_rest_of_the_menu():
	# the jetbrains plugin derives ids from the action, so recent projects share one
	session = FakeSession()
	window = FakeWindow({})
	install_dbusmenu_app(session, dm(0, SUB, [
		dm(1, {'label': '_File', **SUB}, [
			dm(2, {'label': 'veda'}),
			dm(2, {'label': 'librarian'}),
			dm(3, {'label': 'Save'}),
		]),
		dm(4, {'label': '_Help', **SUB}, [dm(5, {'label': 'About'})]),
	]), window)
	model = MenuModel(session, window)
	model._update_menus()
	assert [n['label'] for n in find(json_tree(model), '_File')['children']] == ['veda', 'Save']
	assert find(json_tree(model), '_Help', 'About') is not None


def test_root_is_not_refreshed(app):
	# the jetbrains plugin takes seconds to refresh its whole menu bar
	session, _ = app
	assert 0 not in [int(c[4][0]) for c in session.calls_to('AboutToShow')]
	assert 0 not in [int(c[4][0]) for c in session.calls_to('Event')]


def test_same_named_items_each_activate_their_own_id():
	session = FakeSession()
	window = FakeWindow({})
	install_dbusmenu_app(session, dm(0, SUB, [
		dm(1, {'label': '_Window', **SUB}, [
			dm(2, {'label': 'Untitled'}),
			dm(3, {'label': 'Untitled'}),
		]),
	]), window)
	model = MenuModel(session, window)
	model._update_menus()
	keys = [n['key'] for n in find(json_tree(model), '_Window')['children']]
	assert len(set(keys)) == 2
	for key in keys:
		model.activate(key)
	clicked = [int(c[4][0]) for c in session.calls_to('Event') if c[4][1] == 'clicked']
	assert clicked == [2, 3]


def test_key_of_a_removed_item_never_moves_to_its_namesake():
	# a popup left open keeps the rows it was built with
	window_menu = lambda *ids: dm(0, SUB, [dm(1, {'label': '_Window', **SUB}, [dm(i, {'label': 'Untitled'}) for i in ids])])
	session, window, model, _ = changing_app(window_menu(2, 3))
	first, second = [n['key'] for n in find(json_tree(model), '_Window')['children']]
	install_dbusmenu_app(session, window_menu(3), window)
	emit_layout_updated(session)
	pump(0.5)
	assert [n['key'] for n in find(json_tree(model), '_Window')['children']] == [second]
	model.activate(first)
	model.appmenu.activate(first)
	assert click_events(session) == []
	model.activate(second)
	assert click_events(session) == [3]


def test_activate_sends_clicked_for_the_item_id(app):
	session, model = app
	key = find(json_tree(model), '_File', 'Recent', 'a.txt')['key']
	model.activate(key)
	clicked = [c for c in session.calls_to('Event') if c[4][1] == 'clicked']
	assert len(clicked) == 1
	assert (clicked[0][0], clicked[0][1], int(clicked[0][4][0])) == (DBUSMENU_BUS, DBUSMENU_PATH, 8)


def test_properties_update_signal(app):
	_, model = app
	model.appmenu.on_actions_changed([(4, {'toggle-state': 0}), (6, {'enabled': True})], [])
	tree = json_tree(model)
	assert find(tree, '_File', 'Word Wrap')['toggleState'] is False
	assert find(tree, '_File', 'Print')['enabled'] is True


def test_shortcut_to_accelerator():
	item = DbusAppMenuItem((2, {'label': 'x', 'shortcut': [['Control', 'Shift', 'n']]}))
	assert item.accel == '<Control><Shift>n'
	assert DbusAppMenuItem((2, {'label': 'x'})).accel == ''


def test_json_carries_the_shortcut(app):
	_, model = app
	tree = json_tree(model)
	assert find(tree, '_File', '_New').get('accel') == '<Control>n'
	assert find(tree, '_Help', 'About').get('accel') == '<Control><Shift>F1'
	assert 'accel' not in find(tree, '_File', 'Print')


def test_remove_listener_disconnects_every_signal(app):
	session, model = app
	dbusmenu_signals = [s for s in session.signals if s[2] == 'com.canonical.dbusmenu']
	assert {s[3].signal for s in dbusmenu_signals} == {'ItemsPropertiesUpdated', 'LayoutUpdated'}
	model.appmenu.remove_actions_listener()
	assert all(s[3].removed for s in dbusmenu_signals)


def changing_app(layout):
	session = FakeSession()
	window = FakeWindow({})
	install_dbusmenu_app(session, layout, window)
	changed = []
	model = MenuModel(session, window, lambda: changed.append(json_tree(model)))
	model._update_menus()
	return session, window, model, changed


def emit_layout_updated(session):
	session.emit(DBUSMENU_BUS, DBUSMENU_PATH, 'com.canonical.dbusmenu', 'LayoutUpdated', 8, 0)


def test_layout_update_reaches_on_changed():
	# An app that fills in its menubar after it registers must reach the panel
	session, window, model, changed = changing_app(dm(0, SUB, []))
	assert json_tree(model) == []
	install_dbusmenu_app(session, LAYOUT, window)
	emit_layout_updated(session)
	emit_layout_updated(session)
	assert changed == []
	pump(0.5)
	assert len(changed) == 1
	assert [n['label'] for n in changed[0]] == ['_File', '_Help']


def test_properties_update_reaches_on_changed():
	_, _, model, changed = changing_app(LAYOUT)
	model.appmenu.on_actions_changed([(4, {'toggle-state': 0}), (6, {'enabled': True})], [])
	assert len(changed) == 1
	assert find(changed[0], '_File', 'Print')['enabled'] is True


def test_removed_properties_restore_defaults_and_reach_on_changed():
	session, _, model, changed = changing_app(LAYOUT)
	session.emit(DBUSMENU_BUS, DBUSMENU_PATH, 'com.canonical.dbusmenu', 'ItemsPropertiesUpdated', [], [
		(2, ['shortcut']), (3, ['type']), (4, ['toggle-type', 'toggle-state']),
		(5, ['visible']), (6, ['enabled']), (12, ['label']),
	])
	assert len(changed) == 1
	tree = changed[0]
	assert find(tree, '_File', 'Hidden')['enabled'] is True
	assert find(tree, '_File', 'Print')['enabled'] is True
	wrap = find(tree, '_File', 'Word Wrap')
	assert (wrap['toggleType'], wrap['toggleState']) == ('', False)
	assert 'accel' not in find(tree, '_File', '_New')
	assert not any(node.get('separator') for node in find(tree, '_File')['children'])
	assert 'children' not in find(tree, '_Help')
	model.activate(wrap['key'])
	assert [(int(c[4][0]), c[4][1]) for c in session.calls_to('Event') if c[4][1] == 'clicked'] == [(4, 'clicked')]


def vanish(session, *members):
	"""The dbusmenu client has exited: these calls now fail."""
	def gone(*args):
		raise dbus.exceptions.DBusException('gone', name='org.freedesktop.DBus.Error.ServiceUnknown')
	for member in members:
		session.on(DBUSMENU_BUS, DBUSMENU_PATH, 'com.canonical.dbusmenu', member, gone)


@pytest.mark.parametrize('member', ['GetLayout', 'Event'])
def test_vanished_client_leaves_an_empty_tree(member):
	session = FakeSession()
	window = FakeWindow({})
	install_dbusmenu_app(session, LAYOUT, window)
	vanish(session, member)
	model = MenuModel(session, window)
	model._update_menus()
	assert json_tree(model) == []
	assert list(model.actions) == []
	assert model.top_level_menus == []


def test_failed_refresh_does_not_stop_later_refreshes():
	session, window, model, changed = changing_app(LAYOUT)
	vanish(session, 'GetLayout')
	emit_layout_updated(session)
	pump(0.5)
	assert json_tree(model) == []
	assert model.appmenu._update_timer == 0
	assert len(changed) == 1
	install_dbusmenu_app(session, LAYOUT, window)
	emit_layout_updated(session)
	pump(0.5)
	assert [n['label'] for n in json_tree(model)] == ['_File', '_Help']


def test_activate_on_a_vanished_client_does_not_raise(app):
	session, model = app
	key = find(json_tree(model), '_File', 'Recent', 'a.txt')['key']
	vanish(session, 'Event', 'GetLayout')
	model.activate(key)


def test_malformed_layout_does_not_stop_the_window_switch():
	session = FakeSession()
	window = FakeWindow({})
	install_dbusmenu_app(session, LAYOUT, window)
	session.on(DBUSMENU_BUS, DBUSMENU_PATH, 'com.canonical.dbusmenu', 'GetLayout', lambda *args: None)
	model = MenuModel(session, window)
	model._update_menus()
	assert json_tree(model) == []


def test_every_call_to_the_app_has_a_timeout(app):
	# A frozen app must not hold the main loop for libdbus' 25 second default
	session, model = app
	refused = []

	def refuse_once(item_id, kind, *rest):
		if kind == 'clicked' and not refused:
			refused.append(item_id)
			raise dbus.exceptions.DBusException('rebuilding', name='org.freedesktop.DBus.Error.NoReply')
	session.on(DBUSMENU_BUS, DBUSMENU_PATH, 'com.canonical.dbusmenu', 'Event', refuse_once)
	model.activate(find(json_tree(model), '_File', 'Recent', 'a.txt')['key'])
	assert refused
	assert {c[3] for c in session.calls} >= {'GetMenuForWindow', 'GetLayout', 'AboutToShow', 'Event'}
	assert session.untimed_calls(CLIENT_TIMEOUT) == []


def click_events(session):
	return [int(c[4][0]) for c in session.calls_to('Event') if c[4][1] == 'clicked']


def file_layout(*items):
	return dm(0, SUB, [dm(1, {'label': '_File', **SUB}, items)])


@pytest.mark.parametrize('error', [
	dbus.exceptions.DBusException('slow', name='org.freedesktop.DBus.Error.NoReply'),
	dbus.exceptions.DBusException('slow', name='org.freedesktop.DBus.Error.Timeout'),
	dbus.exceptions.DBusException('slow', name='org.freedesktop.DBus.Error.TimedOut'),
	dbus.exceptions.DBusException('interrupted', name='org.example.OperationCancelled'),
	dbus.exceptions.DBusException('The call timed out', name='org.freedesktop.DBus.Error.Failed'),
	GLib.Error.new_literal(Gio.io_error_quark(), 'slow', Gio.IOErrorEnum.TIMED_OUT),
	GLib.Error.new_literal(Gio.io_error_quark(), 'interrupted', Gio.IOErrorEnum.CANCELLED),
], ids=['no-reply', 'timeout', 'timed-out', 'dbus-cancelled', 'wrapped-timeout', 'gio-timeout', 'gio-cancelled'])
def test_timed_out_click_is_not_sent_again(app, error):
	# the app may still run a click whose reply timed out so a resend toggles twice
	session, model = app
	ran = []

	def slow(item_id, kind, *rest):
		if kind == 'clicked':
			ran.append(int(item_id))
			if len(ran) == 1:
				install_dbusmenu_app(session, file_layout(dm(40, {'label': 'Word Wrap'})), model.window)
				raise error
	session.on(DBUSMENU_BUS, DBUSMENU_PATH, 'com.canonical.dbusmenu', 'Event', slow)
	before = len(session.calls)
	model.activate(find(json_tree(model), '_File', 'Word Wrap')['key'])
	assert ran == [4]
	assert click_events(session) == [4]
	assert [int(c[4][0]) for c in session.calls[before:] if c[3] == 'GetLayout'][0] == 0
	model.activate(find(json_tree(model), '_File', 'Word Wrap')['key'])
	assert click_events(session) == [4, 40]


@pytest.mark.parametrize(('items', 'expected_clicks'), [
	([dm(40, {'label': 'Word Wrap'})], [4, 40]),
	([dm(4, {'label': 'Word Wrap'})], [4]),
	([dm(4, {'label': 'Other'}), dm(40, {'label': 'Word Wrap'})], [4, 40]),
	([dm(40, {'label': 'Other'})], [4]),
	([dm(40, {'label': 'Word Wrap'}), dm(41, {'label': 'Word Wrap'})], [4]),
], ids=['new-id', 'same-id', 'reused-id', 'missing-item', 'ambiguous-path'])
def test_refused_click_checks_the_refreshed_layout(app, items, expected_clicks):
	session, model = app
	accepted = []

	def stale(item_id, kind, *rest):
		if kind == 'clicked':
			install_dbusmenu_app(session, file_layout(*items), model.window)
			session.on(DBUSMENU_BUS, DBUSMENU_PATH, 'com.canonical.dbusmenu', 'Event', accept)
			raise dbus.exceptions.DBusException('click failed', name='org.freedesktop.DBus.Error.Failed')

	def accept(item_id, kind, *rest):
		if kind == 'clicked':
			assert any(i == item_id and props['label'] == 'Word Wrap' for i, props, _ in items)
			accepted.append(int(item_id))

	session.on(DBUSMENU_BUS, DBUSMENU_PATH, 'com.canonical.dbusmenu', 'Event', stale)
	before = len(session.calls)
	model.activate(find(json_tree(model), '_File', 'Word Wrap')['key'])
	assert click_events(session) == expected_clicks
	assert accepted == expected_clicks[1:]
	assert session.calls[before + 1][3] == 'GetLayout'
	assert int(session.calls[before + 1][4][0]) == 0


def test_refused_click_uses_the_current_parent_label(app):
	session, model = app
	model.appmenu.on_actions_changed([(1, {'label': '_Actions'})], [])
	refreshed = dm(0, SUB, [
		dm(1, {'label': '_Actions', **SUB}, [dm(40, {'label': 'Word Wrap'})]),
		dm(11, {'label': '_File', **SUB}, [dm(41, {'label': 'Word Wrap'})]),
	])

	def stale(item_id, kind, *rest):
		if kind == 'clicked':
			install_dbusmenu_app(session, refreshed, model.window)
			raise dbus.exceptions.DBusException('unknown id', name='org.freedesktop.DBus.Error.InvalidArgs')

	session.on(DBUSMENU_BUS, DBUSMENU_PATH, 'com.canonical.dbusmenu', 'Event', stale)
	model.activate(find(json_tree(model), '_Actions', 'Word Wrap')['key'])
	assert click_events(session) == [4, 40]


def test_submenu_read_timeout_still_closes_the_submenu():
	session = FakeSession()
	window = FakeWindow({})
	install_dbusmenu_app(session, LAYOUT, window)
	serve = session.handlers[(DBUSMENU_BUS, DBUSMENU_PATH, 'com.canonical.dbusmenu', 'GetLayout')]

	def stall_on_file(parent, depth, props):
		if int(parent) == 1:
			raise dbus.exceptions.DBusException('stalled', name='org.freedesktop.DBus.Error.NoReply')
		return serve(parent, depth, props)
	session.on(DBUSMENU_BUS, DBUSMENU_PATH, 'com.canonical.dbusmenu', 'GetLayout', stall_on_file)
	model = MenuModel(session, window)
	model._update_menus()
	events = [(int(c[4][0]), str(c[4][1])) for c in session.calls_to('Event')]
	assert events.index((1, 'opened')) < events.index((1, 'closed'))
	assert json_tree(model) == []


# a native wayland window has no xid and qt does not register it
# so the menu bar is found through the process that owns the window

def install_process_menu(session, pid, layout, window, menubar_kids=('2',)):
	bus = ('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus')
	session.on(*bus, 'ListNames', lambda: dbus.Array([dbus.String('org.x'), dbus.String(':1.5'), dbus.String(DBUSMENU_BUS)]))
	session.on(*bus, 'GetConnectionUnixProcessID',
		lambda name: dbus.UInt32(pid if name == DBUSMENU_BUS else 999))

	intro = 'org.freedesktop.DBus.Introspectable'
	nodes = ''.join('<node name="%s"/>' % k for k in menubar_kids)
	session.on(DBUSMENU_BUS, '/MenuBar', intro, 'Introspect', lambda: '<node>%s</node>' % nodes)
	for kid in menubar_kids:
		session.on(DBUSMENU_BUS, '/MenuBar/' + kid, intro, 'Introspect',
			lambda: '<node><interface name="com.canonical.dbusmenu"/></node>')
		session.on(DBUSMENU_BUS, '/MenuBar/' + kid, 'com.canonical.dbusmenu', 'GetLayout',
			lambda parent, depth, props: (dbus.UInt32(1), _layout(layout, parent)))
	for member, handler in (('AboutToShow', lambda i: dbus.Boolean(False)), ('Event', lambda *a: None)):
		session.on(DBUSMENU_BUS, '/MenuBar/' + menubar_kids[0], 'com.canonical.dbusmenu', member, handler)


def _layout(layout, parent):
	from fakes import _find, _to_dbus
	return _to_dbus(_find(layout, int(parent)))


def test_menu_found_by_process_without_xid():
	from fakes import no_registrar
	session = FakeSession()
	window = FakeWindow({'_PID': '4242'}, xid=0)
	no_registrar(session)
	install_process_menu(session, 4242, LAYOUT, window)
	model = MenuModel(session, window)
	model._update_menus()
	assert model.top_level_menus == ['_File', '_Help']


def test_menu_bar_of_another_process_is_ignored():
	from fakes import no_registrar
	session = FakeSession()
	window = FakeWindow({'_PID': '1'}, xid=0)
	no_registrar(session)
	install_process_menu(session, 4242, LAYOUT, window)
	model = MenuModel(session, window)
	model._update_menus()
	assert model.top_level_menus == []


def test_no_pid_means_no_scan():
	from fakes import no_registrar
	session = FakeSession()
	window = FakeWindow({}, xid=0)
	no_registrar(session)
	install_process_menu(session, 4242, LAYOUT, window)
	MenuModel(session, window)._update_menus()
	assert not session.calls_to('ListNames')


def test_each_connection_is_asked_for_its_pid_once():
	from fakes import no_registrar
	session = FakeSession()
	no_registrar(session)
	install_process_menu(session, 4242, LAYOUT, None)
	for _ in range(3):
		MenuModel(session, FakeWindow({'_PID': '4242'}, xid=0))._update_menus()
	asked = [str(c[4][0]) for c in session.calls_to('GetConnectionUnixProcessID')]
	assert sorted(asked) == sorted([':1.5', DBUSMENU_BUS])


def test_silent_connection_is_asked_once():
	# qt keeps a connection that never answers introspection
	from fakes import no_registrar
	from globalmenu.menu_model import menu_model
	session = FakeSession()
	window = FakeWindow({'_PID': '4242'}, xid=0)
	no_registrar(session)
	install_process_menu(session, 4242, LAYOUT, window)
	silent = ':1.4'
	bus = ('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus')
	session.on(*bus, 'ListNames', lambda: dbus.Array([dbus.String(silent), dbus.String(DBUSMENU_BUS)]))
	session.on(*bus, 'GetConnectionUnixProcessID', lambda name: dbus.UInt32(4242))

	def no_reply():
		raise dbus.exceptions.DBusException('no reply', name='org.freedesktop.DBus.Error.NoReply')
	for path in ('/MenuBar', '/org/appmenu/gtk/window/menus/menubar'):
		session.on(silent, path, 'org.freedesktop.DBus.Introspectable', 'Introspect', no_reply)

	menu_model._silent_connections.pop(silent, None)
	try:
		for _ in range(2):
			model = MenuModel(session, window)
			model._update_menus()
			assert model.top_level_menus == ['_File', '_Help']
		asked = [c for c in session.calls_to('Introspect') if c[0] == silent]
		assert len(asked) == 1
		assert all(c[5].get('timeout') == menu_model.DISCOVERY_TIMEOUT for c in session.calls_to('Introspect'))
		# a busy app is asked again once the wait is over
		menu_model._silent_connections[silent] -= menu_model.SILENT_RETRY_SECONDS + 1
		MenuModel(session, window)._update_menus()
		assert len([c for c in session.calls_to('Introspect') if c[0] == silent]) > 1
	finally:
		menu_model._silent_connections.pop(silent, None)
