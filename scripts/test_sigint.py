#!/usr/bin/env python3
"""Unit tests for sigint.py — no dongle, no network, no model.

The tool's whole value is that it does not guess: a floor must survive a loud
carrier, a one-bin spike must not become an emission, a bearing must be refused
when the headings disagree, and a distance must be a band. The fixtures below
hold those apart, plus the band plan's specificity order and the folding of a
model's prose onto the closed vocabulary.

Run: python3 scripts/test_sigint.py   (or via .githooks/pre-push)
"""

import importlib.util
import io
import json
import os
import unittest
import unittest.mock

HERE = os.path.dirname(os.path.abspath(__file__))
_SPEC = importlib.util.spec_from_file_location("sigint", os.path.join(HERE, "sigint.py"))
sig = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(sig)

PLAN = sig.load_bandplan(os.path.join(HERE, "sigint-bandplan.json"))


def csv_row(lo, step, db, stamp="2026-11-23 10:00:00"):
    values = ",".join(f"{value:.1f}" for value in db)
    date, clock = stamp.split(" ")
    return f"{date}, {clock}, {lo}, {lo + step * len(db)}, {step}, 20, {values}"


def sweep_of(db, lo=88_000_000, step=25_000):
    return sig.build_sweep(sig.parse_rtl_power(csv_row(lo, step, db)))


class FreqTests(unittest.TestCase):
    def test_the_shapes_a_person_types(self):
        self.assertEqual(sig.parse_freq("88M"), 88_000_000)
        self.assertEqual(sig.parse_freq("101.5MHz"), 101_500_000)
        self.assertEqual(sig.parse_freq("1090000000"), 1_090_000_000)
        self.assertEqual(sig.parse_freq("2.4G"), 2_400_000_000)
        self.assertEqual(sig.parse_freq("25k"), 25_000)

    def test_a_range_is_low_colon_high(self):
        self.assertEqual(sig.parse_range("88M:108M"), (88_000_000, 108_000_000))
        with self.assertRaises(ValueError):
            sig.parse_range("108M:88M")
        with self.assertRaises(ValueError):
            sig.parse_range("88M")


class ParseTests(unittest.TestCase):
    def test_a_row_becomes_geometry_and_bins(self):
        rows = sig.parse_rtl_power(csv_row(88_000_000, 25_000, [-40, -41, -39]))
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["lo"], 88_000_000)
        self.assertEqual(rows[0]["step"], 25_000)
        self.assertEqual(rows[0]["db"], [-40.0, -41.0, -39.0])
        self.assertEqual(rows[0]["samples"], 20)

    def test_a_comment_and_a_short_line_are_skipped(self):
        text = "# clock, Hz low, Hz high\nx,y\n" + csv_row(88_000_000, 25_000, [-40])
        self.assertEqual(len(sig.parse_rtl_power(text)), 1)

    def test_rows_sharing_geometry_are_averaged(self):
        text = csv_row(88_000_000, 25_000, [-40, -40]) + "\n" + csv_row(
            88_000_000, 25_000, [-30, -50]
        )
        sweep = sig.build_sweep(sig.parse_rtl_power(text))
        self.assertEqual(sweep["rows"], 2)
        self.assertEqual(sweep["db"], [-35.0, -45.0])

    def test_every_tuner_window_is_stitched_into_one_sweep(self):
        # rtl_power logs 2.5 MHz windows; a 20 MHz request is 8 of them, and
        # keeping one window reported a quarter of the band (bench 2026-11-23).
        text = csv_row(88_000_000, 25_000, [-40, -41]) + "\n" + csv_row(
            88_050_000, 25_000, [-60, -61, -62, -63]
        )
        sweep = sig.build_sweep(sig.parse_rtl_power(text))
        self.assertEqual(sweep["lo"], 88_000_000)
        self.assertEqual(sweep["hi"], 88_150_000)
        self.assertEqual(len(sweep["db"]), 6)
        self.assertEqual(sweep["db"][:2], [-40.0, -41.0])
        self.assertEqual(sweep["db"][2], -60.0)
        self.assertEqual(sweep["windows"], 2)

    def test_a_cell_no_window_covered_is_no_data_not_quiet(self):
        text = csv_row(88_000_000, 25_000, [-40] * 8) + "\n" + csv_row(
            88_400_000, 25_000, [-40] * 8
        )
        sweep = sig.build_sweep(sig.parse_rtl_power(text))
        self.assertEqual(len(sweep["db"]), 24)
        self.assertIsNone(sweep["db"][8])
        self.assertIsNone(sweep["db"][15])
        # A None must not become an emission, and must not move the floor.
        emissions, floor, _, _ = sig.find_emissions(sweep)
        self.assertEqual(emissions, [])
        self.assertLess(floor, -30)


