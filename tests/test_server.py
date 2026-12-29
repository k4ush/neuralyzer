import unittest

from fastapi.testclient import TestClient

from neuralyzer.server import create_app


class ServerTests(unittest.TestCase):
    def client(self, predict):
        return TestClient(create_app(lambda: predict), base_url="http://127.0.0.1")

    def test_scrub_without_credentials(self):
        with self.client(lambda _: [{"start": 0, "end": 4}]) as client:
            self.assertEqual(client.get('/health').json(), {"ready": True})
            response = client.post('/scrub', json={"text": "Jane: user@example.test"})
            self.assertEqual(response.json(), {"text": "[REDACTED]: [REDACTED]"})

    def test_invalid_input_not_echoed(self):
        with self.client(lambda _: []) as client:
            for value in ({"text": "private" * 5000}, {"attachment": "private"}):
                response = client.post('/scrub', json=value)
                self.assertEqual(response.status_code, 422)
                self.assertNotIn('private', response.text)
            self.assertEqual(client.post('/scrub', content=b'x' * 400001,
                                         headers={'Content-Type': 'application/json'}).status_code, 413)
            for header in ({'Origin': 'https://example.org'}, {'Host': 'example.org'}):
                self.assertGreaterEqual(client.post('/scrub', json={'text': 'a'}, headers=header).status_code, 400)

    def test_inference_failure_returns_no_text(self):
        def broken(text):
            raise ValueError(text)

        with self.client(broken) as client:
            response = client.post('/scrub', json={'text': 'private'})
            self.assertEqual(response.status_code, 503)
            self.assertNotIn('private', response.text)
