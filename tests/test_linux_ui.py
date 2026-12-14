"""Harness regressions; pixel readiness uses Pillow, without a Linux desktop."""
import base64
import json
from pathlib import Path
import tempfile
import io
import os
import urllib.error
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from linux_ui import NativeUI
from linux_webdriver import (check_renderer_sandbox, electron_options, invocation_value,
                             renderer_sandboxed, request_value)


class HarnessTests(unittest.TestCase):
    def test_renderer_discovery_requires_a_live_sandboxed_process(self):
        with tempfile.TemporaryDirectory() as directory:
            proc = Path(directory)
            (proc / 'self').mkdir()
            (proc / 'self/status').write_text('NSpid: 23\nSeccomp_filters: 1\n')
            child = proc / '45'
            child.mkdir()
            cmdline = child / 'cmdline'
            status = child / 'status'
            isolated = 'NSpid: 45 2\nNoNewPrivs: 1\nSeccomp: 2\nSeccomp_filters: 2\n'
            status.write_text(isolated)
            for args in (b'microthings\0--type=renderer\0--lang=en\0',
                         b'microthings --type=renderer --lang=en\0\0'):
                with self.subTest(args=args):
                    cmdline.write_bytes(args)
                    check_renderer_sandbox(proc)

            for args in (b'', b'microthings --type=renderer-helper\0',
                         b'microthings\0--note=see --type=renderer here\0'):
                with self.subTest(args=args):
                    cmdline.write_bytes(args)
                    with self.assertRaisesRegex(AssertionError, 'No running'):
                        check_renderer_sandbox(proc)

            cmdline.write_bytes(b'microthings --type=renderer\0')
            status.unlink()
            with self.assertRaisesRegex(AssertionError, 'No running'):
                check_renderer_sandbox(proc)
            status.write_text(isolated.replace('NoNewPrivs: 1', 'NoNewPrivs: 0'))
            with self.assertRaisesRegex(AssertionError, 'lacks PID isolation'):
                check_renderer_sandbox(proc)

    def test_sandbox_needs_a_nested_pid_namespace_and_a_renderer_filter(self):
        baseline = {'NSpid': '23', 'Seccomp_filters': '1'}
        renderer = {'NSpid': '45 2', 'NoNewPrivs': '1', 'Seccomp': '2', 'Seccomp_filters': '2'}
        self.assertTrue(renderer_sandboxed(renderer, baseline))
        for field, value in [('NSpid', '45'), ('Seccomp_filters', '1'),
                             ('NoNewPrivs', '0'), ('Seccomp', '0')]:
            with self.subTest(field=field):
                self.assertFalse(renderer_sandboxed({**renderer, field: value}, baseline))

    def test_electron_uses_a_pipe_in_both_display_sessions(self):
        for platform in ['x11', 'wayland']:
            args = electron_options('/usr/bin/microthings', platform, '1.5')['args']
            self.assertEqual(args.count('--remote-debugging-pipe'), 1)
            self.assertFalse(any('remote-debugging-port' in arg or 'user-data-dir' in arg for arg in args))
            self.assertIn('--ozone-platform=' + platform, args)
            self.assertIn('--force-device-scale-factor=1.5', args)

    def test_x11_converts_viewport_to_physical_pixels_once(self):
        for ratio in [1, 1.5, 2]:
            def execute(script, args=None):
                if script == 'return window.devicePixelRatio || 1':
                    return ratio
                if script == 'return location.pathname':
                    return '/chat.html'
                return {'width': 620, 'height': 380}
            bounds = {'x': 10, 'y': 10, 'width': 620, 'height': 380}
            physical = {k: round(v * ratio) for k, v in bounds.items()}
            geometry = '\n'.join(f'{k.upper()}={v}' for k, v in physical.items())
            with patch.dict(os.environ, {'MICRO_DEVICE_SCALE': str(ratio)}):
                ui, _ = self.harness(command=lambda *args: self.fail('Electron has no WebDriver window rect'), execute=execute)
            ui.settle = lambda: None
            with patch('linux_ui.subprocess.check_output', side_effect=['42\n', geometry, geometry]), \
                    patch('linux_ui.subprocess.run') as run:
                ui.size(620, 380)
                self.assertEqual(ui.desktop_rect(), physical)
            run.assert_called_once_with(['xdotool', 'windowsize', '42', str(physical['width']), str(physical['height']),
                                         'windowmove', '42', str(physical['x']), str(physical['y']), 'windowraise', '42'],
                                        check=True, timeout=10)
            self.assertEqual(ui.geometries[-1]['viewport'], {'width': 620, 'height': 380})

    def test_fixed_recorder_uses_native_bounds_at_fractional_scale(self):
        viewport = {'width': 372, 'height': 76}
        def execute(script):
            if 'devicePixelRatio' in script:
                return 1.5
            if 'location.pathname' in script:
                return '/micromeet-recorder.html'
            return viewport

        ui, _ = self.harness(execute=execute)
        ui.settle = lambda: None
        bounds = {'x': 3021, 'y': 24, 'width': 557, 'height': 114}
        ui.desktop_rect = lambda: dict(bounds)
        with patch('linux_ui.subprocess.check_output', return_value='42\n'), \
                patch('linux_ui.subprocess.run') as run:
            for native in (557, 558):
                bounds['width'] = native
                ui.size(370, 76, right_aligned=True)
                self.assertNotIn('windowsize', run.call_args.args[0])
                self.assertEqual(ui.geometries[-1]['native'], bounds)
            for native, css in [(557, 380), (558, 371), (559, 372), (600, 400), (600, 370)]:
                bounds['width'] = native
                viewport['width'] = css
                with self.subTest(native=native, css=css), \
                        patch('linux_ui.time.monotonic', side_effect=[0, 0, 11]), \
                        patch('linux_ui.time.sleep'), \
                        self.assertRaisesRegex(AssertionError, 'Recorder geometry'):
                    ui.size(370, 76, right_aligned=True)
                self.assertEqual(ui.geometries[-1]['native']['width'], native)

    def test_ambiguous_x11_window_is_never_resized(self):
        ui, _ = self.harness(execute=lambda script: 1 if 'devicePixelRatio' in script else '/index.html')
        with patch('linux_ui.subprocess.check_output', return_value='123\n456\n'), \
                patch('linux_ui.subprocess.run') as run, self.assertRaisesRegex(AssertionError, 'visible window'):
            ui.size(1200, 650)
        run.assert_not_called()

    def test_meeting_search_reset_requires_unfiltered_list_after_native_deletion(self):
        calls = []
        ui, _ = self.harness(command=lambda *args: calls.append(args))
        ui.element = lambda selector: 'search'
        observations = iter([False, True])
        ui.execute = lambda script: next(observations)
        with patch('linux_ui.time.sleep') as sleep:
            ui.reset_meeting_search()
        self.assertEqual(calls, [('POST', '/element/search/value', {'text': '\ue009a\ue000\ue003'})])
        sleep.assert_called_once()
        ui.execute = lambda script: False
        with patch('linux_ui.time.monotonic', side_effect=[0, 11]), \
                self.assertRaisesRegex(AssertionError, 'search reset'):
            ui.reset_meeting_search()

    def test_model_menu_is_not_reopened_after_scroll_already_closed_it(self):
        for opened in [False, True]:
            clicks = []
            ui, _ = self.harness()
            ui.click = clicks.append
            states = iter([opened, True])
            ui.execute = lambda script: next(states)
            ui.close_meeting_models()
            self.assertEqual(clicks, ['.mm-list-head h2'] if opened else [])

    def test_audio_metadata_rejects_tracks_from_another_meeting(self):
        ui, _ = self.harness(execute=lambda *args: False)
        ui.click = lambda selector: None
        with patch('linux_ui.time.monotonic', side_effect=[0, 0, 11]), patch('linux_ui.time.sleep'), \
                self.assertRaisesRegex(AssertionError, 'two tracks'):
            ui.audio_metadata('test-meeting')

    def test_audio_metadata_requires_both_tracks_and_rejects_media_errors(self):
        ui, _ = self.harness(execute=lambda *args: [{'metadata': True, 'error': 0}] * 2)
        ui.audio_metadata()
        ui.execute = lambda *args: [{'metadata': False, 'error': 4}, {'metadata': True, 'error': 0}]
        with self.assertRaisesRegex(AssertionError, 'WAV metadata'):
            ui.audio_metadata()

    def test_recorder_desktop_waits_for_first_paint_but_persistent_absence_fails(self):
        from PIL import Image
        ui, _ = self.harness(execute=lambda *args: '/micromeet-recorder.html')
        ui.desktop_rect = lambda: {'x': 10, 'y': 10, 'width': 370, 'height': 76}
        ui.current = 'recorder-first-paint'
        frames = [False, True]
        def capture(*args, **kwargs):
            visible = frames.pop(0) if len(frames) > 1 else frames[0]
            frame = Image.new('RGB', (500, 300), (137, 180, 250))
            if visible:
                frame.putpixel((195, 48), (36, 36, 54))
            frame.save(ui.output / f'{ui.current}-desktop.png')
        with patch('linux_ui.subprocess.run', side_effect=capture) as native, patch('linux_ui.time.sleep'):
            ui.capture_desktop()
        self.assertEqual(native.call_count, 2)
        frames[:] = [False]
        with patch('linux_ui.subprocess.run', side_effect=capture), patch('linux_ui.time.monotonic', side_effect=[0, 0, 4]), patch('linux_ui.time.sleep'):
            with self.assertRaisesRegex(AssertionError, 'Recorder desktop paint'):
                ui.capture_desktop()

    def test_scaled_buttons_use_native_enter_but_scale_one_keeps_pointer(self):
        for scale, expected in [('1', '/click'), ('1.5', '/value'), ('2', '/value')]:
            calls = []
            def command(method, route, body=None):
                calls.append((method, route, body))
                return {'element-6066-11e4-a52e-4f735466cecf': 'synthetic-button'}
            with self.subTest(scale=scale), patch.dict(os.environ, {'MICRO_DEVICE_SCALE': scale}):
                ui, _ = self.harness(command=command, execute=lambda *args: 'BUTTON')
                ui.settle = lambda: None
                ui.click('#button')
                activations = [call for call in calls if call[1].endswith(('/click', '/value'))]
                self.assertEqual(len(activations), 1)
                self.assertEqual(activations[0][1], '/element/synthetic-button' + expected)
                if expected == '/value':
                    self.assertEqual(activations[0][2], {'text': '\ue007'})

    def test_recording_stop_uses_surviving_meeting_context(self):
        ui, _ = self.harness()
        active = ['recorder']
        calls = []
        def select_window(pages):
            self.assertEqual(pages, ['/micromeet.html'])
            active[0] = 'meeting'
            calls.append('select-meeting')
        def invoke(name):
            self.assertEqual(active[0], 'meeting', 'recorder would disappear before the async callback')
            self.assertEqual(name, 'micromeet_stop_recording')
            calls.append('stop')
        ui.window = select_window
        ui.stop_recording(invoke)
        self.assertEqual(calls, ['select-meeting', 'stop', 'select-meeting'])

    def test_application_refusal_is_a_value_not_a_driver_error(self):
        value = {'ok': False, 'error': 'Операция недоступна из этого окна'}
        response = io.BytesIO(json.dumps({'value': value}).encode())
        with patch('linux_webdriver.urllib.request.urlopen', return_value=response):
            returned = request_value('http://127.0.0.1:4444', 'POST', '/session/test/execute/async', {})
        self.assertEqual(returned, value)
        self.assertIsNone(invocation_value(returned, denied=True))
        with self.assertRaises(AssertionError):
            invocation_value(returned)
        with self.assertRaises(AssertionError):
            invocation_value({'ok': True, 'value': []}, denied=True)

    def test_driver_http_error_retains_route_and_protocol_details(self):
        for status in [400, 500]:
            with self.subTest(status=status):
                error = urllib.error.HTTPError('http://127.0.0.1:4444', status, 'Driver failure', {},
                                              io.BytesIO(json.dumps({'value': {'error': 'invalid argument', 'message': 'text must not be empty'}}).encode()))
                with patch('linux_webdriver.urllib.request.urlopen', side_effect=error):
                    with self.assertRaisesRegex(RuntimeError, rf'POST /session/test/element/id/value.*{status}.*invalid argument.*text must not be empty'):
                        request_value('http://127.0.0.1:4444', 'POST', '/session/test/element/id/value', {'text': ''})

    def test_synthetic_profile_enables_editor_without_real_provider_credentials(self):
        shell = (Path(__file__).resolve().parent.parent / 'scripts/ci/linux-integration.sh').read_text(encoding='utf-8')
        profile = json.loads(shell.split("<<'JSON'\n", 1)[1].split('\nJSON', 1)[0])
        self.assertIs(profile['apps']['microRecord'], True)
        self.assertEqual(profile['providers'][0]['baseUrl'], 'https://example.invalid')
        self.assertNotIn('apiKey', profile['providers'][0])
        self.assertEqual(profile['microMeet']['providers'], [])

    def test_fill_empty_only_clears_and_nonempty_uses_native_typing(self):
        calls = []
        def command(method, route, body=None):
            calls.append((method, route, body))
            return {'element-6066-11e4-a52e-4f735466cecf': 'synthetic-field'}
        ui, _ = self.harness(command=command)
        ui.click = lambda selector: None
        ui.settle = lambda: None
        ui.fill('#field', '')
        self.assertTrue(any(route.endswith('/clear') for _, route, _ in calls))
        self.assertFalse(any(route.endswith('/value') for _, route, _ in calls))
        calls.clear()
        ui.fill('#field', 'Synthetic text')
        self.assertIn(('POST', '/element/synthetic-field/value', {'text': 'Synthetic text'}), calls)

    def harness(self, command=None, execute=None):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        results = []
        ui = NativeUI(command or (lambda *args: base64.b64encode(b'\x89PNG\r\n\x1a\nfixture').decode()),
                      execute or (lambda *args: {"issues": []}), lambda *args: None,
                      results, Path(directory.name), desktop=False)
        return ui, results

    def test_failed_viewport_does_not_cancel_next_size_or_theme(self):
        ui, results = self.harness()
        sizes = []
        ui.theme = lambda theme: None
        ui.monitor = lambda: None
        def fail_size(width, height):
            sizes.append(width)
            raise AssertionError('fixture resize')
        ui.size = fail_size
        ui.hub()
        self.assertEqual(sizes, [1200, 1400, 1600] * 2)
        self.assertEqual([r['status'] for r in results], ['failed'] * 6)

    def test_failed_assertion_still_collects_screenshot_and_failed_result(self):
        ui, results = self.harness(execute=lambda *args: {"issues": ["hidden #primary"]})
        ui.case('hidden-control', lambda: ui.audit(['#primary']))
        self.assertEqual(results[0]['status'], 'failed')
        self.assertIn('hidden', results[0]['error'])
        self.assertTrue((ui.output / 'hidden-control.png').exists())
        self.assertTrue((ui.output / 'hidden-control-audit.json').exists())

    def test_screenshot_failure_is_failure(self):
        def broken(*args):
            raise RuntimeError('driver disconnected')
        ui, results = self.harness(command=broken)
        ui.case('screenshot', lambda: None)
        self.assertEqual(results[0]['status'], 'failed')
        self.assertIn('driver disconnected', results[0]['error'])

    def test_corrupt_png_is_failure(self):
        ui, results = self.harness(command=lambda *args: base64.b64encode(b'not png').decode())
        ui.case('corrupt', lambda: None)
        self.assertEqual(results[0]['status'], 'failed')

    def desktop_capture(self, frames):
        """Use actual PNG pixels; no native desktop or scrot process is needed."""
        from PIL import Image
        import io
        encoded = []
        for visible in frames:
            image = Image.new('RGB', (32, 32), 'white')
            if visible:
                image.putpixel((16, 16), (0, 0, 0))
            buffer = io.BytesIO()
            image.save(buffer, format='PNG')
            encoded.append(base64.b64encode(buffer.getvalue()).decode())
        calls = []
        def command(*args):
            calls.append(args)
            return encoded[min(len(calls) - 1, len(encoded) - 1)]
        ui, results = self.harness(command=command)
        ui.desktop = True
        ui.settle = lambda: None
        ui.capture_scroll_states = lambda: None
        return ui, results, calls

    def test_initial_blank_frame_waits_for_visible_pixels(self):
        ui, results, calls = self.desktop_capture([False, True])
        with patch('linux_ui.subprocess.run') as desktop, patch('linux_ui.time.sleep'):
            ui.case('first-frame', lambda: None)
        self.assertEqual(results[0]['status'], 'passed')
        self.assertEqual(len(calls), 2)
        desktop.assert_called_once()

    def test_persistent_blank_fails_with_desktop_evidence_attempt(self):
        ui, results, calls = self.desktop_capture([False])
        with patch('linux_ui.subprocess.run') as desktop, \
                patch('linux_ui.time.monotonic', side_effect=[0, 0, 4]), \
                patch('linux_ui.time.sleep'):
            ui.case('blank', lambda: None)
        self.assertEqual(results[0]['status'], 'failed')
        self.assertIn('Blank/flat', results[0]['error'])
        self.assertLessEqual(len(calls), 2)
        self.assertTrue((ui.output / 'blank.png').exists())
        desktop.assert_called_once()

    def test_driver_error_still_attempts_desktop_without_retry(self):
        ui, results = self.harness(command=lambda *args: (_ for _ in ()).throw(RuntimeError('driver disconnected')))
        ui.desktop = True
        with patch('linux_ui.subprocess.run') as desktop:
            ui.case('driver', lambda: None)
        self.assertIn('driver disconnected', results[0]['error'])
        desktop.assert_called_once()

    def test_corrupt_capture_still_attempts_desktop_without_retry(self):
        ui, results = self.harness(command=lambda *args: base64.b64encode(b'not png').decode())
        ui.desktop = True
        with patch('linux_ui.subprocess.run') as desktop:
            ui.case('invalid', lambda: None)
        self.assertIn('Invalid PNG', results[0]['error'])
        desktop.assert_called_once()

    def test_desktop_failure_is_blocking_and_retains_webview_error(self):
        ui, results, _ = self.desktop_capture([False])
        with patch('linux_ui.subprocess.run', side_effect=RuntimeError('desktop unavailable')), \
                patch('linux_ui.time.monotonic', side_effect=[0, 4]):
            ui.case('both', lambda: None)
        self.assertEqual(results[0]['status'], 'failed')
        self.assertIn('Blank/flat', results[0]['error'])
        self.assertIn('desktop unavailable', results[0]['error'])

    def test_success_and_coverage_report(self):
        ui, results = self.harness()
        ui.case('visible-control', lambda: ui.audit(['#primary']))
        ui.finish()
        self.assertEqual(results[0]['status'], 'passed')
        evidence = json.loads((ui.output / 'coverage.json').read_text(encoding='utf-8'))
        self.assertEqual(evidence['checks'][0]['name'], 'UI visible-control')
        self.assertTrue(evidence['limitations'])

    def test_transparency_checks_pixels_and_rejects_black_corners(self):
        ui, _ = self.harness()
        ui.desktop_rect = lambda: {'x': 10, 'y': 10, 'width': 370, 'height': 76}
        class FakeImage:
            width, height = 1000, 1000
            corner = (137, 180, 250)

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def convert(self, mode):
                return self

            def getpixel(self, point):
                return (36, 36, 54) if point == (195, 48) else self.corner

        image = FakeImage()
        with patch.dict('sys.modules', {'PIL': SimpleNamespace(Image=SimpleNamespace(open=lambda *args: image))}):
            ui.transparent_corners('synthetic')
            image.corner = (0, 0, 0)
            with self.assertRaisesRegex(AssertionError, 'Opaque/incorrect'):
                ui.transparent_corners('synthetic')

    def test_theme_does_not_invoke_denied_command_from_main(self):
        commands = []
        def command(*args):
            commands.append(args)
            return {'ok': True}
        def execute(script, args=None):
            if script == 'return location.pathname':
                return '/index.html'
            if script == 'return document.documentElement.dataset.theme':
                return 'dark'
            return True
        ui, _ = self.harness(command=command, execute=execute)
        ui.click = lambda *args: None
        ui.theme('dark')
        self.assertFalse(any(args[1] == '/execute/async' for args in commands))


if __name__ == '__main__':
    unittest.main()