class DetectionTests(unittest.TestCase):
    def test_the_floor_is_a_median_so_a_carrier_cannot_move_it(self):
        floor, sigma = sig.noise_floor([-70, -71, -69, -70, -70, -72, -69, -71, -20])
        self.assertAlmostEqual(floor, -70.0, places=1)
        self.assertGreater(sigma, 0.0)

    def test_the_spread_comes_from_the_quiet_side_not_the_carriers(self):
        # An occupied band's carriers must not count as noise, or the
        # threshold climbs until the stations themselves are hidden.
        quiet = [-90, -90, -90, -90, -90, -90, -90, -90]
        loud = [-20, -18, -25, -15]
        floor, sigma = sig.noise_floor(quiet + loud)
        self.assertAlmostEqual(floor, -90.0, places=1)
        self.assertLess(sigma, 1.0)

    def test_too_few_bins_is_an_error_not_a_floor(self):
        with self.assertRaises(ValueError):
            sig.noise_floor([-70, -71, -69])

    def test_a_wide_carrier_is_one_emission_with_a_centre_and_width(self):
        db = [-70.0] * 20 + [-55.0, -30.0, -30.0, -32.0] + [-70.0] * 20
        sweep = sweep_of(db, lo=100_000_000, step=25_000)
        emissions, _, _, _ = sig.find_emissions(sweep)
        self.assertEqual(len(emissions), 1)
        emission = emissions[0]
        self.assertEqual(emission["bandwidth_hz"], 4 * 25_000)
        self.assertEqual(emission["freq_hz"], 100_000_000 + (20 + 2) * 25_000)
        self.assertGreater(emission["snr_db"], 39)

    def test_a_one_bin_spike_is_not_an_emission(self):
        db = [-70.0] * 10 + [-10.0] + [-70.0] * 10
        sweep = sweep_of(db)
        emissions, _, _, _ = sig.find_emissions(sweep, min_bins=2)
        self.assertEqual(emissions, [])

    def test_a_noisy_sweep_raises_its_own_threshold(self):
        # Every other bin swings wildly: a fixed 6 dB would report the noise.
        db = []
        for index in range(40):
            db.append(-40.0 if index % 2 else -80.0)
        sweep = sweep_of(db)
        emissions, _, sigma, threshold = sig.find_emissions(sweep, snr_min=6.0)
        self.assertGreater(sigma, 5.0)
        self.assertGreater(threshold, -40.0)
        self.assertEqual(emissions, [])

    def test_an_emission_at_the_edge_says_so(self):
        db = [-30.0, -30.0] + [-70.0] * 20
        sweep = sweep_of(db)
        emissions, _, _, _ = sig.find_emissions(sweep)
        self.assertTrue(emissions[0]["edge"])
        self.assertGreaterEqual(emissions[0]["snr_db"], 30)


class BandPlanTests(unittest.TestCase):
    def test_the_plan_is_a_closed_vocabulary(self):
        for band in PLAN["bands"]:
            self.assertIn(band["kind"], sig.KINDS, band["service"])

    def test_an_fm_station_is_broadcast(self):
        band = sig.match_band(PLAN, 101_500_000, 200_000)
        self.assertEqual(band["kind"], "broadcast_fm")

    def test_adsb_is_named_ahead_of_the_range_that_contains_it(self):
        self.assertEqual(sig.match_band(PLAN, 1_090_000_000, 1_000_000)["kind"], "adsb")
        self.assertEqual(sig.match_band(PLAN, 1_030_000_000, 1_000_000)["kind"], "radar")

    def test_a_noaa_channel_is_more_specific_than_land_mobile(self):
        band = sig.match_band(PLAN, 162_475_000, 25_000)
        self.assertEqual(band["kind"], "noaa_weather")
        self.assertIn("162.475", band["channel"])

    def test_a_gap_is_unknown_and_says_why(self):
        band = sig.match_band(PLAN, 73_000_000, 25_000)
        self.assertEqual(band["kind"], "unknown")
        self.assertIn("unallocated", band["service"])

    def test_a_television_block_is_atsc(self):
        self.assertEqual(sig.match_band(PLAN, 533_000_000, 6_000_000)["kind"], "atsc_tv")

    def test_ism_and_cellular_are_not_confused(self):
        self.assertEqual(sig.match_band(PLAN, 915_000_000, 500_000)["kind"], "ism")
        self.assertEqual(
            sig.match_band(PLAN, 860_000_000, 10_000_000)["kind"], "cellular_downlink"
        )


