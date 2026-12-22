"""Linux Electron/IPC integration using only the W3C protocol and synthetic data."""
import base64
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import urllib.error
import urllib.request
import wave

from PIL import Image, ImageStat

from linux_ui import NativeUI
from linux_webdriver import request_value, invocation_value, check_renderer_sandbox, electron_options

platform = os.environ.get("XDG_SESSION_TYPE", "x11")
wayland = platform == "wayland"
BASE = "http://127.0.0.1:4445" if wayland else "http://127.0.0.1:4444"
results = []
session = None
ui = None


def request(method, route, body=None):
    return request_value(BASE, method, route, body)


def wait_for(fn, timeout=30, description="Condition"):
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
    raise AssertionError(f"{description} timed out" + (f": {last}" if last else ""))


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


def window(page, condition="true"):
    def find():
        for handle in command("GET", "/window/handles"):
            command("POST", "/window", {"handle": handle})
            if execute("return location.pathname") in page:
                return execute("return document.readyState==='complete' && !!window.microThings?.invoke && (" + condition + ")")
        return False
    wait_for(find, description=f"Window {', '.join(page)}")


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
        "goog:chromeOptions": electron_options(sys.argv[1], platform, os.environ.get("MICRO_DEVICE_SCALE", "1")),
    }}})
    session = value["sessionId"]
    command("POST", "/timeouts", {"script": 30000, "implicit": 0, "pageLoad": 30000})
    window(["/", "/index.html"])
    check_renderer_sandbox()
    main = command("GET", "/window")
    assert execute("return window.devicePixelRatio") == float(os.environ.get("MICRO_DEVICE_SCALE", "1")), "device scale ignored"
    assert execute("return typeof require === 'undefined' && typeof process === 'undefined'"), "Node leaked to renderer"
    def main_renders():
        png = base64.b64decode(command("GET", "/screenshot"))
        with Image.open(io.BytesIO(png)) as image:
            assert max(ImageStat.Stat(image.convert("RGB")).stddev) > 2, "Blank hub renderer"
        assert execute("return document.querySelectorAll('button').length > 0"), "Missing hub actions"

    check("Electron renders the hub", main_renders)
    if wayland:
        check("Wayland synthetic settings", lambda: expect(
            invoke("load_settings")["providers"][0]["id"] == "synthetic-ci", "wrong profile"))
        check("Wayland IPC denial", lambda: invoke("micromeet_list_meetings", denied=True))
        sys.exit(0)

    ui = NativeUI(command, execute, window, results)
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
    def chat_interaction():
        window(["/chat.html"])
        wait_for(lambda: execute("return document.querySelector('#model-select')?.options.length > 1"))
        ui.fill("#user-message", "Синтетический вопрос без API-ключа")
        ui.click("#send-message")
        wait_for(lambda: execute(
            "return document.querySelector('#messages')?.textContent.includes('Не удалось получить ответ')"))
    check("Chat accepts and sends input and reports the missing credential", chat_interaction)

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

    def from_hub(action):
        command("POST", "/window", {"handle": main})
        action()

    check("restore shortcut", lambda: from_hub(lambda: invoke("set_quick_chat_shortcut", {"shortcut": "ctrl+space"})))
    check("launch meeting window", lambda: from_hub(lambda: invoke("open_micro_meet")))
    def meeting_query():
        window(["/micromeet.html"])
        expect(invoke("micromeet_list_meetings") == [] and
               invoke("micromeet_search", {"query": "' OR 1=1 --"}) == [], "unexpected meeting data")
    check("synthetic meeting database and query", meeting_query)

    def synthetic_audio():
        window(["/micromeet.html"])
        meeting = invoke("micromeet_start_recording")
        try:
            assert invoke("micromeet_recording_status")["recording"]
            window(["/micromeet-recorder.html"])
            wait_for(lambda: execute("return document.querySelector('#micro-meet-recorder')?.dataset.state === 'recording'"))
            ui.click('#mm-rw-pause')
            wait_for(lambda: invoke("micromeet_recording_status")["paused"])
            ui.click('#mm-rw-pause')
            wait_for(lambda: not invoke("micromeet_recording_status")["paused"])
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
    check("Meeting records, pauses, resumes and plays virtual PulseAudio tracks", synthetic_audio)

    def snap_clipboard():
        shortcut = "ctrl+alt+shift+f11"
        def bind_snap():
            assert invoke("load_settings")["apps"]["microSnap"] is True
            assert invoke("set_micro_snap_shortcut", {"shortcut": shortcut}) == shortcut
        from_hub(bind_snap)
        subprocess.run(["xclip", "-selection", "clipboard", "-i"], input=b"before-capture", check=True, timeout=5)
        subprocess.run(["xdotool", "key", "--clearmodifiers", "ctrl+alt+shift+F11"], check=True)
        window(["/micro-snap.html"])
        wait_for(lambda: execute("return document.querySelector('#selection-region')?.hidden === false"),
                 description="Snap preview decoded")
        # The hotkey above is a native X11 action. Send Enter to the editor
        # surface through WebDriver so it cannot land in another window.
        root = ui.element("#snap-root")
        execute("""window.addEventListener('keydown', event => {
            if (event.key === 'Enter') window.__ciSnapEnter = event.target.id;
        }, {capture:true, once:true})""")
        command("POST", f"/element/{root}/value", {"text": "\ue007"})
        try:
            wait_for(lambda: execute("return document.querySelector('#snap-root').style.visibility === 'hidden'"),
                     timeout=8, description="Snap finished copying")
        except AssertionError as error:
            state = execute("""return {
              enterTarget: window.__ciSnapEnter ?? null,
              activeElement: document.activeElement?.id,
              copyError: document.querySelector('#snap-error').textContent
            }""")
            raise AssertionError(f"{error}: {state}") from error

        def clipboard_png():
            result = subprocess.run(
                ["xclip", "-selection", "clipboard", "-t", "image/png", "-o"], capture_output=True, timeout=3)
            if result.returncode == 0 and result.stdout.startswith(b"\x89PNG\r\n\x1a\n"):
                return result.stdout

        png = wait_for(clipboard_png, description="PNG copied to the clipboard")
        with Image.open(io.BytesIO(png)) as image:
            assert image.size == (96, 72), f"Unexpected screenshot dimensions {image.size}"
            assert image.convert("RGB").getpixel((48, 36)) == (18, 52, 86), "Wrong screenshot pixels"
    check("Snap captures from the synthetic GNOME service and copies PNG pixels", snap_clipboard)
except Exception as error:
    results.append({"name": "integration setup", "status": "failed", "error": str(error)})
    print(f"FAIL setup: {error}", flush=True)
finally:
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
