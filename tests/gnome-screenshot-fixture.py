"""A synthetic GNOME screenshot service for the private Debian test session."""
from pathlib import Path

from gi.repository import Gio, GLib
from PIL import Image

NAME = "org.gnome.Shell"
PATH = "/org/gnome/Shell/Screenshot"
BOUNDS = (16, 24, 96, 72)
NODE = Gio.DBusNodeInfo.new_for_xml("""
<node>
  <interface name="org.gnome.Shell.Screenshot">
    <method name="SelectArea">
      <arg type="i" direction="out"/><arg type="i" direction="out"/>
      <arg type="i" direction="out"/><arg type="i" direction="out"/>
    </method>
    <method name="ScreenshotArea">
      <arg type="i" direction="in"/><arg type="i" direction="in"/>
      <arg type="i" direction="in"/><arg type="i" direction="in"/>
      <arg type="b" direction="in"/><arg type="s" direction="in"/>
      <arg type="b" direction="out"/><arg type="s" direction="out"/>
    </method>
  </interface>
</node>
""")


def screenshot_call(_bus, _sender, _path, _interface, method, parameters, reply):
    print(method, flush=True)
    if method == "SelectArea":
        reply.return_value(GLib.Variant("(iiii)", BOUNDS))
        return
    x, y, width, height, flash, filename = parameters.unpack()
    output = Path(filename)
    if (x, y, width, height) != BOUNDS or flash or output.name != "capture.png":
        reply.return_dbus_error("org.gnome.Shell.Screenshot.InvalidArguments", "Unexpected screenshot request")
        return
    try:
        Image.new("RGB", (width, height), (18, 52, 86)).save(output)
    except OSError as error:
        reply.return_dbus_error("org.gnome.Shell.Screenshot.Failed", str(error))
        return
    reply.return_value(GLib.Variant("(bs)", (True, filename)))


bus = Gio.bus_get_sync(Gio.BusType.SESSION)
bus.register_object(PATH, NODE.interfaces[0], screenshot_call, None, None)
loop = GLib.MainLoop()


def name_lost(*_args):
    loop.quit()


owner = Gio.bus_own_name_on_connection(bus, NAME, Gio.BusNameOwnerFlags.DO_NOT_QUEUE, None, name_lost)
loop.run()
Gio.bus_unown_name(owner)