class ModelReplyTests(unittest.TestCase):
    def test_json_in_fences_folds_onto_the_vocabulary(self):
        reply = sig.parse_model_reply(
            'Here you go:\n```json\n{"kind": "FM broadcast", "confidence": "HIGH", '
            '"service": "FM station", "reason": "wideband carrier in 88-108 MHz"}\n```'
        )
        self.assertEqual(reply["kind"], "broadcast_fm")
        self.assertEqual(reply["confidence"], "high")
        self.assertIn("88-108", reply["reason"])
        self.assertEqual(reply["source"], "model")

    def test_prose_without_an_object_is_unknown_and_says_so(self):
        reply = sig.parse_model_reply("It's probably a radio station.")
        self.assertEqual(reply["kind"], "unknown")
        self.assertEqual(reply["confidence"], "low")
        self.assertIn("did not answer", reply["reason"])

    def test_an_invented_kind_is_not_accepted_as_a_new_word(self):
        reply = sig.parse_model_reply('{"kind": "quantum beacon", "confidence": "high"}')
        self.assertEqual(reply["kind"], "unknown")

    def test_an_unknown_confidence_is_low(self):
        reply = sig.parse_model_reply('{"kind": "adsb", "confidence": "certain"}')
        self.assertEqual(reply["confidence"], "low")
        self.assertEqual(reply["kind"], "adsb")


class GeometryTests(unittest.TestCase):
    def test_phoenix_to_tucson(self):
        distance = sig.haversine_km(33.4484, -112.0740, 32.2226, -110.9747)
        self.assertGreater(distance, 170)
        self.assertLess(distance, 190)
        bearing = sig.initial_bearing_deg(33.4484, -112.0740, 32.2226, -110.9747)
        self.assertGreater(bearing, 130)
        self.assertLess(bearing, 170)

    def test_a_bearing_is_reversible(self):
        forth = sig.initial_bearing_deg(0.0, 0.0, 0.0, 10.0)
        back = sig.initial_bearing_deg(0.0, 10.0, 0.0, 0.0)
        self.assertAlmostEqual(forth, 90.0, places=3)
        self.assertAlmostEqual(back, 270.0, places=3)

    def test_the_circular_mean_wraps_through_north(self):
        bearing, spread, _ = sig.circular_summary([350.0, 10.0], [1.0, 1.0])
        self.assertLess(min(bearing, 360 - bearing), 0.001)
        self.assertLess(spread, 20.0)


class DirectionFindingTests(unittest.TestCase):
    def records(self, headings, freq=101_500_000, snr=20.0):
        return [
            {"freq_hz": freq, "heading_deg": heading, "snr_db": snr}
            for heading in headings
        ]

    def test_a_tight_peak_is_a_bearing(self):
        solution = sig.df_solution(self.records([38, 40, 42, 44, 40, 41]), 101_500_000, 50_000)
        self.assertIsNotNone(solution["bearing_deg"])
        self.assertAlmostEqual(solution["bearing_deg"], 41.0, delta=2.0)
        self.assertEqual(solution["n"], 6)

    def test_heading_weights_the_stronger_sighting(self):
        solution = sig.df_solution(
            [
                {"freq_hz": 101_500_000, "heading_deg": 0, "snr_db": 40},
                {"freq_hz": 101_500_000, "heading_deg": 20, "snr_db": 1},
                {"freq_hz": 101_500_000, "heading_deg": 0, "snr_db": 40},
                {"freq_hz": 101_500_000, "heading_deg": 20, "snr_db": 1},
            ],
            101_500_000,
            50_000,
        )
        self.assertLess(solution["bearing_deg"], 10.0)

    def test_disagreeing_headings_are_refused_not_averaged(self):
        solution = sig.df_solution(
            self.records([0, 90, 180, 270]), 101_500_000, 50_000
        )
        self.assertIsNone(solution["bearing_deg"])
        self.assertIn("disagree", solution["reason"])

    def test_one_sighting_is_not_a_bearing(self):
        solution = sig.df_solution(self.records([90]), 101_500_000, 50_000)
        self.assertIsNone(solution["bearing_deg"])
        self.assertIn("at least 4", solution["reason"])

    def test_another_frequency_is_ignored(self):
        solution = sig.df_solution(
            self.records([40, 40, 40, 40], freq=98_000_000), 101_500_000, 50_000
        )
        self.assertEqual(solution["n"], 0)
        self.assertIsNone(solution["bearing_deg"])


