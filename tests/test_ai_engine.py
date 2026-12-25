"""Run with: python3 -m unittest tests/test_ai_engine.py"""
import os, sys, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from ai_engine import app

NONE = dict(bp_systolic=None, bp_diastolic=None, glucose=None, temperature=None)

def run(statuses, vitals=()):
    hist = [dict(date=f"2026-11-{i % 28 + 1:02d}", status=s, vitals=NONE, symptoms=[]) for i, s in enumerate(statuses)]
    hist += [dict(date=f"2026-11-{i + 1:02d}", status='vitals_only', vitals={**NONE, **v}, symptoms=[]) for i, v in enumerate(vitals)]
    r = app.test_client().post('/analyze', json=dict(
        patient=dict(id='x', drug_name='X', baseline_bp=[None, None], baseline_glucose=None, baseline_temp=None),
        dose_history=hist, indication='general', symptoms_tracked=False)).get_json()
    assert r['success'], r
    return r['full_report'], r['dashboard']

class Engine(unittest.TestCase):
    def test_no_readings_means_no_score(self):
        full, dash = run(['taken'] * 18 + ['not_taken'] * 29)
        self.assertIsNone(full['effectiveness_score'])
        self.assertEqual(full['effectiveness_category'], 'Not enough readings')
        self.assertEqual(dash['adherence_rate'], 38)
        self.assertEqual(dash['risk_label']['label'], 'HIGH RISK')
        self.assertFalse(any('REASSESS' in x for x in full['treatment_recommendations']))

    def test_one_reading_no_score_but_danger_is_flagged(self):
        full, _ = run(['taken'] * 5, [dict(glucose=450)])
        self.assertIsNone(full['effectiveness_score'])
        self.assertTrue(any('VERY HIGH BLOOD SUGAR' in x for x in full['clinical_insights']))

    def test_score_with_readings(self):
        full, _ = run(['taken'] * 9 + ['not_taken'], [dict(bp_systolic=120, bp_diastolic=80)] * 3)
        # 100% in target * .375 + steady in range 85 * .375 + 90% adherence * .25
        self.assertEqual(full['effectiveness_score'], 92)

if __name__ == '__main__':
    unittest.main()
