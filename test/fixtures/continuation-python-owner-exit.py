"""Public Python SDK owner-exit acceptance; only the normal built CLI is launched."""
from __future__ import annotations

import json
from pathlib import Path
import signal
import sys
import threading
from time import monotonic

import deepseek_harness
from deepseek_harness import DeepSeekHarness
from pydantic import BaseModel, ConfigDict


class EmptyResult(BaseModel):
    model_config = ConfigDict(extra="forbid")


def emit(kind: str, **data: object) -> None:
    print(json.dumps({"kind": kind, **data}), flush=True)


def terminate(_signal: int, _frame: object) -> None:
    raise SystemExit(143)


signal.signal(signal.SIGTERM, terminate)
options = json.loads(Path(sys.argv[1]).read_text())
assert Path(deepseek_harness.__file__).resolve().is_relative_to(Path(options["sdk_source"]).resolve())
parent_id = options["parent_id"]


def make_harness(resume: bool = False) -> DeepSeekHarness:
    return DeepSeekHarness(
        dsh_bin=options["cli"], profile="sdk", dsh_home=options["home"],
        cwd=options["cwd"], runtime_cwd=options["cwd"], patches=(options["resume_patch"] if resume else options["patch"],),
        env=options["env"], initialize_timeout_seconds=20, request_timeout_seconds=20,
    )


harness = make_harness()
workers: list[threading.Thread] = []
try:
    harness.start()
    with harness.client.subscribe_session_notifications(parent_id) as subscription:
        initial = harness.run(options.get("task", "Start the original bounded-reader task."), session_id=parent_id)
        assert initial.final_response == "PARENT_IDLE", initial
        emit("initial")
        waited = threading.Event()
        wait_failures: list[BaseException] = []
        shutdown_finished = threading.Event()
        shutdown_failures: list[BaseException] = []

        def wait_for_tree() -> None:
            try:
                harness.client.request("session/wait", {"sessionId": parent_id}, response_model=EmptyResult)
            except BaseException as error:
                wait_failures.append(error)
            finally:
                waited.set()

        def shutdown_tree() -> None:
            try:
                harness.client.request("shutdown", None, response_model=EmptyResult)
            except BaseException as error:
                shutdown_failures.append(error)
            finally:
                shutdown_finished.set()

        worker = threading.Thread(target=wait_for_tree, daemon=True)
        workers.append(worker)
        worker.start()
        harness.client.get_working_directory(parent_id)
        assert not waited.is_set(), "Python SDK wait returned before owner shutdown"
        emit("waiting")
        assert sys.stdin.readline().strip() == "close", "The parent did not acknowledge the durable reservation"
        worker = threading.Thread(target=shutdown_tree, daemon=True)
        workers.append(worker)
        worker.start()
        closing_seen = False
        # Observe actual admission, not an assumed three-request thread schedule.
        # Each public response yields to the worker; the SDK deadline bounds this without sleeps.
        deadline = monotonic() + 20
        while monotonic() < deadline:
            if shutdown_failures:
                raise shutdown_failures[0]
            try:
                harness.client.get_working_directory(parent_id)
            except Exception as error:
                assert "SDK server is shutting down" in str(error), error
                closing_seen = True
                break
        if shutdown_failures:
            raise shutdown_failures[0]
        assert closing_seen, "Public requests did not observe shutdown admission"
        emit("closing")
        assert shutdown_finished.wait(25), "Python SDK shutdown did not acknowledge the owner checkpoint"
        if shutdown_failures:
            raise shutdown_failures[0]
        assert waited.wait(5), "Python SDK wait did not settle during shutdown"
        if wait_failures:
            assert any(text in str(wait_failures[0]).lower() for text in ("shutting down", "disposed outside the server", "closed")), wait_failures
        notifications: list[dict] = []
        subscription.drain(lambda item: notifications.append({"method": item.method, "params": item.payload}))
    harness.close()
    harness = make_harness(resume=True)
    harness.start()
    harness.client.request("session/resume", {"sessionId": parent_id}, response_model=EmptyResult)
    harness.client.request("session/wait", {"sessionId": parent_id}, response_model=EmptyResult)
    emit("done", notifications=notifications, sdk_file=str(Path(deepseek_harness.__file__).resolve()))
finally:
    harness.close()
    for worker in workers:
        worker.join(timeout=1)