class DistanceTests(unittest.TestCase):
    def test_free_space_matches_the_known_formula(self):
        point = sig.path_loss_distance_m(100_000_000, -60.0, 50.0, 2.0)
        self.assertGreater(point, 70_000)
        self.assertLess(point, 82_000)

    def test_a_weaker_level_is_farther(self):
        near = sig.path_loss_distance_m(100_000_000, -50.0, 50.0, 2.0)
        far = sig.path_loss_distance_m(100_000_000, -70.0, 50.0, 2.0)
        self.assertGreater(far, near * 5)

    def test_the_answer_is_a_band_containing_the_point(self):
        point, low, high = sig.distance_band(100_000_000, -60.0, 50.0, 2.0, 3.0, 0.5)
        self.assertLess(low, point)
        self.assertGreater(high, point)
        self.assertGreater(high / low, 2.0)


class RecordTests(unittest.TestCase):
    def test_a_record_round_trips_through_the_file(self):
        import tempfile

        record = {
            "schema": 1,
            "freq_hz": 101_500_000,
            "snr_db": 22.5,
            "band": {"kind": "broadcast_fm", "service": "FM broadcast"},
        }
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "obs.jsonl")
            sig.append_records(path, [record])
            sig.append_records(path, [dict(record, freq_hz=98_000_000)])
            read = sig.read_records(path)
        self.assertEqual([item["freq_hz"] for item in read], [101_500_000, 98_000_000])
        self.assertEqual(read[0]["band"]["kind"], "broadcast_fm")

    def test_a_corrupt_line_is_skipped_not_fatal(self):
        import tempfile

        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "obs.jsonl")
            with io.open(path, "w", encoding="utf-8") as handle:
                handle.write('{"freq_hz": 1}\nnot json\n\n')
            self.assertEqual(len(sig.read_records(path)), 1)


