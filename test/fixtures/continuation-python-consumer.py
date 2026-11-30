"""Opt-in public Python SDK consumer; launches the normal built dsh CLI only."""
from __future__ import annotations

import json
from pathlib import Path
import signal
import sys
import threading

import deepseek_harness
from deepseek_harness import DeepSeekHarness
from pydantic import BaseModel, ConfigDict


class EmptyWaitResult(BaseModel):
    model_config = ConfigDict(extra="forbid")


def emit(kind: str, **data: object) -> None:
    print(json.dumps({"kind": kind, **data}), flush=True)


def terminate(_signal: int, _frame: object) -> None:
    raise SystemExit(143)


signal.signal(signal.SIGTERM, terminate)
options = json.loads(Path(sys.argv[1]).read_text())
assert Path(deepseek_harness.__file__).resolve().is_relative_to(Path(options["sdk_source"]).resolve())
parent_id = options["parent_id"]
harness = DeepSeekHarness(
    dsh_bin=options["cli"], profile="sdk", dsh_home=options["home"],
    cwd=options["cwd"], runtime_cwd=options["cwd"], patches=(options["patch"],),
    env=options["env"], initialize_timeout_seconds=20, request_timeout_seconds=25,
)
worker = None
try:
    harness.start()
    with harness.client.subscribe_session_notifications(parent_id) as subscription:
        initial = harness.run(
            options.get("task", "Start the bounded-reader child and then wait for its final result."),
            session_id=parent_id,
        )
        assert initial.final_response == "PARENT_INITIAL_IDLE", initial
        emit("initial", final_response=initial.final_response)
        finished = threading.Event()
        failures: list[BaseException] = []

        def wait_for_tree() -> None:
            try:
                harness.client.request("session/wait", {"sessionId": parent_id}, response_model=EmptyWaitResult)
            except BaseException as error:
                failures.append(error)
            finally:
                finished.set()

        worker = threading.Thread(target=wait_for_tree, daemon=True)
        worker.start()
        harness.client.get_working_directory(parent_id)
        assert not finished.is_set(), "Python SDK wait completed before the held acknowledgement"
        emit("waiting")
        assert finished.wait(25), "Python SDK logical wait did not finish after release"
        if failures:
            raise failures[0]
        notifications: list[dict] = []
        subscription.drain(lambda item: notifications.append({"method": item.method, "params": item.payload}))
        emit("done", notifications=notifications, sdk_file=str(Path(deepseek_harness.__file__).resolve()))
finally:
    harness.close()
    if worker is not None:
        worker.join(timeout=1)
