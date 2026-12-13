"""W3C transport and application-result handling for synthetic native CI."""
import json
from pathlib import Path
import urllib.error
import urllib.request


def electron_options(binary, platform, scale):
    # Electron chooses its own profile. A pipe avoids ChromeDriver waiting
    # for DevToolsActivePort in the driver's temporary Chrome profile.
    return {
        'binary': str(Path(binary).resolve()),
        'args': ['--remote-debugging-pipe', '--enable-logging=stderr',
                 '--ozone-platform=' + platform, '--force-device-scale-factor=' + scale],
        'excludeSwitches': ['disable-popup-blocking'],
    }


def renderer_sandboxed(status, baseline):
    # Docker itself applies a seccomp filter. Its presence alone proves nothing
    # about the Chromium sandbox inside the container.
    return (len(status['NSpid'].split()) > len(baseline['NSpid'].split())
            and status['NoNewPrivs'] == '1' and status['Seccomp'] == '2'
            and int(status['Seccomp_filters']) > int(baseline['Seccomp_filters']))


def check_renderer_sandbox(proc=Path('/proc')):
    def status(process):
        return {key: value.strip() for key, value in
                (line.split(':', 1) for line in (process / 'status').read_text().splitlines())}

    baseline = status(proc / 'self')
    checked = 0
    for process in proc.glob('[0-9]*'):
        try:
            # Chromium can rewrite argv as one space-separated process title.
            # Keep ordinary NUL-delimited arguments intact, including spaces in values.
            args = (process / 'cmdline').read_bytes().rstrip(b'\0').split(b'\0')
            if len(args) == 1:
                args = args[0].split()
            if b'--type=renderer' not in args:
                continue
            if not renderer_sandboxed(status(process), baseline):
                raise AssertionError('Chromium renderer lacks PID isolation or a sandbox filter')
            checked += 1
        except (FileNotFoundError, ProcessLookupError):
            continue  # Short-lived processes can exit while enumerating /proc.
    assert checked, 'No running Chromium renderer found'
    print(f'Verified Chromium sandbox on {checked} renderer(s)', flush=True)


def request_value(base, method, route, body=None):
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(base + route, data=data, method=method,
                                     headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            envelope = json.load(response)
    except urllib.error.HTTPError as error:
        raw = error.read(65536)
        try:
            details = json.loads(raw).get('value', {})
            description = f"{details.get('error', '')}: {details.get('message', '')}" if isinstance(details, dict) else 'invalid error envelope'
        except (ValueError, UnicodeError):
            description = 'non-JSON driver error'
        raise RuntimeError(f"WebDriver {method} {route}: HTTP {error.code}: {description[:2000]}") from error
    if not isinstance(envelope, dict) or 'value' not in envelope:
        raise RuntimeError(f"WebDriver {method} {route}: missing response value")
    # execute/async may legitimately return {ok:false,error:...}. It is not a
    # W3C transport error: those have already been rejected by HTTP status.
    return envelope['value']


def invocation_value(value, denied=False):
    assert isinstance(value, dict) and isinstance(value.get('ok'), bool), value
    if denied:
        assert value['ok'] is False and 'недоступна' in value.get('error', ''), value
    else:
        assert value['ok'] is True, value
    return value.get('value')