class CommandTests(unittest.TestCase):
    def test_identify_without_a_model_prints_the_rule(self):
        with unittest.mock.patch("sys.stdout", new_callable=io.StringIO) as out:
            status = sig.main(["identify", "--freq", "101.5M", "--bw", "200k"])
        self.assertEqual(status, 0)
        text = out.getvalue()
        self.assertIn("FM broadcast", text)
        self.assertIn("rtl_fm", text)

    def test_id_is_never_called_for_a_frequency_without_a_carrier(self):
        # `identify` is a frequency question: it must not pretend to have seen one.
        with unittest.mock.patch("sys.stdout", new_callable=io.StringIO) as out:
            sig.main(["identify", "--freq", "1090M", "--json"])
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["band"]["kind"], "adsb")
        self.assertNotIn("snr_db", payload)

    def test_a_bad_frequency_is_exit_1(self):
        with unittest.mock.patch("sys.stderr", new_callable=io.StringIO):
            self.assertEqual(sig.main(["identify", "--freq", "not-a-frequency"]), 1)

    def test_distance_without_a_power_refuses_rather_than_inventing_one(self):
        with unittest.mock.patch("sys.stderr", new_callable=io.StringIO) as err:
            status = sig.main(["distance", "--rssi-dbm", "-60", "--freq", "146.52M"])
        self.assertEqual(status, 1)
        self.assertIn("--tx-dbm", err.getvalue())

    def test_scan_without_a_sensor_exits_3(self):
        with unittest.mock.patch.object(sig.shutil, "which", return_value=None), \
                unittest.mock.patch("sys.stderr", new_callable=io.StringIO) as err:
            status = sig.main(["scan", "--range", "88M:108M"])
        self.assertEqual(status, 3)
        self.assertIn("no sensor", err.getvalue())

    def test_a_dvb_scan_needs_muxes_not_a_range(self):
        # The parser once made --range required for every sensor, so the ATSC
        # scan could not be invoked at all (`--sensor dvb --muxes 18` died in
        # argparse). The requirement belongs to the sensor, not the parser.
        import tempfile

        lock = {"locked": True, "signal_dbm": -48.0, "cn_db": 23.39}
        with tempfile.TemporaryDirectory() as directory, \
                unittest.mock.patch.object(sig, "run_dvb_mux", return_value=lock), \
                unittest.mock.patch("sys.stdout", new_callable=io.StringIO) as out:
            status = sig.main(
                ["scan", "--sensor", "dvb", "--muxes", "18", "--json",
                 "--out", os.path.join(directory, "obs.jsonl")]
            )
            payload = json.loads(out.getvalue())
        self.assertEqual(status, 0)
        self.assertEqual(payload["rf"], 18)
        self.assertEqual(payload["freq_hz"], 497_028_615)
        self.assertTrue(payload["locked"])
        self.assertEqual(payload["level_scale"], "dvb_dbm")

    def test_the_rtl_sensor_still_refuses_without_a_range(self):
        with unittest.mock.patch("sys.stderr", new_callable=io.StringIO) as err:
            status = sig.main(["scan"])
        self.assertEqual(status, 1)
        self.assertIn("--range", err.getvalue())

    def test_a_dvb_scan_says_which_muxes_it_locked(self):
        locks = iter(
            [
                {"locked": True, "signal_dbm": -48.0, "cn_db": 23.39},
                {"locked": False, "signal_dbm": -101.0, "cn_db": 0.0},
            ]
        )
        with unittest.mock.patch.object(sig, "run_dvb_mux", side_effect=lambda *a: next(locks)), \
                unittest.mock.patch("sys.stdout", new_callable=io.StringIO) as out:
            status = sig.main(["scan", "--sensor", "dvb", "--muxes", "18,33"])
        text = out.getvalue()
        self.assertEqual(status, 0)
        self.assertIn("2 target(s)", text)
        self.assertIn("1 locked", text)
        self.assertIn("no lock", text)

    def test_a_survey_without_a_sensor_exits_3_and_says_which_one(self):
        with unittest.mock.patch.object(sig.shutil, "which", return_value=None), \
                unittest.mock.patch("sys.stderr", new_callable=io.StringIO) as err:
            status = sig.main(["survey", "--range", "88M:108M", "--dir", "/tmp/never"])
        self.assertEqual(status, 3)
        self.assertIn("no sensor", err.getvalue())


