"""Optional next-run triage. Offline logic only, outside the Homey package.

The local runner supplies the verified, pinned inference callback. This module
cannot re-sample Homey, change a verdict or select a different model.
"""
import json


def _count(value):
    if type(value) is not int or not 0 <= value <= 9007199254740991:
        raise ValueError()
    return value


def categories(summary):
    groups = summary['coverage']['groups']
    micro, ct, battery = [groups[k]['counts'] for k in ('micro', 'ct', 'battery')]
    status = summary['startup']
    if status not in ('continuous', 'returned-with-gap', 'decrease', 'missing'):
        raise ValueError()
    signals = {
        'joint_gap': _count(summary['coverage']['overlap']['both']),
        'missing_counter': _count(summary['counter']['missing']),
        'decreased_counter': _count(summary['counter']['decreases']),
        'startup_review': status != 'continuous',
        'gap': _count(summary['missedThroughLast']) + _count(summary['late']),
        'checkpoint': _count(summary['failures']),
        'changed_definition': _count(summary['definitionsDrift']),
        'partial_solar': _count(micro['partialReports']),
        'solar_without_coverage': _count(micro['positiveReports']) > 0 and _count(micro['coveredMs']) == 0,
        'solar_projection_failure': _count(micro['projectionFailures']),
        'single_input_confirmed': _count(micro['singleChannelIntervals']),
        'avoided_repeat': _count(micro['roundedSkips']),
        'meter_interruption': _count(ct['interruptions']),
        'battery_delta': _count(battery['difference500']),
        'local_loss': _count(battery['powerLosses']),
        'sustained_delta': _count(battery['sustainedRuns']),
    }
    # Keep only the category names in the optional local review. No meter
    # readings, identifiers, series values, timestamps or supplier data.
    accounting = summary['coverage'].get('intervals', {}).get('accounting')
    if accounting is None:
        signals['meter_unverified'] = 'version' in summary
    else:
        span = _count(accounting['spanMs'])
        absent = _count(accounting['uncoveredMs'])
        if span != absent + _count(accounting['coveredMs']):
            raise ValueError()
        tail = accounting['tailMs']
        signals['meter_uncounted_time'] = absent > 0
        signals['meter_open_tail'] = tail is not None and _count(tail) >= 5000
        signals['meter_unverified'] = bool(_count(accounting['unverified']) or not span or tail is None)
    if summary.get('supplierReview') is not None:
        # This optional projection is prepared offline only after a closed supplier day.
        for direction in ('imported', 'exported'):
            result = summary['supplierReview'].get(direction)
            compared = result is not None and result.get('direction') == direction and result.get('summary') is not None
            signals['supplier_' + direction + '_unverified'] = not compared
            if compared:
                delta = result['summary']['differenceWh']
                if type(delta) is not int or abs(delta) > 9007199254740991:
                    raise ValueError()
                signals['supplier_' + direction + '_difference'] = delta != 0
    return sorted(k for k, value in signals.items() if value) or ['baseline']


def _unique_object(items):
    if len(dict(items)) != len(items):
        raise ValueError()
    return dict(items)


def _result(body, labels):
    if not isinstance(body, str) or not 0 < len(body) <= 2048:
        raise ValueError()
    obj = json.loads(body, object_pairs_hook=_unique_object)
    if type(obj) is not dict or list(obj) != ['priorities']:
        raise ValueError()
    values = obj['priorities']
    if (type(values) is not list or not all(type(v) is str for v in values)
            or sorted(values) != labels):
        raise ValueError()
    return values


