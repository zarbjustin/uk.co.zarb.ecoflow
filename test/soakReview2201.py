"""No LM Studio, model, collector, schedule or device I/O."""
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from stream_soak_review import categories, review, local_review, sidecar


def fixture():
    counts = dict(micro=dict(partialReports=0, positiveReports=0, coveredMs=0,
                             projectionFailures=0, singleChannelIntervals=0, roundedSkips=0),
                  battery=dict(difference500=40, powerLosses=0, sustainedRuns=0),
                  ct=dict(interruptions=0))
    return dict(startup='continuous', counter=dict(missing=0, decreases=1),
                missedThroughLast=0, late=0, failures=0, definitionsDrift=0, device='PRIVATE',
                coverage=dict(overlap=dict(both=0), groups={k: dict(counts=v) for k, v in counts.items()}))


good = '{"priorities":["decreased_counter","battery_delta"]}'


def response(body=good):
    return dict(model_instance_id='test', stats=dict(total_output_tokens=50),
                output=[dict(type='reasoning', content='PRIVATE'), dict(type='message', content=body)])


class Review(unittest.TestCase):
    def test_energy_and_supplier_review_is_labels_only(self):
        sample=fixture()
        sample['version']='2.20.6'
        self.assertIn('meter_unverified',categories(sample))
        study=dict(spanMs=60000,coveredMs=54000,uncoveredMs=6000,tailMs=5000,
                   unverified=0,series=123456,private='PRIVATE')
        sample['coverage']['intervals']={'accounting':study}
        sample['supplierReview']={'imported':dict(direction='imported',summary=dict(differenceWh=-335))}
        expected=['battery_delta','decreased_counter','meter_open_tail','meter_uncounted_time',
                  'supplier_exported_unverified','supplier_imported_difference']
        self.assertEqual(categories(sample),expected)
        payloads=[]
        def mock(request):
            payloads.append(request)
            return response(json.dumps({'priorities':expected}))
        self.assertEqual(review(sample,'test',mock)['priorities'],expected)
        for key in ['123456','PRIVATE','335','6000']:
            self.assertNotIn(key,json.dumps(payloads))
        study['uncoveredMs']=0
        self.assertEqual(review(sample,'test',self.fail)['category'],'invalid_projection')


    def test_format_repair_uses_only_identical_categories(self):
        for body in ['not json PRIVATE', '[]', '{"priorities":["battery_delta","battery_delta"]}',
                     '{"priorities":[],' + good[1:], good[:-1] + ',"extra":1}', 'null', '{}', ' '*2050]:
            requests = []
            sample = fixture()
            before = json.dumps(sample)

            def infer(packet):
                requests.append(packet)
                return response(body if len(requests) == 1 else good)

            result = review(sample, 'test', infer)
            self.assertEqual(result['priorities'], json.loads(good)['priorities'])
            self.assertEqual((result['attempts'], result['formatMisses'], result['repaired']), (2, 1, True))
            self.assertEqual(json.dumps(sample), before)
            for req in requests:
                self.assertTrue(req['input'].endswith('["battery_delta","decreased_counter"]'))
                self.assertFalse(req['stream'] or req['store'])
                self.assertEqual(req['reasoning'], 'high')
            self.assertNotIn('PRIVATE', json.dumps([requests, result]))

    def test_attempt_limit_and_non_format_errors(self):
        for status, value, expected in [
            ('invalid_format', response('wrong'), 2),
            ('model_mismatch', dict(response(), model_instance_id='other'), 1),
            ('incomplete', dict(response(), stop_reason='length'), 1),
            ('ambiguous_response', dict(response(), output=response()['output']*2), 1),
            ('invalid_response', dict(response(), output=[{'type':'tool_call'}]), 1),
        ]:
            r = review(fixture(), 'test', lambda _: value)
            self.assertEqual((r['attempts'], r['category']), (expected, status))
            self.assertNotIn('priorities', r)
        self.assertEqual(review(fixture(), None, None)['attempts'], 0)
        self.assertEqual(review({}, 'test', lambda _: self.fail())['category'], 'invalid_projection')
        def unavailable(_):
            raise TimeoutError('PRIVATE')
        self.assertEqual(review(fixture(), 'test', unavailable)['category'], 'model_unavailable')

    def test_dry_projection_pins_version_and_does_not_load_any_model(self):
        v = json.loads((Path(__file__).resolve().parents[1] / 'app.json').read_bytes())['version']
        packet = dict(fixture(), version=v)
        self.assertEqual(sidecar(packet, ['--check']), dict(
            status='projected', categories=['battery_delta', 'decreased_counter', 'meter_unverified'], attempts=0))
        self.assertEqual(sidecar(packet, [])['category'], 'disabled')
        self.assertEqual(sidecar(dict(packet, version='2.17.6'), ['--local-review'])['category'], 'wrong_version')

    def test_device_pin_before_and_after_every_call(self):
        model = 'qwen/qwen4-35b-a3b'
        row = dict(modelKey=model, identifier='test', status='idle', type='llm')
        requests = []

        def rpc(endpoint, body):
            if endpoint == 'models':
                return {'models':[dict(key=model, loaded_instances=[dict(id='test')],
                                       capabilities=dict(reasoning=dict(allowed_options=['high'])))]}
            self.assertEqual(endpoint, 'chat')
            requests.append(body)
            return response('x' if len(requests) == 1 else good)

        for devices in [[], [row,row], [dict(row, deviceIdentifier='bridge')], [dict(row, status='busy')]]:
            self.assertEqual(local_review(fixture(), lambda:devices, rpc)['attempts'], 0)
        self.assertFalse(requests)
        first = local_review(fixture(), lambda:[row], rpc)
        self.assertTrue(first['repaired'])
        requests.clear()
        pins = iter([[row],[row],[row],[]])
        result = local_review(fixture(), lambda:next(pins), rpc)
        self.assertEqual(result['category'], 'model_unavailable')
        self.assertEqual(len(requests), 1)


if __name__ == '__main__':
    unittest.main()
