"""W3C transport and application-result handling for synthetic native CI."""
import json
import urllib.error
import urllib.request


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