def review(summary, instance, infer):
    """Receive one immutable observation. Each optional attempt sees labels only."""
    result = {'status': 'unavailable', 'attempts': 0, 'formatMisses': 0}
    try:
        labels = categories(summary)
    except (KeyError, TypeError, ValueError):
        return dict(result, category='invalid_projection')
    if not instance or not callable(infer):
        return dict(result, category='model_unavailable')
    for attempt in range(2):
        prompt = ('Rank these monitoring categories, irreversible loss first. '
                  'Return only a JSON object with one key "priorities" and a list of '
                  'all the supplied strings exactly once. ')
        if attempt:
            prompt += 'Strict JSON only. No markdown, explanations, duplicate keys or extra categories. '
        prompt += json.dumps(labels, separators=(',', ':'))
        result['attempts'] += 1
        try:
            reply = infer(dict(model=instance, input=prompt, stream=False, store=False,
                               temperature=0, reasoning='high', max_output_tokens=1800))
        except Exception:
            return dict(result, category='model_unavailable')
        if not isinstance(reply, dict) or reply.get('model_instance_id', reply.get('model')) != instance:
            return dict(result, category='model_mismatch')
        stats = reply.get('stats')
        tokens = stats.get('total_output_tokens') if isinstance(stats, dict) else None
        if (reply.get('status', 'completed') != 'completed' or type(tokens) is not int
                or not 0 < tokens < 1800
                or reply.get('stop_reason') not in (None, 'stop', 'eos', 'eos_token', 'completed', 'stop_sequence')):
            return dict(result, category='incomplete')
        output = reply.get('output')
        if (not isinstance(output, list)
                or any(not isinstance(x, dict) or x.get('type') not in ('message', 'reasoning') for x in output)):
            return dict(result, category='invalid_response')
        messages = [x.get('content') for x in output if x['type'] == 'message']
        if len(messages) != 1:
            return dict(result, category='ambiguous_response')
        try:
            ordered = _result(messages[0], labels)
        except (ValueError, TypeError, RecursionError):
            result['formatMisses'] += 1
            continue
        return dict(result, status='complete', priorities=ordered, repaired=bool(attempt))
    return dict(result, category='invalid_format')


def local_review(summary, running, request):
    """Use the runner's existing device-local LM Studio route, never load a model."""
    expected = 'qwen/qwen4-35b-a3b'

    def pin():
        rows = running()
        if len(rows) != 1:
            raise ValueError()
        row = rows[0]
        name = row['identifier']
        if (not name or row['modelKey'] != expected or row['status'] != 'idle'
                or row['type'] != 'llm' or row.get('deviceIdentifier') is not None
                or row.get('queued') or row.get('engineConfigFileEnabled')):
            raise ValueError()
        matches = [m for m in request('models', None)['models']
                   for item in m.get('loaded_instances', []) if item.get('id') == name]
        if (len(matches) != 1 or matches[0]['key'] != expected
                or 'high' not in matches[0]['capabilities']['reasoning']['allowed_options']):
            raise ValueError()
        return name

    try:
        instance = pin()
    except Exception:
        return review(summary, None, None)

    def infer(body):
        if pin() != instance:
            raise ValueError()
        response = request('chat', body)
        if pin() != instance:
            raise ValueError()
        return response

    return review(summary, instance, infer)


def sidecar(summary, args):
    """Run as a separate optional process on the approved Mac, never as a sampler."""
    from pathlib import Path
    manifest = Path(__file__).resolve().parents[1] / 'app.json'
    if (not isinstance(summary, dict) or summary.get('version') != json.loads(manifest.read_bytes())['version']):
        return {'status': 'unavailable', 'category': 'wrong_version', 'attempts': 0}
    if args == ['--check']:
        return {'status': 'projected', 'categories': categories(summary), 'attempts': 0}
    if args != ['--local-review']:
        return {'status': 'unavailable', 'category': 'disabled', 'attempts': 0}

    import http.client
    import subprocess
    cli = Path.home() / '.lmstudio' / 'bin' / 'lms'

    def running():
        raw = subprocess.check_output([str(cli), 'ps', '--json'], stdin=subprocess.DEVNULL,
                                      stderr=subprocess.DEVNULL, timeout=8)
        return json.loads(raw)

    def request(endpoint, body):
        if (endpoint, body is None) not in (('models', True), ('chat', False)):
            raise ValueError()
        conn = http.client.HTTPConnection('127.0.0.1', 1234, timeout=90 if body else 8)
        try:
            conn.request('POST' if body else 'GET', '/api/v1/' + endpoint,
                         json.dumps(body).encode() if body else None, {'Content-Type': 'application/json'})
            res = conn.getresponse()
            if res.status != 200:
                raise ValueError()
            data = res.read(1048577)
            if len(data) > 1048576:
                raise ValueError()
            return json.loads(data, object_pairs_hook=_unique_object)
        finally:
            conn.close()

    return local_review(summary, running, request)


if __name__ == '__main__':
    import sys
    try:
        raw_input = sys.stdin.buffer.read(262145)
        if len(raw_input) > 262144:
            raise ValueError()
        result = sidecar(json.loads(raw_input, object_pairs_hook=_unique_object), sys.argv[1:])
    except Exception:
        result = {'status': 'unavailable', 'category': 'invalid_projection', 'attempts': 0}
    print(json.dumps(result, separators=(',', ':')))
