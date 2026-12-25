"""
================================================================================
BIOMEXA AI ENGINE - Flask API for Drug Effectiveness Analysis
================================================================================
This file runs as a separate service that your Node.js backend calls.
It analyzes patient vitals, adherence, and symptoms to calculate:
- Effectiveness Score (0-100)
- Risk Label (Low / Moderate / High / Critical)
- Clinical Insights
- Treatment Recommendations
================================================================================
"""

from flask import Flask, request, jsonify
from flask_cors import CORS
import pandas as pd
import numpy as np
from datetime import datetime, timedelta
from collections import Counter
import json

app = Flask(__name__)
CORS(app)

# ============================================================
# SECTION 1: DATA MODELS
# ============================================================

class PatientData:
    def __init__(self, patient_id, drug_name, drug_dose, drug_schedule, 
                 baseline_bp, baseline_glucose, baseline_temp,
                 pre_medical_history, baseline_blood_test):
        self.patient_id = patient_id
        self.drug_name = drug_name
        self.drug_dose = drug_dose
        self.drug_schedule = drug_schedule
        self.baseline = {
            'bp_systolic': baseline_bp[0],
            'bp_diastolic': baseline_bp[1],
            'glucose': baseline_glucose,
            'temperature': baseline_temp
        }
        self.pre_medical_history = pre_medical_history
        self.baseline_blood_test = baseline_blood_test
        self.daily_logs = []
        self.blood_test_15day = None

    def add_daily_log(self, date, adherence_status, vitals, symptoms):
        self.daily_logs.append({
            'date': date,
            'adherence': adherence_status,
            'bp_systolic': vitals.get('bp_systolic'),
            'bp_diastolic': vitals.get('bp_diastolic'),
            'glucose': vitals.get('glucose'),
            'temperature': vitals.get('temperature'),
            'symptoms': symptoms
        })

    def add_15day_blood_test(self, blood_test):
        self.blood_test_15day = blood_test

# ============================================================
# SECTION 2: ADHERENCE SCORING ENGINE
# ============================================================

class AdherenceScorer:
    def calculate(self, daily_logs, drug_schedule):
        # Each daily_log entry is ONE scheduled dose (the backend sends one entry per dose, for
        # every reminder time of every medicine). This used to multiply by the number of
        # distinct reminder times as well, counting each dose several times over — a patient
        # who took 20 of 22 doses was reported at 30.3% (20/66) instead of 90.9% (20/22).
        daily_logs = [log for log in daily_logs if log['adherence'] != 'vitals_only']
        total_doses_expected = len(daily_logs)
        taken_count = sum(1 for log in daily_logs if log['adherence'] == 'taken')
        missed_count = sum(1 for log in daily_logs if log['adherence'] == 'not_taken')
        delayed_count = sum(1 for log in daily_logs if log['adherence'] == 'remind_later')

        weighted_taken = taken_count + (delayed_count * 0.5)
        adherence_rate = (weighted_taken / total_doses_expected) * 100 if total_doses_expected > 0 else 0

        consecutive_missed = self._find_consecutive_missed(daily_logs)

        weekend_misses = sum(1 for log in daily_logs 
                           if log['adherence'] == 'not_taken' 
                           and datetime.strptime(log['date'], "%Y-%m-%d").weekday() >= 5)

        return {
            # Whole number, rounded half-up like every other screen (18 of 47 = 38%).
            'adherence_rate': int(adherence_rate + 0.5),
            'doses_taken': taken_count,
            'doses_missed': missed_count,
            'doses_delayed': delayed_count,
            'total_expected': total_doses_expected,
            'consecutive_missed_streak': consecutive_missed,
            'weekend_misses': weekend_misses,
            'adherence_category': self._categorize(adherence_rate),
            'risk_flag': adherence_rate < 80,
            'intervention_needed': adherence_rate < 70 or consecutive_missed >= 2
        }

    def _find_consecutive_missed(self, daily_logs):
        max_streak = 0
        current_streak = 0
        for log in daily_logs:
            if log['adherence'] == 'not_taken':
                current_streak += 1
                max_streak = max(max_streak, current_streak)
            else:
                current_streak = 0
        return max_streak

    def _categorize(self, rate):
        if rate >= 95: return 'Excellent'
        elif rate >= 80: return 'Good'
        elif rate >= 60: return 'Fair'
        else: return 'Poor'

