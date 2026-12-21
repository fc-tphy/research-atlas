"""Small native widget client. Read state from an existing kernel, never from saved JS."""
import json
import math
import queue
import re
import time

from .store import AtlasError, require

STALE = "请重新运行单元格以连接动态控件"
INVALID = "无效的控件参数"
CONTAINERS = {"HBox", "VBox", "Box", "GridBox"}
CHOICES = {"Dropdown", "RadioButtons", "ToggleButtons", "Select"}
NUMBERS = {"IntSlider", "FloatSlider", "BoundedIntText", "BoundedFloatText", "IntText", "FloatText"}
SUPPORTED = CONTAINERS | CHOICES | NUMBERS | {
    "Button", "Checkbox", "ToggleButton", "Label", "Text", "Textarea", "Output", "IntProgress", "FloatProgress"
}


def _change(control, value):
    kind = control["kind"]
    require(not control.get("disabled"), INVALID)
    key = "value"
    if kind == "Button":
        require(value is True, INVALID)
        return {"method": "custom", "content": {"event": "click"}}
    if kind in CHOICES:
        key = "index"
        require(type(value) is int and 0 <= value < len(control["options"]), INVALID)
    elif kind in NUMBERS:
        require(type(value) in (int, float) and abs(value) < 1e308 and math.isfinite(value)
                and ("Int" not in kind or type(value) is int)
                and control.get("min", -math.inf) <= value <= control.get("max", math.inf), INVALID)
    elif kind in ("Checkbox", "ToggleButton"):
        require(type(value) is bool, INVALID)
    elif kind in ("Text", "Textarea"):
        require(isinstance(value, str) and len(value) <= 16384, INVALID)
    else:
        raise AtlasError(INVALID)
    return {"method": "update", "state": {key: value}, "buffer_paths": []}


def _messages(client, ident):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        try:
            msg = client.get_iopub_msg(timeout=0.5)
        except queue.Empty:
            continue
        if msg.get("parent_header", {}).get("msg_id") != ident:
            continue
        kind, content = msg["msg_type"], msg["content"]
        if kind == "status" and content.get("execution_state") == "idle":
            return
        yield kind, content
    raise AtlasError("控件未响应，请刷新检查结果", 409)


def _send(client, model, data):
    msg = client.session.msg("comm_msg", content={"comm_id": model, "data": data})
    client.shell_channel.send(msg)
    return _messages(client, msg["header"]["msg_id"])


def _state(client, model):
    require(isinstance(model, str) and re.fullmatch(r"[\w-]{1,64}", model), INVALID)
    state = {}
    for kind, c in _send(client, model, {"method": "request_state"}):
        if kind == "comm_msg" and c.get("comm_id") == model:
            state.update(c["data"].get("state", {}))
    require(state, STALE, 409)
    kind = str(state.get("_model_name", "")).removesuffix("Model")
    require(state.get("_model_module") in ("@jupyter-widgets/controls", "@jupyter-widgets/output")
            and kind in SUPPORTED, "该控件仅支持静态显示", 422)
    row = {k: state[k] for k in ("description", "value", "min", "max", "step", "disabled", "index", "placeholder")
           if k in state}
    if kind in CHOICES:
        row["options"] = state.get("_options_labels", [])[:2000]
    if kind in CONTAINERS:
        row["children"] = [x.removeprefix("IPY_MODEL_") for x in state.get("children", [])]
    if kind == "Output":
        row["outputs"] = state.get("outputs", [])
    require(len(json.dumps(row, allow_nan=False)) <= 8_000_000, INVALID)
    return dict(row, id=model, kind=kind)


def interact(client, message):
    # Wait for IOPub subscription before sending any change. Never replay an event.
    try:
        client.wait_for_ready(timeout=8)
    except (RuntimeError, queue.Empty) as exc:
        raise AtlasError(STALE, 409) from exc
    root = message.get("model")
    nodes = {}
    def load(model, depth=0):
        require(isinstance(model, str) and depth <= 6 and len(nodes) < 48 and model not in nodes, INVALID)
        nodes[model] = row = _state(client, model)
        for child in row.pop("children", []):
            load(child, depth + 1)
    load(root)
    outputs = []
    if "control" in message:
        model = message["control"]
        require(isinstance(model, str) and model in nodes, INVALID)
        change = _change(nodes[model], message.get("value"))
        destination = None
        for kind, c in _send(client, model, change):
            if (kind == "comm_msg" and c.get("data", {}).get("state", {}).get("msg_id")
                    and nodes.get(c["comm_id"], {}).get("kind") == "Output"):
                destination = c["comm_id"]
            if kind == "clear_output":
                outputs.clear()
            elif kind in ("stream", "display_data", "execute_result", "error"):
                outputs.append(dict(c, output_type=kind))
        # Output.capture() sends display data to the frontend. Commit it once
        # after idle so opening the same file in another pane sees this frame.
        if destination and outputs:
            update = {"method": "update", "state": {"outputs": outputs}, "buffer_paths": []}
            for _ in _send(client, destination, update):
                pass
        nodes.clear()
        load(root)
        if destination and nodes.get(destination, {}).get("outputs") == outputs:
            nodes[destination]["outputs"] = []
    return {"controls": [n for n in nodes.values() if n["kind"] not in CONTAINERS],
            "outputs": outputs}