class AtscChannelTests(unittest.TestCase):
    """The tuner wants the channel's CENTRE, and the spans are the US plan."""

    def test_known_centres(self):
        # The 28.615 kHz offset is the distro's own file (57028615 for RF 2),
        # i.e. where the 8VSB pilot sits.
        self.assertEqual(sig.atsc_center_hz(2), 57_028_615)
        self.assertEqual(sig.atsc_center_hz(8), 183_028_615)
        self.assertEqual(sig.atsc_center_hz(14), 473_028_615)
        self.assertEqual(sig.atsc_center_hz(18), 497_028_615)
        self.assertEqual(sig.atsc_center_hz(33), 587_028_615)

    def test_channels_step_by_six_megahertz_inside_a_span(self):
        # The spans are the US plan's own blocks; inside one the step is always
        # 6 MHz, and a gap between blocks (4->5, 6->7, 13->14) is not a step.
        for first, last, base in sig.ATSC_SPANS:
            for channel in range(first, last):
                self.assertEqual(
                    sig.atsc_center_hz(channel + 1) - sig.atsc_center_hz(channel),
                    6_000_000,
                    f"RF {channel} -> {channel + 1} is not a contiguous step",
                )
            self.assertEqual(sig.atsc_center_hz(first), base + sig.ATSC_CENTRE_OFFSET_HZ)
        self.assertEqual(sig.atsc_center_hz(69), 803_028_615)

    def test_rf_37_is_numbered_even_though_it_is_reserved(self):
        # 37 is radio astronomy and carries no TV, but it IS a channel number
        # and the distro's file lists it, so the fallback must agree with it
        # rather than refusing a frequency the system file would tune.
        self.assertEqual(sig.atsc_center_hz(37), 611_028_615)
        self.assertEqual(sig.atsc_center_hz(37) - sig.atsc_center_hz(36), 6_000_000)
        self.assertEqual(sig.atsc_center_hz(38) - sig.atsc_center_hz(37), 6_000_000)

    def test_the_fallback_agrees_with_the_system_file_on_every_channel(self):
        # The whole point of the offset: one box tunes the file, another falls
        # back to the table, and both must ask for the same frequency.
        centres = sig.system_atsc_centers()
        if not centres:
            self.skipTest("this box has no ATSC centre file")
        for index, hz in enumerate(centres):
            self.assertEqual(sig.atsc_center_hz(2 + index), hz, f"RF {2 + index}")

    def test_a_channel_outside_the_plan_is_refused(self):
        for channel in (1, 70, 0, -3):
            with self.assertRaises(ValueError):
                sig.atsc_center_hz(channel)

    def test_the_distros_own_list_is_read_or_absent(self):
        centres = sig.system_atsc_centers()
        if centres:
            self.assertEqual(centres[0], 57_028_615)
            self.assertEqual(len(centres), 68)
        self.assertEqual(sig.system_atsc_centers("/nonexistent/dvb-file"), [])

    def test_mux_targets_prefers_the_named_channels(self):
        args = type("Args", (), {"muxes": "18,33", "range": ""})()
        targets = sig.mux_targets(args)
        self.assertEqual([item["rf"] for item in targets], [18, 33])
        self.assertEqual([item["hz"] for item in targets], [497_028_615, 587_028_615])

    def test_mux_targets_accepts_a_bare_frequency_too(self):
        args = type("Args", (), {"muxes": "575M", "range": ""})()
        self.assertEqual(sig.mux_targets(args)[0], {"rf": None, "hz": 575_000_000})

    def test_mux_targets_takes_a_range_as_a_set_of_channels(self):
        args = type("Args", (), {"muxes": "", "range": "470M:500M"})()
        channels = [item["rf"] for item in sig.mux_targets(args)]
        self.assertIn(14, channels)  # 473 MHz
        self.assertIn(18, channels)  # 497 MHz
        self.assertNotIn(33, channels)  # 587 MHz is outside the range

    def test_mux_targets_refuses_a_request_with_no_channel(self):
        args = type("Args", (), {"muxes": "", "range": ""})()
        with self.assertRaises(ValueError):
            sig.mux_targets(args)


class ZapLockTests(unittest.TestCase):
    """dvbv5-zap's own statistics line, as the box really prints it."""

    def test_a_lock_carries_both_levels(self):
        stats = sig.parse_zap_lock("Lock   (0x1f) Signal= -48.00dBm C/N= 23.39dB\n")
        self.assertTrue(stats["locked"])
        self.assertEqual(stats["signal_dbm"], -48.0)
        self.assertEqual(stats["cn_db"], 23.39)

    def test_an_unlocked_frontend_is_not_a_lock(self):
        stats = sig.parse_zap_lock("(0x00) Signal= -101.00dBm C/N= 0.00dB\n")
        self.assertFalse(stats["locked"])

    def test_silence_is_not_a_lock_either(self):
        stats = sig.parse_zap_lock("")
        self.assertEqual(stats, {"locked": False, "signal_dbm": None, "cn_db": None})

    def test_the_channels_file_uses_the_spelling_dvbv5_accepts(self):
        import tempfile

        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "channels.conf")
            name = sig.write_zap_config({"rf": 18, "hz": 497_000_000}, path)
            with io.open(path, encoding="utf-8") as handle:
                text = handle.read()
        self.assertEqual(name, "RF18")
        self.assertIn("DELIVERY_SYSTEM = ATSC", text)
        self.assertIn("FREQUENCY = 497000000", text)
        # `VSB_8` is rejected by dvbv5-zap; `VSB/8` is the spelling it documents.
        self.assertIn("MODULATION = VSB/8", text)
        self.assertNotIn("VSB_8", text)


