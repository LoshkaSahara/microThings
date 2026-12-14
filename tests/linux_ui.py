"""Display-state journeys for native Debian Electron; never modifies app code."""
import base64
from contextlib import contextmanager
import html
import json
import math
import os
from pathlib import Path
import sqlite3
import subprocess
import time

ELEMENT = 'element-6066-11e4-a52e-4f735466cecf'
AUDIT = Path(__file__).with_name('linux-ui-audit.js').read_text(encoding='utf-8')
INVENTORY = json.loads((Path(__file__).resolve().parent.parent / 'scripts/ci/linux-ui-coverage.json').read_text(encoding='utf-8'))
X11_TITLES = {
    '/index.html': '^microThings$', '/chat.html': '^microChat$',
    '/microcapture.html': '^microRecord$', '/micromeet.html': '^microMeet$',
    '/micromeet-recorder.html': '^microMeet .+$',
}


class NativeUI:
    def __init__(self, command, execute, select_window, results, output=None, desktop=True):
        self.command = command
        self.execute = execute
        self.window = select_window
        self.results = results
        self.output = output or Path('test-results/linux-ui')
        self.output.mkdir(parents=True, exist_ok=True)
        self.desktop = desktop
        self.current = ''
        self.scrollshots = {}
        self.device_scale = float(os.environ.get('MICRO_DEVICE_SCALE', '1'))
        self.geometries = []

    def until(self, fn, timeout=10, *, stage='UI readiness'):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if fn():
                return
            time.sleep(.1)
        raise AssertionError(f'{stage} timed out after {timeout}s')

    def settle(self):
        self.until(lambda: self.execute("return [...document.getAnimations()].every(a => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity) && [...document.images].every(i => i.complete)"))

    def monitor(self):
        self.execute("""if (!window.__ciErrors) {
          window.__ciErrors=[];
          addEventListener('error', e => window.__ciErrors.push(String(e.message || ('resource load error: '+(e.target?.tagName || 'unknown')+' mediaCode='+(e.target?.error?.code || 0)))), true);
          addEventListener('unhandledrejection', e => window.__ciErrors.push(String(e.reason)));
        }""")

    def element(self, selector):
        self.until(lambda: self.execute('return !!document.querySelector(arguments[0])', [selector]),
                   stage=f'Waiting for {selector.split("[", 1)[0]}')
        self.execute("const e=document.querySelector(arguments[0]); if(!e) throw Error('missing '+arguments[0]); e.scrollIntoView({block:'center',inline:'nearest'});", [selector])
        return self.command('POST', '/element', {'using': 'css selector', 'value': selector})[ELEMENT]

    def click(self, selector):
        element = self.element(selector)
        tag = self.execute('return document.querySelector(arguments[0])?.tagName', [selector])
        if self.device_scale != 1 and tag == 'BUTTON':
            # Native keyboard activation avoids Electron's scale-sensitive
            # pointer coordinates. Scale 1 retains the real pointer journey.
            self.command('POST', f'/element/{element}/value', {'text': '\ue007'})
        else:
            self.command('POST', f'/element/{element}/click', {})
        self.settle()

    def fill(self, selector, text):
        element = self.element(selector)
        self.command('POST', f'/element/{element}/clear', {})
        if text:
            self.command('POST', f'/element/{element}/value', {'text': text})
        self.settle()

    def audit(self, required):
        value = self.execute(AUDIT + '\nreturn auditUI(arguments[0]);', [required])
        (self.output / f'{self.current}-audit.json').write_text(json.dumps(value, indent=2), encoding='utf-8')
        assert not value['issues'], '; '.join(value['issues'])

    def capture(self):
        errors = []
        try:
            self.capture_webview()
        except Exception as error:
            errors.append(str(error))
        if self.desktop:
            # Desktop evidence must survive invalid/blank renderer captures too.
            try:
                self.capture_desktop()
            except Exception as error:
                errors.append(f'desktop: {error}')
        if errors:
            raise AssertionError('; '.join(errors))
        if self.desktop:
            self.capture_scroll_states()

    def desktop_rect(self):
        # Both xdotool and scrot report physical pixels. Never evaluate shell output.
        output = subprocess.check_output(['xdotool', 'getwindowgeometry', '--shell', self.xid],
                                         text=True, timeout=5)
        fields = dict(line.split('=', 1) for line in output.splitlines() if '=' in line)
        return {key.lower(): int(fields[key]) for key in ('X', 'Y', 'WIDTH', 'HEIGHT')}

    def capture_desktop(self):
        recorder = self.current.startswith('recorder-')
        rect = None
        deadline = time.monotonic() + 3 if recorder else 0
        path = self.output / f'{self.current}-desktop.png'
        while True:
            subprocess.run(['scrot', '--overwrite', str(path)], check=True, timeout=15, capture_output=True)
            if not recorder:
                return
            if rect is None:
                rect = self.desktop_rect()
            from PIL import Image
            with Image.open(path) as frame:
                point = (int(rect['x'] + rect['width'] / 2), int(rect['y'] + rect['height'] / 2))
                assert 0 <= point[0] < frame.width and 0 <= point[1] < frame.height, f'Recorder outside desktop: {rect}'
                pixel = frame.convert('RGB').getpixel(point)
            # Only wait for an unpainted desktop center. Opaque/black pixels
            # proceed immediately to the existing strict corner assertion.
            if max(abs(value - expected) for value, expected in zip(pixel, (137, 180, 250))) >= 35:
                return
            assert time.monotonic() < deadline, 'Recorder desktop paint did not appear within 3s'
            time.sleep(.1)

    def capture_webview(self):
        deadline = time.monotonic() + 3
        while True:
            encoded = self.command('GET', '/screenshot')
            png = base64.b64decode(encoded, validate=True)
            assert png.startswith(b'\x89PNG\r\n\x1a\n'), 'Invalid PNG from WebDriver'
            path = self.output / f'{self.current}.png'
            path.write_bytes(png)
            if not self.desktop:
                return
            from PIL import Image, ImageStat  # Debian test-only python3-pil.
            with Image.open(path) as image:
                visible = max(ImageStat.Stat(image.convert('RGB')).stddev) > 2
            if visible:
                return
            # DOM readiness does not guarantee a Chromium compositor frame yet.
            # Poll only valid flat frames, never assertions or driver failures.
            assert time.monotonic() < deadline, 'Blank/flat renderer screenshot after 3s readiness wait'
            time.sleep(.1)

    def capture_scroll_states(self):
        scrollers = self.execute("""return [...new Set([document.scrollingElement,...document.querySelectorAll('body *')])]
          .filter(e=>e && e.clientHeight>120 && e.scrollHeight>e.clientHeight+8 &&
            e.getBoundingClientRect().width>0 && (e===document.scrollingElement || /auto|scroll/.test(getComputedStyle(e).overflowY)))
          .map((e,i)=>{e.setAttribute('data-ci-scroll',String(i));return {id:String(i),top:e.scrollTop,max:e.scrollHeight-e.clientHeight}});""")
        # Top/middle/end are distinct display states; repeated transcript rows
        # are not separate UI states. Keep evidence volume bounded.
        for scroller in scrollers:
            try:
                for position, top in [('top', 0), ('middle', scroller['max'] / 2), ('bottom', scroller['max'])]:
                    self.execute("document.querySelector('[data-ci-scroll=\"'+arguments[0]+'\"]').scrollTop=arguments[1]", [scroller['id'], top])
                    self.settle()
                    name = f'{self.current}-scroll-{scroller["id"]}-{position}'
                    value = self.execute(AUDIT + '\nreturn auditUI([]);')
                    (self.output / f'{name}-audit.json').write_text(json.dumps(value, indent=2), encoding='utf-8')
                    png = base64.b64decode(self.command('GET', '/screenshot'), validate=True)
                    assert png.startswith(b'\x89PNG\r\n\x1a\n'), 'Invalid scroll screenshot'
                    (self.output / f'{name}.png').write_bytes(png)
                    self.scrollshots.setdefault(self.current, []).append(name + '.png')
                    assert not value['issues'], '; '.join(value['issues'])
            finally:
                self.execute("document.querySelector('[data-ci-scroll=\"'+arguments[0]+'\"]').scrollTop=arguments[1]", [scroller['id'], scroller['top']])

    @contextmanager
    def journey(self, name):
        # A failed interaction invalidates its dependent steps, not the next viewport.
        try:
            yield
        except Exception as error:
            self.results.append({'name': name, 'status': 'failed', 'error': str(error)})
            print(f'FAIL {name}: {error}', flush=True)

    def case(self, name, run):
        self.current = name
        errors = []
        try:
            run()
            self.settle()
        except Exception as error:
            errors.append(str(error))
        try:
            self.capture()
        except Exception as error:
            errors.append(f'screenshot: {error}')
        result = {'name': f'UI {name}', 'status': 'failed' if errors else 'passed'}
        if errors:
            result['error'] = '; '.join(errors)
        self.results.append(result)
        print(f"{result['status'].upper()} {result['name']}: {result.get('error', '')}", flush=True)
        self.finish()

    def screen(self, name, required):
        self.case(name, lambda: self.audit(required))

    def finish(self):
        checks = [r for r in self.results if r['name'].startswith('UI ')]
        report = {**INVENTORY, 'checks': checks,
                  'integrationChecks': [r for r in self.results if not r['name'].startswith('UI ')],
                  'statusDefinition': 'Entrypoint inventory describes planned automation. Only checks with status=passed establish executed checks for this run.',
                  'deviceScale': os.environ.get('MICRO_DEVICE_SCALE', '1')}
        report['buttonInteraction'] = 'native pointer' if self.device_scale == 1 else 'native Enter; scaled-pointer interoperability is uncovered'
        report['windowGeometries'] = self.geometries
        (self.output / 'coverage.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
        cards = []
        for result in checks:
            name = result['name'][3:]
            escaped = html.escape(name)
            cards.append(f'<section><h2>{html.escape(result["status"])}: {escaped}</h2>'
                         f'<p>{html.escape(result.get("error", ""))}</p>'
                         f'<a href="{escaped}.png"><img loading="lazy" src="{escaped}.png" alt="{escaped}"></a>'
                         f'<p><a href="{escaped}-desktop.png">Desktop</a> · <a href="{escaped}-audit.json">Layout audit</a></p>'
                         + ''.join(f'<a href="{html.escape(file)}">{html.escape(file)}</a><br>' for file in self.scrollshots.get(name, [])) + '</section>')
        (self.output / 'index.html').write_text(
            '<!doctype html><meta charset="utf-8"><title>Debian native UI evidence</title>'
            '<style>body{font:16px system-ui;max-width:1400px;margin:32px auto;background:#eff1f5;color:#4c4f69} '
            'section{padding:20px;margin:20px 0;background:white;border:1px solid #ccd0da}img{max-width:100%;height:auto}h2{font-size:18px}</style>'
            '<h1>Debian native UI evidence</h1><p>Executed checks and screenshots. '
            '<a href="coverage.json">Coverage and uncovered states</a>. '
            'No claim of complete compositor, GPU or Wayland coverage.</p>' + ''.join(cards), encoding='utf-8')

    def size(self, width, height, right_aligned=False):
        ratio = self.execute('return window.devicePixelRatio || 1')
        assert isinstance(ratio, (int, float)) and 0 < ratio <= 4, f'Invalid devicePixelRatio: {ratio}'
        # Electron lacks Browser.getWindowForTarget, required by /window/rect.
        # Resolve the selected page to one visible client on this synthetic X11 desktop.
        page = self.execute('return location.pathname')
        ids = subprocess.check_output(['xdotool', 'search', '--onlyvisible', '--name', X11_TITLES[page]],
                                      text=True, timeout=5).splitlines()
        assert len(ids) == 1 and ids[0].isdigit(), f'Expected one visible window for {page}, got {ids}'
        self.xid = ids[0]
        desktop_width = int(os.environ.get('MICROTHINGS_CI_DESKTOP_WIDTH', '3600'))
        x = max(10, desktop_width - round((width + 16) * ratio)) if right_aligned else round(10 * ratio)
        y = round((16 if right_aligned else 10) * ratio)
        args = ['xdotool']
        recorder = page == '/micromeet-recorder.html'
        if not recorder:  # Fixed-size widget, only move it.
            args.extend(['windowsize', self.xid, str(round(width * ratio)), str(round(height * ratio))])
        subprocess.run([*args, 'windowmove', self.xid, str(x), str(y), 'windowraise', self.xid],
                       check=True, timeout=10)

        requested = {'width': width, 'height': height}
        sample = {'requestedCss': requested, 'devicePixelRatio': ratio}
        def ready():
            viewport = self.execute('return {width: innerWidth, height: innerHeight}')
            sample['viewport'] = viewport
            if not recorder:
                return all(abs(viewport[k] - requested[k]) <= 1 for k in requested)
            # At 1.5x, the allowed 372 CSS px viewport can occupy exactly
            # 558 physical px. Accept that edge only when both readings agree.
            native = self.desktop_rect()
            sample['native'] = native
            return all((abs(native[k] - requested[k] * ratio) <= math.ceil(ratio)
                        or native[k] == viewport[k] * ratio)
                       and abs(viewport[k] - native[k] / ratio) <= 1
                       and abs(viewport[k] - requested[k]) <= (2 if ratio % 1 else 1)
                       for k in requested)

        self.geometries.append(sample)
        try:
            self.until(ready, stage='Recorder geometry' if recorder else f'Viewport {page}')
        except AssertionError as error:
            raise AssertionError(f'{error}: {sample}') from error
        if not recorder:
            sample['native'] = self.desktop_rect()
        self.settle()

    def theme(self, theme):
        if self.execute('return location.pathname') not in ['/', '/index.html']:
            value = self.command('POST', '/execute/async', {
                'script': "const done=arguments[arguments.length-1];window.microThings.invoke('open_main_settings',{section:'general'}).then(()=>done({ok:true}),e=>done({ok:false,error:String(e)}));",
                'args': []})
            assert value['ok'], value
        self.window(['/', '/index.html'])
        self.click('.nav-item[data-page="settings"]')
        self.until(lambda: self.execute('return !!document.querySelector(\'[data-settings-section="general"]\')'))
        self.click('[data-settings-section="general"]')
        if not self.execute("return document.querySelector('[data-group-id=general-appearance]').classList.contains('open')"):
            self.click('[data-group-id="general-appearance"] .setting-group-head')
        self.execute("const e=document.querySelector('[data-setting=themeMode]'); e.value=arguments[0]; e.dispatchEvent(new Event('change',{bubbles:true}));", [theme])
        self.until(lambda: self.execute('return document.documentElement.dataset.theme') == theme)
        self.settle()

    def groups(self, prefix):
        groups = self.execute("return [...document.querySelectorAll('.setting-group')].map(e=>e.dataset.groupId)")
        for group in groups:
            selector = f'[data-group-id="{group}"]'
            if self.execute("return document.querySelector(arguments[0]).classList.contains('open')", [selector]):
                self.click(selector + ' .setting-group-head')
            assert self.execute("return document.querySelector(arguments[0]).getAttribute('aria-expanded')", [selector + ' .setting-group-head']) == 'false', f'{group} did not collapse'
            self.screen(f'{prefix}-{group}-closed', [selector + ' .setting-group-head'])
            self.click(selector + ' .setting-group-head')
            assert self.execute("return document.querySelector(arguments[0]).getAttribute('aria-expanded')", [selector + ' .setting-group-head']) == 'true', f'{group} did not expand'
            controls = self.execute("""document.querySelectorAll('[data-ci-control]').forEach(e=>e.removeAttribute('data-ci-control'));
              return [...document.querySelector(arguments[0]).querySelectorAll('input:not([type=hidden]),select,textarea,button')]
              .filter(e=>e.getClientRects().length && getComputedStyle(e).visibility!=='hidden')
              .map((e,i)=>{e.setAttribute('data-ci-control',String(i));return '[data-ci-control="'+i+'"]'});""", [selector])
            self.screen(f'{prefix}-{group}-open', [selector + ' .setting-group-head', *controls])

    def dialogs(self, prefix):
        for kind in ['openai', 'claude', 'openai-format']:
            button = f'[data-action="add-provider"][data-provider-type="{kind}"]'
            if not self.execute('return !!document.querySelector(arguments[0])', [button]):
                continue  # Provider dialogs exist only on connection subtabs.
            self.click(button)
            self.until(lambda: self.execute('return !!document.querySelector("#provider-form")'))
            self.screen(f'{prefix}-{kind}-empty', ['#provider-form', '#provider-display-name', '#provider-base-url', '#provider-test-status'])
            self.fill('#provider-display-name', 'Synthetic provider — ' + 'Длинное имя ' * 3)
            self.fill('#provider-model-id', 'synthetic-model-' + 'long-' * 15)
            self.click('[data-action="add-provider-model"]')
            self.screen(f'{prefix}-{kind}-model', ['.provider-model-row', '#provider-model-list'])
            self.fill('#provider-model-search', 'no-such-synthetic-model')
            self.screen(f'{prefix}-{kind}-no-match', ['.provider-model-empty'])
            self.click('.modal-close[data-action="close-modal"]')
            self.until(lambda: self.execute('return !document.querySelector(".modal-backdrop")'))
            # Shared presentation must preserve closeModal's animationend contract.
            # Unsaved drafts must also close via Cancel and Escape, then reopen.
            self.click(button)
            self.click('.modal-actions [data-action="close-modal"]')
            self.until(lambda: self.execute('return !document.querySelector(".modal-backdrop")'))
            self.click(button)
            self.command('POST', '/actions', {'actions': [{'type': 'key', 'id': 'modal-keyboard', 'actions': [
                {'type': 'keyDown', 'value': '\ue00c'}, {'type': 'keyUp', 'value': '\ue00c'}]}]})
            self.until(lambda: self.execute('return !document.querySelector(".modal-backdrop")'))
        if self.execute('return !!document.querySelector("[data-action=new-command]")'):
            for action, suffix in [('[data-action="new-command"]', 'new'), ('[data-action="edit-command"]', 'edit')]:
                self.click(action)
                self.screen(f'{prefix}-command-{suffix}', ['#command-form', '#command-name', '#command-prompt', '#command-scope'])
                self.fill('#command-name', 'Название ' * 6)
                self.fill('#command-prompt', ('Длинная инструкция с Unicode и переносами.\n' * 60)[:2900])
                self.screen(f'{prefix}-command-{suffix}-long', ['#command-form', '#command-prompt'])
                self.click('.modal-close[data-action="close-modal"]')
                self.until(lambda: self.execute('return !document.querySelector(".modal-backdrop")'))

    def hub(self):
        self.window(['/', '/index.html'])
        self.monitor()
        for theme in ['light', 'dark']:
            with self.journey(f'hub-{theme}'):
                self.theme(theme)
                for width, height in [(1200, 650), (1400, 790), (1600, 1000)]:
                    with self.journey(f'hub-{theme}-{width}x{height}'):
                        prefix = f'hub-{theme}-{width}x{height}'
                        self.size(width, height)
                        for page in ['overview', 'shortcuts', 'settings']:
                            self.click(f'.nav-item[data-page="{page}"]')
                            self.screen(f'{prefix}-{page}', ['.sidebar', '#page-content h1', '.nav-item.active'])
                        sections = self.execute("return [...document.querySelectorAll('[data-settings-section]')].map(e=>e.dataset.settingsSection)")
                        assert len(sections) == 5, f'Unexpected settings sections: {sections}'
                        for section in sections:
                            self.click(f'[data-settings-section="{section}"]')
                            self.screen(f'{prefix}-{section}', ['.settings-menu', '.settings-body h2'])
                            tabs = self.execute("return [...document.querySelectorAll('.chat-settings-tab')].map(e=>({attribute:[...e.attributes].find(a=>a.name.startsWith('data-')).name,value:[...e.attributes].find(a=>a.name.startsWith('data-')).value}))")
                            assert len(tabs) >= INVENTORY['minimumSettingsTabs'][section], f'Missing settings tabs for {section}'
                            if not tabs:
                                self.groups(f'{prefix}-{section}')
                            for tab in tabs:
                                self.click(f'[{tab["attribute"]}="{tab["value"]}"]')
                                state = f'{prefix}-{section}-{tab["value"]}'
                                self.screen(state, [f'.chat-settings-tab.active[{tab["attribute"]}="{tab["value"]}"]', '.chat-settings-content'])
                                self.groups(state)
                                self.dialogs(state)

    def chat(self):
        for theme in ['light', 'dark']:
            with self.journey(f'chat-{theme}'):
                self.theme(theme)
                self.window(['/chat.html'])
                self.monitor()
                self.until(lambda: self.execute('return document.documentElement.dataset.theme') == theme)
                for width, height in [(620, 380), (720, 560), (900, 900)]:
                    with self.journey(f'chat-{theme}-{width}x{height}'):
                        self.size(width, height)
                        prefix = f'chat-{theme}-{width}x{height}'
                        self.screen(prefix + '-empty', ['#quick-chat', '#chat-no-model', '#add-first-model', '#user-message', '#send-message', '#chat-settings'])
                        self.fill('#user-message', ('Синтетический вопрос, Unicode, длинная строка. ' * 25) + '\nВторая строка')
                        self.screen(prefix + '-long-draft', ['#user-message', '#send-message'])
                        self.click('#command-menu-button')
                        self.screen(prefix + '-commands', ['#command-menu', '#command-menu [data-command-id]'])
                        self.click('#command-menu [data-command-id]:not([data-command-id=""])')
                        self.screen(prefix + '-command-prompt', ['#command-prompt-dialog[open]', '#command-prompt-edit'])
                        self.fill('#command-prompt-edit', 'Синтетический тестовый промпт')
                        self.click('#command-prompt-form button[type="submit"]')
                        self.screen(prefix + '-selected-command', ['#active-command-row', '#clear-command-selection', '#edit-active-command'])
                        self.click('#clear-command-selection')
                        self.fill('#user-message', '')

    def record(self, invoke):
        for theme in ['light', 'dark']:
            with self.journey(f'record-{theme}'):
                self.theme(theme)
                invoke('open_micro_capture')
                self.window(['/microcapture.html'])
                self.size(1400, 900)
                self.monitor()
                self.screen(f'record-{theme}-empty', ['#capture-app', '#video-frame', '#preview-meta', '#preview-expand-toggle'])

    def reset_meeting_search(self):
        # WebDriver clear can leave the input-driven, debounced list filtered.
        # Ctrl+A, release modifiers, Backspace. Wait for the list, not just the field.
        field = self.element('#mm-search')
        self.command('POST', f'/element/{field}/value', {'text': '\ue009a\ue000\ue003'})
        self.until(lambda: self.execute("""return document.querySelector('#mm-search').value === '' &&
            document.querySelector('.mm-list-empty')?.textContent.includes('Пока нет встреч')"""),
                   stage='Meeting search reset')

    def close_meeting_models(self):
        # Scroll captures may already have dismissed this popover.
        if self.execute("return !document.querySelector('#mm-model-pop').hidden"):
            self.click('.mm-list-head h2')
        self.until(lambda: self.execute("""return document.querySelector('#mm-model-pop').hidden &&
            document.querySelector('#mm-model-toggle').getAttribute('aria-expanded') === 'false'"""),
                   stage='Closing meeting models')

    def meetings(self):
        for theme in ['light', 'dark']:
            with self.journey(f'meetings-{theme}'):
                self.theme(theme)
                self.window(['/micromeet.html'])
                self.size(1400, 920)
                self.monitor()
                self.until(lambda: self.execute('return document.documentElement.dataset.theme') == theme)
                self.screen(f'meet-{theme}-empty', ['#mm-record-btn', '#mm-search', '.mm-list-empty', '#mm-view-col'])
                self.fill('#mm-search', 'synthetic-no-results')
                self.until(lambda: self.execute("return document.querySelector('.mm-list-empty')?.textContent.includes('Ничего')"))
                self.screen(f'meet-{theme}-search-empty', ['#mm-search', '.mm-list-empty'])
                self.reset_meeting_search()
                self.click('#mm-model-toggle')
                self.until(lambda: self.execute("return !document.querySelector('#mm-model-pop').hidden"),
                           stage='Opening meeting models')
                self.screen(f'meet-{theme}-models', ['#mm-model-pop'])
                self.close_meeting_models()

    def recorder(self, theme, state, phase=None):
        self.window(['/micromeet-recorder.html'])
        self.size(370, 76, right_aligned=True)
        self.monitor()
        self.until(lambda: self.execute("return document.querySelector('#micro-meet-recorder')?.dataset.state") == state,
                   stage=f'Recorder state {state}')
        name = f'recorder-{theme}-{phase or state}'
        self.screen(name, ['#micro-meet-recorder', '#mm-rw-timer', '#mm-rw-pause', '#mm-rw-stop'])
        if self.desktop:
            self.case(name + '-transparent-corners', lambda: self.transparent_corners(name))

    def stop_recording(self, invoke):
        # The recorder is destroyed by stop. Its own WebDriver async callback
        # cannot survive that destruction; use the existing meeting context.
        self.window(['/micromeet.html'])
        invoke('micromeet_stop_recording')
        self.window(['/micromeet.html'])

    def audio_metadata(self, meeting_id=None):
        if meeting_id:
            self.click(f'.mm-meeting-item[data-id="{meeting_id}"]')
            self.click('.mm-tab[data-tab="transcript"]')
            self.until(lambda: self.execute("return [...document.querySelectorAll('.mm-audio-track')].filter(e=>e.dataset.trackPath.includes(arguments[0])).length===2", [meeting_id]),
                       stage='Waiting for two tracks of the selected meeting')
        def ready():
            tracks = self.execute("return [...document.querySelectorAll('audio.mm-audio')].map(e=>({metadata:e.readyState>=1 && Number.isFinite(e.duration) && e.duration>0,error:e.error?.code || 0}))")
            assert not any(track['error'] for track in tracks), f'WAV metadata failed: {tracks}'
            return len(tracks) == 2 and all(track['metadata'] for track in tracks)
        self.until(ready, stage='WAV metadata for both tracks')

    def transparent_corners(self, screenshot):
        from PIL import Image
        rect = self.desktop_rect()
        x, y = int(rect['x']), int(rect['y'])
        width, height = int(rect['width']), int(rect['height'])
        with Image.open(self.output / f'{screenshot}-desktop.png') as image:
            rgb = image.convert('RGB')
            points = [(x + dx, y + dy) for dx in [1, width - 2] for dy in [1, height - 2]]
            center = rgb.getpixel((x + width // 2, y + height // 2))
            assert max(abs(value - expected) for value, expected in zip(center, (137, 180, 250))) >= 35, 'Recorder is absent at its reported geometry'
            for point in points:
                assert 0 <= point[0] < rgb.width and 0 <= point[1] < rgb.height, f'Widget outside desktop: {rect}'
                pixel = rgb.getpixel(point)
                assert max(abs(value - expected) for value, expected in zip(pixel, (137, 180, 250))) < 35, f'Opaque/incorrect recorder corner at {point}: {pixel}'

    def populated_meetings(self):
        database = Path(os.environ['XDG_DATA_HOME']) / 'com.utilityhub.desktop/micromeet/meetings.db'
        assert database.is_file(), 'Expected isolated meeting database'
        fixtures = [
            ('empty', 'ready', None, None, None, 0),
            ('long', 'ready', {'sections': [{'h': 'Длинный заголовок ' * 8, 'items': ['Unicode текст ' * 80]}],
                                'steps': [{'owner': 'Синтетический участник', 'task': 'Следующий шаг ' * 25}]}, None, None, 450),
            ('raw', 'ready', None, 'Неструктурированная сводка\n' * 80, None, 5),
            ('failed', 'failed', None, None, 'Синтетическая ошибка без ключей и личных данных. ' * 15, 5),
            ('transcribing', 'transcribing', None, None, None, 5),
            ('summarizing', 'summarizing', None, None, None, 5),
        ]
        with sqlite3.connect(database, timeout=10) as db:
            for name, status, summary, raw, error, count in fixtures:
                ident = 'ci-ui-' + name
                db.execute('INSERT INTO meetings (id,title,status,started_at_ms,ended_at_ms,duration_sec,summary_json,summary_raw,last_error) VALUES (?,?,?,?,?,?,?,?,?)',
                           (ident, f'Synthetic {name} — ' + 'Длинное название ' * 10, status,
                            1700000000000, 1700000060000, 60, json.dumps(summary) if summary else None, raw, error))
                for line in range(count):
                    db.execute('INSERT INTO transcript_lines (meeting_id,t_start_sec,speaker,text) VALUES (?,?,?,?)',
                               (ident, line * .1, 'Я' if line % 2 else 'Собеседник', 'Синтетическая реплика ' * (30 if name == 'long' else 2)))
        for theme in ['light', 'dark']:
            with self.journey(f'populated_meetings-{theme}'):
                self.theme(theme)
                self.window(['/micromeet.html'])
                self.command('POST', '/refresh', {})
                self.size(1400, 920)
                self.until(lambda: self.execute('return !!document.querySelector("[data-id=ci-ui-long]")'))
                self.monitor()
                for name, *_ in fixtures:
                    self.click(f'.mm-meeting-item[data-id="ci-ui-{name}"]')
                    self.until(lambda: self.execute('return !!document.querySelector("#mm-title-input")'))
                    for tab in ['transcript', 'summary']:
                        self.click(f'.mm-tab[data-tab="{tab}"]')
                        self.screen(f'meet-{theme}-{name}-{tab}', ['#mm-title-input', '#mm-tab-body', '.mm-tab.active'])
                    if name == 'long':
                        self.fill('#mm-step-input', 'Синтетическая заметка ' * 15)
                        self.click('#mm-step-form button[type="submit"]')
                        self.screen(f'meet-{theme}-personal-note', ['#mm-step-form', '.mm-step'])
                    self.click('#mm-delete-btn')
                    self.screen(f'meet-{theme}-{name}-delete-dialog', ['#mm-confirm-title', '[data-mm-action="cancel"]'])
                    self.click('[data-mm-action="cancel"]')

    def chat_error(self, invoke):
        self.window(['/', '/index.html'])
        settings = invoke('load_settings')
        # Native missing-key validation fails before any network request.
        settings['providers'][0]['models'] = [{'id': 'synthetic-no-key', 'enabled': True}]
        settings.setdefault('quickChat', {})['defaultModel'] = 'synthetic-ci::synthetic-no-key'
        invoke('save_settings', {'settings': settings})
        self.command('POST', '/refresh', {})
        self.until(lambda: self.execute('return !!document.querySelector("#page-content h1")'))
        self.monitor()
        for theme in ['light', 'dark']:
            with self.journey(f'chat_error-{theme}'):
                self.theme(theme)
                invoke('open_quick_chat')
                self.window(['/chat.html'])
                self.until(lambda: self.execute("return document.querySelector('#model-select')?.options.length > 1"))
                self.fill('#user-message', 'Синтетический вопрос без API-ключа')
                self.click('#send-message')
                self.until(lambda: self.execute("return document.querySelector('#messages')?.textContent.includes('Не удалось получить ответ')"), timeout=30)
                self.screen(f'chat-{theme}-missing-key-error', ['#messages', '#user-message', '#send-message'])
