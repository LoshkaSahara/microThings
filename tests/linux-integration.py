"""Linux Electron/IPC integration using only the W3C protocol and synthetic data."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import urllib.error
import urllib.request
import wave

from linux_ui import NativeUI
from linux_webdriver import request_value, invocation_value, check_renderer_sandbox

platform = os.environ.get("XDG_SESSION_TYPE", "x11")
wayland = platform == "wayland"
BASE = "http://127.0.0.1:4445" if wayland else "http://127.0.0.1:4444"
results = []
session = None
ui = None


def request(method, route, body=None):
    return request_value(BASE, method, route, body)


def wait_for(fn, timeout=30):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            value = fn()
            if value:
                return value
        except (OSError, RuntimeError, urllib.error.HTTPError) as error:
            last = error
        time.sleep(0.2)
    raise AssertionError(f"Condition timed out: {last}")


def command(method, route, body=None):
    return request(method, f"/session/{session}{route}", body)


def execute(script, args=None):
    return command("POST", "/execute/sync", {"script": script, "args": args or []})


def invoke(name, args=None, denied=False):
    value = command("POST", "/execute/async", {
        "script": """const done=arguments[arguments.length-1];
        window.microThings.invoke(arguments[0],arguments[1]).then(
          value=>done({ok:true,value}),error=>done({ok:false,error:String(error)}));""",
        "args": [name, args or {}],
    })
    return invocation_value(value, denied)


def window(page):
    def find():
        for handle in command("GET", "/window/handles"):
            command("POST", "/window", {"handle": handle})
            if execute("return location.pathname") in page:
                return execute("return document.readyState==='complete' && !!window.microThings?.invoke")
        return False
    wait_for(find)


def check(name, run):
    try:
        run()
        results.append({"name": name, "status": "passed"})
        print(f"PASS {name}", flush=True)
    except Exception as error:  # Record all failures; the harness still exits nonzero.
        results.append({"name": name, "status": "failed", "error": str(error)})
        print(f"FAIL {name}: {error}", flush=True)


def expect(condition, message):
    assert condition, message


try:
    wait_for(lambda: request("GET", "/status"))
    value = request("POST", "/session", {"capabilities": {"alwaysMatch": {
        "goog:chromeOptions": {
            "binary": str(Path(sys.argv[1]).resolve()),
            "args": ["--enable-logging=stderr", "--ozone-platform=" + platform,
                     "--force-device-scale-factor=" + os.environ.get("MICRO_DEVICE_SCALE", "1")],
            "excludeSwitches": ["disable-popup-blocking"],
        }}}})
    session = value["sessionId"]
    command("POST", "/timeouts", {"script": 30000, "implicit": 0, "pageLoad": 30000})
    window(["/", "/index.html"])
    check_renderer_sandbox()
    main = command("GET", "/window")
    assert execute("return window.devicePixelRatio") == float(os.environ.get("MICRO_DEVICE_SCALE", "1")), "device scale ignored"
    assert execute("return typeof require === 'undefined' && typeof process === 'undefined'"), "Node leaked to renderer"
    if wayland:
        # No X11 server in this session. A complete application window,
        # non-flat screenshot and backend read all require a working stack.
        smoke = NativeUI(command, execute, window, results, Path("test-results/linux-wayland"), desktop=False)
        for theme in ["light", "dark"]:
            smoke.theme(theme)
            smoke.current = "hub-" + theme
            smoke.audit([".settings-menu", ".setting-group-head"])
            smoke.capture()
            from PIL import Image, ImageStat
            with Image.open(smoke.output / (smoke.current + ".png")) as frame:
                assert max(ImageStat.Stat(frame.convert("RGB")).stddev) > 2, "Blank Wayland renderer"
        assert invoke("load_settings")["providers"][0]["id"] == "synthetic-ci"
        invoke("micromeet_list_meetings", denied=True)
        results.append({"name": "Native Wayland Electron hub, themes and IPC", "status": "passed"})
        sys.exit(0)
    ui = NativeUI(command, execute, window, results)

    check("native hub display-state matrix", ui.hub)
    command("POST", "/window", {"handle": main})

    check("Electron renders main UI", lambda: expect(
        execute("return document.body.innerText.length > 100 && document.querySelectorAll('button').length > 0"), "UI is empty"))
    check("settings use isolated synthetic profile", lambda: expect(
        invoke("load_settings")["providers"][0]["id"] == "synthetic-ci", "wrong profile"))
    check("main cannot read meeting data", lambda: invoke("micromeet_list_meetings", denied=True))

    def disabled_capture():
        value = command("POST", "/execute/async", {
            "script": "const done=arguments[0]; window.microThings.invoke('open_capture_selection').then(()=>done('unexpected success'),e=>done(String(e)))", "args": []})
        assert "отключён" in value, value
    check("Linux recording remains explicitly unavailable", disabled_capture)
    check("Linux device enumeration preserves default-only contract", lambda: expect(
        invoke("list_audio_devices") == {"capture": [], "render": [], "default_capture": "", "default_render": ""}, "changed device contract"))

    def shortcut():
        invoke("set_quick_chat_shortcut", {"shortcut": "ctrl+alt+shift+f11"})
        subprocess.run(["xdotool", "key", "--clearmodifiers", "ctrl+alt+shift+F11"], check=True)
        window(["/chat.html"])
    check("X11 global shortcut opens chat", shortcut)
    check("native chat display-state matrix", ui.chat)

    def chat_scope():
        window(["/chat.html"])
        invoke("micromeet_list_meetings", denied=True)
        invoke("create_export_session", denied=True)
        invoke("store_provider_api_key", denied=True)
        assert "microMeet" not in invoke("load_settings")
    check("chat IPC and settings isolation", chat_scope)

    def clipboard_boundary():
        window(["/chat.html"])
        value = command("POST", "/execute/async", {
            "script": "const done=arguments[0]; window.microThings.invoke('clipboard_write',{text:'synthetic'}).then(()=>done(false),()=>done(true))", "args": []})
        assert value is True, "frontend unexpectedly has clipboard write permission"
        subprocess.run(["xclip", "-selection", "clipboard"], input=b"synthetic-ci-clipboard", check=True)
        assert subprocess.check_output(["xclip", "-selection", "clipboard", "-o"]) == b"synthetic-ci-clipboard"
    check("X11 clipboard infrastructure and denied frontend access", clipboard_boundary)

    command("POST", "/window", {"handle": main})
    invoke("set_quick_chat_shortcut", {"shortcut": "ctrl+space"})
    invoke("open_micro_meet")
    window(["/micromeet.html"])
    check("native meeting empty display states", ui.meetings)
    check("native Record editor empty display states", lambda: ui.record(invoke))
    window(["/micromeet.html"])
    check("synthetic meeting database and query", lambda: expect(
        invoke("micromeet_list_meetings") == [] and invoke("micromeet_search", {"query": "' OR 1=1 --"}) == [], "unexpected meeting data"))

    def synthetic_audio():
        meeting = invoke("micromeet_start_recording")
        try:
            assert invoke("micromeet_recording_status")["recording"]
            ui.recorder(recording_theme, 'recording')
            ui.click('#mm-rw-pause')
            wait_for(lambda: invoke("micromeet_recording_status")["paused"])
            ui.recorder(recording_theme, 'paused')
            ui.click('#mm-rw-pause')
            wait_for(lambda: not invoke("micromeet_recording_status")["paused"])
            ui.recorder(recording_theme, 'recording', phase='resumed')
            time.sleep(2)  # Deliberate sample duration, not a readiness wait.
        finally:
            ui.stop_recording(invoke)
        assert invoke("micromeet_recording_status")["recording"] is False
        data = Path(os.environ["XDG_DATA_HOME"]) / "com.utilityhub.desktop" / "micromeet" / meeting["id"]
        for name in ["track_me.wav", "track_them.wav"]:
            file = wait_for(lambda: next(iter(data.rglob(name)), None))
            wait_for(lambda: file.stat().st_size > 44)
            with wave.open(str(file), "rb") as wav:
                assert (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) == (16000, 1, 2)
                assert wav.getnframes() > 0
        ui.audio_metadata(meeting['id'])
    for recording_theme in ['light', 'dark']:
        ui.theme(recording_theme)
        window(['/micromeet.html'])
        check(f"PulseAudio virtual capture/WAV and recorder UI ({recording_theme})", synthetic_audio)
    check("native populated meeting display states", ui.populated_meetings)
    check("native chat missing-credential display states", lambda: ui.chat_error(invoke))
except Exception as error:
    results.append({"name": "integration setup", "status": "failed", "error": str(error)})
    print(f"FAIL setup: {error}", flush=True)
finally:
    if ui:
        ui.finish()
    if session:
        try:
            command("DELETE", "")
        except Exception as error:
            results.append({"name": "session shutdown", "status": "failed", "error": str(error)})
    Path("test-results/linux-wayland.json" if wayland else "test-results/linux-integration.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    passed = sum(r["status"] == "passed" for r in results)
    failed = sum(r["status"] == "failed" for r in results)
    print(f"Linux integration: {passed} passed, {failed} failed", flush=True)
    sys.exit(1 if failed else 0)