class SnapshotDiffTests(unittest.TestCase):
    """A survey's whole value is that it compares like with like."""

    def snapshot(self, *rows):
        return sig.snapshot_of(
            [dict(row, sensor="dvb") for row in rows], {"sensor": "dvb"}, 1_700_000_000_000
        )

    def row(self, hz, snr=20.0, locked=True, kind="atsc_tv"):
        return {
            "freq_hz": hz,
            "bandwidth_hz": 6_000_000,
            "snr_db": snr,
            "locked": locked,
            "band": {"kind": kind, "service": "ATSC television"},
        }

    def test_an_unlocked_mux_is_a_measurement_but_not_an_emission(self):
        shot = self.snapshot(self.row(497_000_000), self.row(587_000_000, locked=False))
        self.assertEqual([item["freq_hz"] for item in shot["emissions"]], [497_000_000])

    def test_appeared_vanished_and_unchanged(self):
        old = self.snapshot(self.row(497_000_000), self.row(587_000_000))
        new = self.snapshot(self.row(497_000_000), self.row(575_000_000))
        diff = sig.diff_snapshots(old, new)
        self.assertEqual([item["freq_hz"] for item in diff["appeared"]], [575_000_000])
        self.assertEqual([item["freq_hz"] for item in diff["vanished"]], [587_000_000])
        self.assertEqual(diff["changed"], [])

    def test_matching_is_by_nearest_frequency_not_by_position(self):
        # A re-sweep that lands one bin over must not read as new + gone.
        old = self.snapshot(self.row(497_000_000))
        new = self.snapshot(self.row(497_025_000))
        diff = sig.diff_snapshots(old, new, tolerance_hz=50_000.0)
        self.assertEqual(diff["appeared"], [])
        self.assertEqual(diff["vanished"], [])

    def test_outside_the_tolerance_it_is_a_different_emission(self):
        old = self.snapshot(self.row(497_000_000))
        new = self.snapshot(self.row(497_200_000))
        diff = sig.diff_snapshots(old, new, tolerance_hz=50_000.0)
        self.assertEqual(len(diff["appeared"]), 1)
        self.assertEqual(len(diff["vanished"]), 1)

    def test_a_level_change_is_reported_only_above_the_delta(self):
        old = self.snapshot(self.row(497_000_000, snr=20.0))
        same = self.snapshot(self.row(497_000_000, snr=21.0))
        loud = self.snapshot(self.row(497_000_000, snr=26.5))
        self.assertEqual(sig.diff_snapshots(old, same, delta_db=3.0)["changed"], [])
        self.assertEqual(sig.diff_snapshots(old, loud, delta_db=3.0)["changed"][0]["delta_db"], 6.5)

    def test_a_first_snapshot_has_nothing_to_compare(self):
        diff = sig.diff_snapshots(None, self.snapshot(self.row(497_000_000)))
        self.assertEqual(len(diff["appeared"]), 1)

    def test_prune_keeps_the_newest(self):
        import tempfile

        with tempfile.TemporaryDirectory() as directory:
            for index in range(5):
                with io.open(
                    os.path.join(directory, f"2026010{index}T000000Z.json"), "w", encoding="utf-8"
                ) as handle:
                    handle.write("{}")
            removed = sig.prune_snapshots(directory, 2)
            self.assertEqual(len(removed), 3)
            self.assertEqual(len(os.listdir(directory)), 2)
            self.assertEqual(sig.prune_snapshots(directory, 0), [])

    def test_latest_snapshot_reads_the_newest_and_survives_junk(self):
        import tempfile

        with tempfile.TemporaryDirectory() as directory:
            self.assertIsNone(sig.latest_snapshot(os.path.join(directory, "absent")))
            # Names sort oldest-first, so the GOOD file is the newest one and
            # the junk file older: a corrupt newest snapshot must read as none.
            with io.open(os.path.join(directory, "a.json"), "w", encoding="utf-8") as handle:
                handle.write("not json")
            with io.open(os.path.join(directory, "b.json"), "w", encoding="utf-8") as handle:
                handle.write('{"emissions": []}')
            self.assertEqual(sig.latest_snapshot(directory), {"emissions": []})
            with io.open(os.path.join(directory, "c.json"), "w", encoding="utf-8") as handle:
                handle.write("not json")
            self.assertIsNone(sig.latest_snapshot(directory))


