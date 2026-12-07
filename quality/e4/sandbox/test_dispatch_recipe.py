import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import qualify_dispatch_recipe as dispatch
import qualify_edit_probe as guest

from dispatch_recipe_probe import PREFIX, PROMPT, STAGES, native_path, prompt_identity
from qualify_dispatch_recipe import QUEUE_RESULT_PREFIX, worker_receipt


class DispatchRecipeAllowlist(unittest.TestCase):
    def test_one_exact_synthetic_route_can_translate_to_a_prompt(self):
        session = "ses_00000000-0000-4000-8000-000000000001"
        path = "/api/session/" + session
        body = {"id": prompt_identity(session), "text": PROMPT}
        frame = {"method": "POST", "path": PREFIX + path + "/prompt", "body": body}
        self.assertEqual(native_path(frame, "prompt", session), path + "/prompt")
        self.assertEqual(STAGES.count("prompt"), 1)
        for altered in (
            dict(frame, path=path + "/prompt"),
            dict(frame, path=frame["path"] + "?target=external"),
            dict(frame, path=frame["path"].replace(session, "ses_foreign")),
            dict(frame, method="GET"),
            dict(frame, body={**body, "text": "input-set-by-caller"}),
            dict(frame, body={**body, "id": "msg_" + ("0" * 24)}),
            dict(frame, body={**body, "files": []}),
            dict(frame, body={**body, "resume": False}),
        ):
            with self.subTest(altered=altered):
                self.assertIsNone(native_path(altered, "prompt", session))
        for stage in set(STAGES) - {"prompt"}:
            self.assertIsNone(native_path(frame, stage, session))

    def test_restart_only_exposes_exact_session_and_bounded_transcript_get(self):
        session = "ses_00000000-0000-4000-8000-000000000001"
        path = "/api/session/" + session
        self.assertEqual(STAGES[4:], ("session", "transcript"))
        for stage, allowed in zip(STAGES[4:], (path, path + "/message?order=asc&limit=20")):
            frame = {"method": "GET", "path": allowed}
            self.assertEqual(native_path(frame, stage, session), allowed)
            self.assertIsNone(native_path(dict(frame, method="POST"), stage, session))
            self.assertIsNone(native_path(dict(frame, body={}), stage, session))
            self.assertIsNone(native_path(dict(frame, path=allowed + "&ignored=1"), stage, session))

    def test_queue_receipt_must_be_unique_and_contains_no_execution_identifiers(self):
        facts = {"sameRunAcrossAdmissionJobAndBothIntents": True, "crossCapsuleRefused": True,
                 "simulationReceiptOnly": True, "queueRetries": 0}

        def frame(value):
            return QUEUE_RESULT_PREFIX + json.dumps(value).encode() + b"\n"

        self.assertEqual(worker_receipt(b"test output\n" + frame(facts), "local"),
                         {"workflowQueue": facts})
        for invalid in (
            b"target skipped\n",
            frame(facts) * 2,
            frame(dict(facts, queueRetries=1)),
            frame(dict(facts, capsuleId="should not leave the test")),
        ):
            with self.assertRaises(AssertionError):
                worker_receipt(invalid, "local")

    def test_second_attempt_requires_queue_and_isolation_proof(self):
        facts = {"sameRunAcrossAdmissionJobAndBothIntents": True, "crossCapsuleRefused": True,
                 "simulationReceiptOnly": True, "queueRetries": 0}

        def frame(value):
            return QUEUE_RESULT_PREFIX + json.dumps(value).encode() + b"\n"

        with self.assertRaises(AssertionError):
            worker_receipt(frame(facts), "local", "second")
        isolation = {"phase": "second", "distinctRunSessionAndCapsule": True,
                     "foreignIntentReadRefused": True, "previousQueueJobAndReceiptUnchanged": True}
        self.assertEqual(worker_receipt(frame({**facts, "isolation": isolation}), "local", "second"),
                         {"workflowQueue": {**facts, "isolation": isolation}})
        invalid = {**isolation, "previousQueueJobAndReceiptUnchanged": False}
        with self.assertRaises(AssertionError):
            worker_receipt(frame({**facts, "isolation": invalid}), "local", "second")

    def test_candidate_can_only_be_reconstructed_for_the_observed_queue_prompt(self):
        verify = getattr(dispatch, "verify_queue_candidate", None)
        self.assertTrue(callable(verify), "queue-to-candidate link missing")
        session = "ses_00000000-0000-4000-8000-000000000001"
        prompt = prompt_identity(session)
        handoff = {
            "runId": "10000000-0000-4000-8000-000000000001",
            "capsuleId": "20000000-0000-4000-8000-000000000001",
            "stateDir": "/private/unused",
            "requestPath": "/api/workflow/fixture",
            "sessionId": session,
            "promptId": prompt,
            "receiptHash": "a" * 64,
        }
        with TemporaryDirectory() as temp, patch.object(guest, "WORK", Path(temp).resolve()):
            basis = guest.init_repo()
            (guest.WORK / guest.TARGET).write_bytes(guest.AFTER)
            export = {"artifact": guest.export_edit(basis[0], guest.AFTER),
                      "promptId": prompt, "sessionId": session}

        proof = verify(handoff, export, session, prompt)
        self.assertEqual(proof["candidate"]["status"], "PASS")
        self.assertEqual(proof["candidate"]["baseSha"], basis[0].decode().strip())
        self.assertEqual(proof["candidate"]["file"], guest.TARGET)
        self.assertEqual(proof["queueReceiptSha256"], "a" * 64)
        self.assertRegex(proof["bindingSha256"], r"^[0-9a-f]{64}$")
        for field in ("runId", "capsuleId"):
            alternate = {**handoff, field: handoff[field][:-1] + "2"}
            self.assertNotEqual(verify(alternate, export, session, prompt)["bindingSha256"],
                                proof["bindingSha256"])
        for value in (session, prompt, handoff["runId"], handoff["capsuleId"],
                      handoff["stateDir"], export["artifact"]["dataBase64"]):
            self.assertNotIn(value, json.dumps(proof))

        other_session = "ses_00000000-0000-4000-8000-000000000002"
        for receipt, frame in (
            (dict(handoff, sessionId=other_session), export),
            (dict(handoff, promptId=prompt_identity(other_session)), export),
            (handoff, dict(export, sessionId=other_session)),
            (handoff, dict(export, promptId=prompt_identity(other_session))),
            (dict(handoff, receiptHash="not-a-digest"), export),
            (dict(handoff, capsuleId=None), export),
        ):
            with self.subTest(receipt=receipt, frame=frame), self.assertRaisesRegex(
                AssertionError, "queue candidate identity"
            ):
                verify(receipt, frame, session, prompt)
