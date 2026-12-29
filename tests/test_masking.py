import unittest

from neuralyzer.masking import mask


class MaskingTests(unittest.TestCase):
    def test_every_model_label_is_redacted_using_character_offsets(self):
        text = "😀 Alice met Zurich."
        entities = [
            {"start": 2, "end": 7, "word": "wrong", "entity_group": "UNKNOWN", "score": 0.01},
            {"start": 12, "end": 18, "word": "Zurich", "entity_group": "LOCATION", "score": 1},
        ]
        self.assertEqual(mask(text, entities), "😀 [REDACTED] met [REDACTED].")

    def test_invalid_bounds_are_rejected(self):
        for entity in ({}, {"start": -1, "end": 1}, {"start": 0, "end": 0},
                       {"start": 2, "end": 1}, {"start": 0, "end": 4},
                       {"start": True, "end": 1}, {"start": 0.0, "end": 1}, None):
            with self.subTest(entity=entity), self.assertRaises(ValueError):
                mask("abc", [entity])

    def test_spans_merge_with_each_other_and_deterministic_matches(self):
        text = "Contact alex@example.test now"
        spans = [{"start": 8, "end": 13}, {"start": 12, "end": 16}]
        self.assertEqual(mask(text, spans), "Contact [REDACTED] now")
        self.assertEqual(mask(text, spans[::-1]), "Contact [REDACTED] now")
        self.assertEqual(mask("abcdef", [{"start": 0, "end": 2}, {"start": 2, "end": 4}]), "[REDACTED]ef")

    def test_deterministic_identifiers(self):
        cases = {
            "Mail a.user+tag@example.test!": "Mail [REDACTED]!",
            "Call +1 (202) 555-0142.": "Call [REDACTED].",
            "Call 202-555-0142.": "Call [REDACTED].",
            "SSN 123-45-6789.": "SSN [REDACTED].",
            "card 4111 1111 1111 1111.": "card [REDACTED].",
            "account number: 123456789012": "account number: [REDACTED]",
            'api_key="synthetic_key_12345"': 'api_key=[REDACTED]',
            "password=abc!secret": "password=[REDACTED]",
            "password='a phrase!'": "password=[REDACTED]",
            "github_pat_abcdefghijklmnop": "[REDACTED]",
            "sk-abcdefghijklmnopqrst": "[REDACTED]",
        }
        for text, expected in cases.items():
            with self.subTest(text=text):
                self.assertEqual(mask(text, []), expected)

    def test_ordinary_amounts_and_code_are_preserved(self):
        for text in ("Total $123.45 and 2024-01-15", "value = 1234567890", "x = 1 + 2",
                     "card 4111 1111 1111 1112"):
            with self.subTest(text=text):
                self.assertEqual(mask(text, []), text)

    def test_empty_and_separate_spans(self):
        self.assertEqual(mask("", []), "")
        self.assertEqual(mask("abc def", [{"start": 0, "end": 3}, {"start": 4, "end": 7}]),
                         "[REDACTED] [REDACTED]")


if __name__ == "__main__":
    unittest.main()