class SurveyCommandTests(unittest.TestCase):
    def run_survey(self, directory, extra=()):
        return sig.main(
            ["survey", "--range", "88M:108M", "--dir", directory, *extra]
        )

    def test_the_second_run_diffs_against_the_first(self):
        import tempfile

        first = [
            {
                "freq_hz": 101_500_000,
                "bandwidth_hz": 200_000,
                "snr_db": 22.0,
                "band": {"kind": "broadcast_fm", "service": "FM broadcast"},
            }
        ]
        second = first + [
            {
                "freq_hz": 98_700_000,
                "bandwidth_hz": 200_000,
                "snr_db": 9.0,
                "band": {"kind": "broadcast_fm", "service": "FM broadcast"},
            }
        ]
        answers = iter([(first, {"sensor": "rtl_power"}), (second, {"sensor": "rtl_power"})])
        with tempfile.TemporaryDirectory() as directory, \
                unittest.mock.patch.object(sig, "collect_rtl", side_effect=lambda *a: next(answers)), \
                unittest.mock.patch("sys.stdout", new_callable=io.StringIO) as out:
            self.assertEqual(self.run_survey(directory), 0)
            self.assertIn("first snapshot", out.getvalue())
            self.assertEqual(self.run_survey(directory), 0)
            text = out.getvalue()
        self.assertIn("+ 98.700 MHz  broadcast_fm", text)
        self.assertNotIn("nothing changed", text.split("first snapshot")[-1])

    def test_a_new_emission_fails_the_run_only_when_asked(self):
        import tempfile

        first = [
            {
                "freq_hz": 101_500_000,
                "bandwidth_hz": 200_000,
                "snr_db": 22.0,
                "band": {"kind": "broadcast_fm", "service": "FM broadcast"},
            }
        ]
        second = first + [
            {
                "freq_hz": 98_700_000,
                "bandwidth_hz": 200_000,
                "snr_db": 9.0,
                "band": {"kind": "broadcast_fm", "service": "FM broadcast"},
            }
        ]
        answers = iter(
            [(first, {"sensor": "rtl_power"}), (second, {"sensor": "rtl_power"})]
        )
        with tempfile.TemporaryDirectory() as directory, \
                unittest.mock.patch.object(sig, "collect_rtl", side_effect=lambda *a: next(answers)), \
                unittest.mock.patch("sys.stdout", new_callable=io.StringIO):
            self.assertEqual(self.run_survey(directory), 0)
            self.assertEqual(self.run_survey(directory), 0)
        answers = iter(
            [(second, {"sensor": "rtl_power"}), (second, {"sensor": "rtl_power"})]
        )
        with tempfile.TemporaryDirectory() as directory, \
                unittest.mock.patch.object(sig, "collect_rtl", side_effect=lambda *a: next(answers)), \
                unittest.mock.patch("sys.stdout", new_callable=io.StringIO):
            self.assertEqual(self.run_survey(directory), 0)
            self.assertEqual(self.run_survey(directory, ["--fail-on-new"]), 0)
        answers = iter(
            [(first, {"sensor": "rtl_power"}), (second, {"sensor": "rtl_power"})]
        )
        with tempfile.TemporaryDirectory() as directory, \
                unittest.mock.patch.object(sig, "collect_rtl", side_effect=lambda *a: next(answers)), \
                unittest.mock.patch("sys.stdout", new_callable=io.StringIO):
            self.assertEqual(self.run_survey(directory), 0)
            self.assertEqual(self.run_survey(directory, ["--fail-on-new"]), 1)

    def test_the_snapshot_is_written_and_pruned(self):
        import tempfile

        answers = (
            [
                {
                    "freq_hz": 101_500_000,
                    "bandwidth_hz": 200_000,
                    "snr_db": 22.0,
                    "band": {"kind": "broadcast_fm", "service": "FM broadcast"},
                }
            ],
            {"sensor": "rtl_power"},
        )
        with tempfile.TemporaryDirectory() as directory, \
                unittest.mock.patch.object(sig, "collect_rtl", return_value=answers), \
                unittest.mock.patch("sys.stdout", new_callable=io.StringIO):
            for _ in range(4):
                self.assertEqual(self.run_survey(directory, ["--keep", "2"]), 0)
            names = sorted(os.listdir(directory))
        self.assertEqual(len(names), 2, names)


if __name__ == "__main__":
    unittest.main()