# ============================================================
# SECTION 3: TREATMENT EFFECTIVENESS ANALYZER
# ============================================================

class EffectivenessAnalyzer:
    def __init__(self, drug_indication):
        self.indication = drug_indication
        self.targets = self._set_targets()

    def _set_targets(self):
        targets = {
            # Same ranges as vitals/calibration.js (VITAL_TARGETS), so the report and the charts
            # agree. The old 120–140 / 80–90 band scored well-controlled BP (e.g. 115/75) as
            # "out of range" and pulled the effectiveness score down for doing well.
            'hypertension': {
                'bp_systolic': {'target': 120, 'acceptable_range': [90, 139]},
                'bp_diastolic': {'target': 80, 'acceptable_range': [60, 89]}
            },
            'diabetes': {
                'glucose': {'target': 140, 'acceptable_range': [70, 180]}
            },
            'infection': {
                'temperature': {'target': 98.6, 'acceptable_range': [97, 99.5]}
            }
        }
        if self.indication == 'general':
            # Assess every vital the patient actually logs — a report must never call dangerous
            # blood sugar "stable" just because the medicine was assumed to be for BP.
            return {**targets['hypertension'], **targets['diabetes']}
        return targets.get(self.indication, {})

    def analyze(self, patient_data, adherence_report, symptoms_tracked=True):
        self.symptoms_tracked = symptoms_tracked
        daily_logs = patient_data.daily_logs
        baseline = patient_data.baseline

        if len(daily_logs) == 0:
            return {"error": "No daily data available"}

        trends = self._calculate_trends(daily_logs, baseline)
        symptom_analysis = self._analyze_symptoms(daily_logs)
        target_achievement = self._calculate_target_achievement(daily_logs)
        effectiveness_score = self._calculate_effectiveness_score(
            trends, target_achievement, symptom_analysis, adherence_report
        )
        insights = self._generate_insights(
            trends, target_achievement, symptom_analysis, adherence_report, patient_data
        )
        recommendations = self._generate_recommendations(
            effectiveness_score, trends, adherence_report, patient_data
        )

        return {
            'patient_id': patient_data.patient_id,
            'drug_name': patient_data.drug_name,
            'course_duration_days': len({log['date'] for log in daily_logs if log['adherence'] != 'vitals_only'}),
            'doses_tracked': sum(1 for log in daily_logs if log['adherence'] != 'vitals_only'),
            'effectiveness_score': None if effectiveness_score is None else round(effectiveness_score),
            'effectiveness_category': self._categorize_effectiveness(effectiveness_score),
            'adherence_summary': adherence_report,
            'vital_trends': trends,
            'target_achievement': target_achievement,
            'enough_readings': effectiveness_score is not None,
            'symptom_analysis': symptom_analysis,
            'clinical_insights': insights,
            'treatment_recommendations': recommendations,
            'blood_test_comparison': self._compare_blood_tests(patient_data)
        }

    # Normal band per vital (matches vitals/calibration.js) and the smallest change that counts as
    # real movement rather than measurement noise.
    TREND_BANDS = {
        'bp_systolic': (90, 139, 5), 'bp_diastolic': (60, 89, 3),
        'glucose': (70, 180, 10), 'temperature': (97, 99.5, 0.3)
    }

    @staticmethod
    def _day_index(date_str, first):
        try:
            return (datetime.strptime(date_str, "%Y-%m-%d") - first).days
        except (TypeError, ValueError):
            return None

    def _calculate_trends(self, daily_logs, baseline):
        results = {}
        vitals_to_track = ['bp_systolic', 'bp_diastolic', 'glucose', 'temperature']

        for vital in vitals_to_track:
            pts = [(log.get('date'), log[vital]) for log in daily_logs if log.get(vital) is not None]
            values = [v for _, v in pts]
            if len(values) >= 2:
                # Slope against real calendar days (readings are irregular — three readings on
                # one day and none for a week must not look like a three-day trend).
                try:
                    first_day = min(datetime.strptime(d, "%Y-%m-%d") for d, _ in pts)
                    x = np.array([self._day_index(d, first_day) for d, _ in pts], dtype=float)
                except (TypeError, ValueError):
                    x = np.arange(len(values), dtype=float)
                slope = np.polyfit(x, values, 1)[0] if np.ptp(x) > 0 else 0.0

                baseline_val = baseline.get(vital)
                if baseline_val:
                    pct_change = ((values[-1] - baseline_val) / baseline_val) * 100
                    absolute_change = values[-1] - baseline_val
                else:
                    pct_change = 0
                    absolute_change = 0

                cv = (np.std(values) / np.mean(values)) * 100 if np.mean(values) != 0 else 0
                avg_value = np.mean(values)

                trend_dir = self._get_trend_direction(vital, values)

                results[vital] = {
                    'slope_per_day': round(float(slope), 4),
                    'trend_direction': trend_dir,
                    'baseline_value': baseline_val,
                    'latest_value': round(values[-1], 2),
                    'average_value': round(avg_value, 2),
                    'absolute_change': round(absolute_change, 2),
                    'percent_change': round(pct_change, 2),
                    'variability_cv': round(cv, 2),
                    'min_value': round(min(values), 2),
                    'max_value': round(max(values), 2)
                }

        return results

    def _get_trend_direction(self, vital, values):
        """Improving = moving toward the normal band; worsening = moving away from it.
        Compares the first few readings with the last few, so one odd reading can't flip it.
        Low BP falling further is worsening, not improving."""
        band = self.TREND_BANDS.get(vital)
        if not band or len(values) < 2:
            return 'stable'
        lo, hi, tol = band
        dist = lambda v: (lo - v) if v < lo else (v - hi) if v > hi else 0.0
        k = max(1, min(3, len(values) // 2))
        start = float(np.mean(values[:k]))
        end = float(np.mean(values[-k:]))
        d0, d1 = dist(start), dist(end)
        if d1 < d0 - tol: return 'improving'
        if d1 > d0 + tol: return 'worsening'
        return 'stable'

    def _analyze_symptoms(self, daily_logs):
        all_symptoms = []
        symptom_by_day = {}

        for log in daily_logs:
            day_symptoms = log.get('symptoms', [])
            symptom_by_day[log['date']] = day_symptoms
            all_symptoms.extend(day_symptoms)

        symptom_freq = Counter(all_symptoms)

        severe_symptoms = ['chest_pain', 'difficulty_breathing', 'severe_headache', 
                          'fainting', 'severe_rash', 'swelling', 'anaphylaxis']
        moderate_symptoms = ['nausea', 'dizziness', 'fatigue', 'mild_rash', 
                            'stomach_pain', 'insomnia', 'dry_cough']

        severity_score = 0
        for symptom in all_symptoms:
            if symptom in severe_symptoms: severity_score += 3
            elif symptom in moderate_symptoms: severity_score += 1

        early_days = list(symptom_by_day.keys())[:5]
        late_days = list(symptom_by_day.keys())[-5:]
        early_symptoms = sum(len(symptom_by_day.get(d, [])) for d in early_days)
        late_symptoms = sum(len(symptom_by_day.get(d, [])) for d in late_days)

        symptom_trend = 'decreasing' if late_symptoms < early_symptoms else 'increasing' if late_symptoms > early_symptoms else 'stable'

        return {
            'total_symptom_reports': len(all_symptoms),
            'unique_symptoms': list(symptom_freq.keys()),
            'symptom_frequency': dict(symptom_freq),
            'severity_score': severity_score,
            'symptom_trend': symptom_trend,
            'adverse_event_flag': any(s in severe_symptoms for s in all_symptoms),
            'early_vs_late_ratio': round(early_symptoms / max(late_symptoms, 1), 2)
        }

    def _calculate_target_achievement(self, daily_logs):
        achievement = {}
        for vital, target_info in self.targets.items():
            values = [log[vital] for log in daily_logs if log[vital] is not None]
            if not values: continue

            target = target_info['target']
            low, high = target_info['acceptable_range']

            in_range_count = sum(1 for v in values if low <= v <= high)
            in_range_pct = (in_range_count / len(values)) * 100

            first_in_range = next((i for i, v in enumerate(values) if low <= v <= high), None)

            achievement[vital] = {
                'target_value': target,
                'acceptable_range': [low, high],
                'time_in_range_percent': round(in_range_pct, 2),
                'days_to_first_in_range': first_in_range + 1 if first_in_range is not None else None,
                'average_deviation_from_target': round(np.mean([abs(v - target) for v in values]), 2)
            }

        return achievement

    def _calculate_effectiveness_score(self, trends, target_achievement, symptom_analysis, adherence_report):
        # Effectiveness can only be judged from real readings. This used to fill in a made-up 50
        # for "target" and 50 for "trend" when nothing was logged, so a patient with no readings
        # still got a score (54.17) and advice to consider another therapy. At least two readings
        # of BP or blood sugar are needed; otherwise there is no score.
        if not any(v in trends for v in self.targets):
            return None

        if target_achievement:
            target_scores = [a['time_in_range_percent'] for a in target_achievement.values()]
            target_score = np.mean(target_scores)
        else:
            target_score = 50

        trend_scores = []
        for vital, trend_data in trends.items():
            band = self.TREND_BANDS.get(vital)
            settled_in_range = band and band[0] <= trend_data['latest_value'] <= band[1]
            if trend_data['trend_direction'] == 'improving': trend_scores.append(90)
            # Holding steady inside the normal band is a good result, not a middling one.
            elif trend_data['trend_direction'] == 'stable': trend_scores.append(85 if settled_in_range else 60)
            else: trend_scores.append(25)
        trend_score = np.mean(trend_scores) if trend_scores else 50

        adherence_score = adherence_report['adherence_rate']

        if not getattr(self, 'symptoms_tracked', True):
            # Symptoms aren't collected yet — scoring them as "no symptoms = 100" handed every
            # patient 20 free points. Re-weight the three parts we actually measure.
            effectiveness = target_score * 0.375 + trend_score * 0.375 + adherence_score * 0.25
            return min(100, max(0, effectiveness))

        severity = symptom_analysis['severity_score']
        symptom_score = max(0, 100 - (severity * 8))
        if symptom_analysis['adverse_event_flag']:
            symptom_score = max(0, symptom_score - 25)

        effectiveness = (
            target_score * 0.30 +
            trend_score * 0.30 +
            symptom_score * 0.20 +
            adherence_score * 0.20
        )

        return min(100, max(0, effectiveness))

    def _generate_insights(self, trends, target_achievement, symptom_analysis, adherence_report, patient_data):
        insights = []

        # Dangerous readings come first, whatever the averages say.
        # Taken from every reading, so a single dangerous reading is never missed.
        def extremes(vital):
            vals = [log[vital] for log in patient_data.daily_logs if log.get(vital) is not None]
            return {'min_value': min(vals), 'max_value': max(vals)} if vals else None
        g = extremes('glucose')
        if g and g['max_value'] >= 300:
            insights.append(f"URGENT — VERY HIGH BLOOD SUGAR: reached {g['max_value']:g} mg/dL. Needs prompt medical review.")
        if g and g['min_value'] < 70:
            insights.append(f"URGENT — LOW BLOOD SUGAR: fell to {g['min_value']:g} mg/dL. Needs prompt medical review.")
        sbp, dbp = extremes('bp_systolic'), extremes('bp_diastolic')
        if (sbp and sbp['max_value'] >= 180) or (dbp and dbp['max_value'] >= 120):
            part = f"{sbp['max_value']:g} mmHg systolic" if sbp and sbp['max_value'] >= 180 else f"{dbp['max_value']:g} mmHg diastolic"
            insights.append(f"URGENT — VERY HIGH BLOOD PRESSURE: reached {part}. Needs prompt medical review.")

        if adherence_report['adherence_rate'] < 80:
            insights.append(f"LOW ADHERENCE ({adherence_report['adherence_rate']}%): {adherence_report['doses_taken']} of {adherence_report['total_expected']} doses confirmed. May be masking true drug effectiveness. Address before changing therapy.")
        elif adherence_report['adherence_rate'] > 95:
            insights.append(f"EXCELLENT ADHERENCE ({adherence_report['adherence_rate']}%): Reliable effectiveness assessment.")

        for vital, trend in trends.items():
            vital_name = vital.replace('_', ' ').upper()
            if trend['trend_direction'] == 'improving' and abs(trend['percent_change']) >= 2:
                insights.append(f"IMPROVING {vital_name}: {trend['percent_change']}% change from the first reading.")
            elif trend['trend_direction'] == 'worsening' and abs(trend['percent_change']) > 5:
                insights.append(f"WORSENING {vital_name}: {trend['percent_change']}% change from the first reading. Consider dose adjustment or add-on therapy.")

        for vital, achievement in target_achievement.items():
            vital_name = vital.replace('_', ' ').upper()
            if achievement['time_in_range_percent'] < 50:
                insights.append(f"POOR CONTROL ({vital_name}): In range only {achievement['time_in_range_percent']}% of time. Dose escalation or combination therapy warranted.")
            elif achievement['time_in_range_percent'] > 80:
                insights.append(f"GOOD CONTROL ({vital_name}): In range {achievement['time_in_range_percent']}% of time.")

        if symptom_analysis['adverse_event_flag']:
            insights.append("ADVERSE EVENTS: Severe symptoms reported. Evaluate for drug discontinuation.")
        if symptom_analysis['symptom_trend'] == 'increasing':
            insights.append("INCREASING SYMPTOMS: Burden growing over time. May indicate intolerance.")
        elif symptom_analysis['symptom_trend'] == 'decreasing':
            insights.append("DECREASING SYMPTOMS: Good tolerability profile emerging.")

        for vital, trend in trends.items():
            if trend['variability_cv'] > 15:
                insights.append(f"HIGH VARIABILITY ({vital.replace('_', ' ').upper()}): CV={trend['variability_cv']}%. Consider timing standardization.")

        return insights

    def _generate_recommendations(self, effectiveness_score, trends, adherence_report, patient_data):
        recommendations = []

        if effectiveness_score is None:
            recommendations.append("LOG READINGS: Not enough BP or blood sugar readings to judge how well the treatment is working.")
        elif effectiveness_score >= 80:
            recommendations.append("CONTINUE: Drug is highly effective. Maintain current regimen.")
        elif effectiveness_score >= 60:
            recommendations.append("OPTIMIZE: Partial response. Consider dose escalation or adherence reinforcement.")
        else:
            recommendations.append("REASSESS: Limited effectiveness. Evaluate alternative therapy or combination approach.")

        if adherence_report['intervention_needed']:
            recommendations.append("ADHERENCE PROGRAM: Deploy enhanced reminders, pill packaging, or caregiver alerts.")

        for vital, trend in trends.items():
            if trend['trend_direction'] == 'worsening':
                if vital == 'bp_systolic' and trend['latest_value'] > 140:
                    recommendations.append(f"BP CONTROL: Current {trend['latest_value']} mmHg. Consider dose increase or add ARB/ACE-i.")
                elif vital == 'glucose' and trend['latest_value'] > 180:
                    recommendations.append(f"GLYCEMIC CONTROL: Current {trend['latest_value']} mg/dL. Consider dose increase or add metformin.")

        if patient_data.blood_test_15day:
            recommendations.append("REVIEW LABS: Check renal function, liver enzymes, and drug-specific safety markers.")

        return recommendations

    def _compare_blood_tests(self, patient_data):
        if not patient_data.blood_test_15day or not patient_data.baseline_blood_test:
            return {"available": False}

        comparison = {"available": True, "parameters": {}}

        for param in ['creatinine', 'alt', 'ast', 'wbc', 'hemoglobin', 'platelets']:
            baseline_val = patient_data.baseline_blood_test.get(param)
            day15_val = patient_data.blood_test_15day.get(param)

            if baseline_val and day15_val:
                pct_change = ((day15_val - baseline_val) / baseline_val) * 100
                comparison["parameters"][param] = {
                    'baseline': baseline_val,
                    'day15': day15_val,
                    'percent_change': round(pct_change, 2),
                    'flag': 'significant' if abs(pct_change) > 20 else 'stable'
                }

        return comparison

    def _categorize_effectiveness(self, score):
        if score is None: return 'Not enough readings'
        if score >= 85: return 'Highly Effective'
        elif score >= 70: return 'Moderately Effective'
        elif score >= 50: return 'Partially Effective'
        elif score >= 30: return 'Minimally Effective'
        else: return 'Not Effective'


# ============================================================
# SECTION 4: RISK CALCULATOR
# ============================================================

def calculate_risk_label(effectiveness_score, adherence_rate, adverse_events):
    """Simple risk stratification for dashboard display."""
    if effectiveness_score is None:
        # No readings to judge: the label reflects adherence only.
        effectiveness_score = 100
    if adverse_events and effectiveness_score < 50:
        return {"label": "CRITICAL", "color": "#ef4444", "priority": 1}
    elif effectiveness_score < 40 or adherence_rate < 50:
        return {"label": "HIGH RISK", "color": "#f39c12", "priority": 2}
    elif effectiveness_score < 65 or adherence_rate < 75:
        return {"label": "MODERATE", "color": "#fbbf24", "priority": 3}
    else:
        return {"label": "LOW RISK", "color": "#10b981", "priority": 4}


# ============================================================
# SECTION 5: API ENDPOINTS
# ============================================================

@app.route('/health', methods=['GET'])
def health():
    return jsonify({"status": "AI Engine OK", "timestamp": datetime.now().isoformat()})

@app.route('/analyze', methods=['POST'])
def analyze():
    """
    Main analysis endpoint.
    Expects JSON with patient data, daily logs, and dose history.
    Returns effectiveness score, risk label, insights, and recommendations.
    """
    try:
        data = request.get_json()

        # Extract patient info
        patient_info = data.get('patient', {})
        daily_logs_raw = data.get('daily_logs', [])
        dose_history = data.get('dose_history', [])
        indication = data.get('indication', 'hypertension')

        # Build patient data object
        patient = PatientData(
            patient_id=patient_info.get('id', 'unknown'),
            drug_name=patient_info.get('drug_name', 'Unknown Drug'),
            drug_dose=patient_info.get('drug_dose', '5mg'),
            drug_schedule=patient_info.get('schedule', ['08:00']),
            baseline_bp=patient_info.get('baseline_bp', [140, 90]),
            baseline_glucose=patient_info.get('baseline_glucose', 110),
            baseline_temp=patient_info.get('baseline_temp', 98.6),
            pre_medical_history=patient_info.get('history', []),
            baseline_blood_test=patient_info.get('baseline_blood_test', {})
        )

        # Convert dose history to daily logs format
        for dose in dose_history:
            patient.add_daily_log(
                date=dose.get('date', datetime.now().strftime('%Y-%m-%d')),
                adherence_status=dose.get('status', 'taken'),
                vitals=dose.get('vitals', {}),
                symptoms=dose.get('symptoms', [])
            )

        # Run analysis
        scorer = AdherenceScorer()
        adherence = scorer.calculate(patient.daily_logs, patient.drug_schedule)

        analyzer = EffectivenessAnalyzer(drug_indication=indication)
        result = analyzer.analyze(patient, adherence, symptoms_tracked=data.get('symptoms_tracked', True))

        # Add risk label
        risk = calculate_risk_label(
            result['effectiveness_score'],
            adherence['adherence_rate'],
            result['symptom_analysis']['adverse_event_flag']
        )
        result['risk_label'] = risk

        # Simplified dashboard data
        dashboard_data = {
            'effectiveness_score': result['effectiveness_score'],
            'effectiveness_category': result['effectiveness_category'],
            'risk_label': risk,
            'adherence_rate': adherence['adherence_rate'],
            'adherence_category': adherence['adherence_category'],
            'doses_taken': adherence['doses_taken'],
            'doses_missed': adherence['doses_missed'],
            'intervention_needed': adherence['intervention_needed'],
            'top_insights': result['clinical_insights'][:3],
            'top_recommendations': result['treatment_recommendations'][:3],
            'symptom_trend': result['symptom_analysis']['symptom_trend'],
            'adverse_event_flag': result['symptom_analysis']['adverse_event_flag'],
            'vital_summary': {
                k: {
                    'trend': v['trend_direction'],
                    'latest': v['latest_value'],
                    'change': v['percent_change']
                }
                for k, v in result['vital_trends'].items()
            }
        }

        return jsonify({
            "success": True,
            "full_report": result,
            "dashboard": dashboard_data
        })

    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route('/quick-risk', methods=['POST'])
def quick_risk():
    """
    Quick risk assessment from basic stats.
    Expects: { adherence_rate, missed_doses, symptoms_count }
    """
    try:
        data = request.get_json()
        adherence = data.get('adherence_rate', 100)
        missed = data.get('missed_doses', 0)
        symptoms = data.get('symptoms_count', 0)

        # Simple heuristic
        score = 100
        score -= (100 - adherence) * 0.5
        score -= missed * 3
        score -= symptoms * 2
        score = max(0, min(100, score))

        risk = calculate_risk_label(score, adherence, symptoms > 5)

        return jsonify({
            "success": True,
            "effectiveness_score": round(score, 1),
            "risk_label": risk,
            "adherence_rate": adherence
        })

    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


# ============================================================
# START SERVER
# ============================================================

if __name__ == '__main__':
    print("🧠 Biomexa AI Engine starting on port 5001...")
    print("📊 Endpoints:")
    print("   POST /analyze       - Full effectiveness analysis")
    print("   POST /quick-risk    - Quick risk assessment")
    print("   GET  /health        - Health check")
    app.run(host='0.0.0.0', port=5001, debug=False)