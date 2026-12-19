"""Full-body avatar actions and model-authored keyframe motions.

The ``avatar_control`` tool accepts either a named ``action`` (built from the
presets below) or a ``keyframes`` array composed by the model itself. Both are
normalised into the same compact payload the frontend motion player consumes:

    {
      "label": "躺下",
      "duration": 2.2,
      "loop": false,
      "hold": true,
      "keyframes": [{"t": 0.0, ...channels}, ...]
    }
"""
from __future__ import annotations

import copy
import json
from typing import Any

from .avatar import _lenient_json, sanitize_controls

# Channels the frontend motion player can interpolate.
MOTION_CHANNEL_KEYS = (
    "gaze",
    "head",
    "torso",
    "left_arm",
    "right_arm",
    "left_wrist",
    "right_wrist",
    "left_grip",
    "right_grip",
    "left_hand_pos",
    "right_hand_pos",
    "left_hand_ik",
    "right_hand_ik",
    "hips",
    "body_pos",
    "body_rot",
    "left_leg",
    "right_leg",
)

_REST_CHANNELS: dict[str, Any] = {
    "gaze": [0.0, 0.0],
    "head": [0.0, 0.0, 0.0],
    "torso": [0.0, 0.0, 0.0],
    "left_arm": [9.0, 5.0, 3.0, 16.0],
    "right_arm": [9.0, 5.0, 3.0, 16.0],
    "left_wrist": 0.0,
    "right_wrist": 0.0,
    "left_grip": 0.0,
    "right_grip": 0.0,
    "left_hand_pos": [0.0, 0.0, 0.0],
    "right_hand_pos": [0.0, 0.0, 0.0],
    "left_hand_ik": 0.0,
    "right_hand_ik": 0.0,
    "hips": 0.0,
    "body_pos": [0.0, 0.0, 0.0],
    "body_rot": [0.0, 0.0, 0.0],
    "left_leg": [0.0, 0.0, 0.0, 0.0],
    "right_leg": [0.0, 0.0, 0.0, 0.0],
}


def _rest() -> dict[str, Any]:
    return copy.deepcopy(_REST_CHANNELS)


def _kf(t: float, **channels: Any) -> dict[str, Any]:
    return {"t": t, **channels}


def _preset(
    label: str,
    duration: float,
    keyframes: list[dict[str, Any]],
    *,
    hold: bool = True,
    loop: bool = False,
) -> dict[str, Any]:
    frames = copy.deepcopy(keyframes)
    if frames:
        # Built-in body actions drive the arms with FK angles; release any
        # previously held hand IK / grip smoothly by the end of the action.
        last = frames[-1]
        last.setdefault("left_hand_ik", 0.0)
        last.setdefault("right_hand_ik", 0.0)
        last.setdefault("left_grip", 0.0)
        last.setdefault("right_grip", 0.0)
    return {
        "label": label,
        "duration": float(duration),
        "loop": bool(loop),
        "hold": bool(hold and not loop),
        "keyframes": frames,
    }


def stop_motion_payload() -> dict[str, Any]:
    """Single payload that asks the frontend to delete the active looping motion."""
    return {
        "label": "停止动画",
        "duration": 0.2,
        "loop": False,
        "pingpong": False,
        "hold": False,
        "stop": True,
        "keyframes": [],
    }


ACTIONS: dict[str, dict[str, Any]] = {
    # 仰面横躺，头朝画面左（roll +90），面向镜头
    "lie_down": _preset(
        "躺下",
        2.2,
        [
            _kf(
                0.0,
                body_pos=[0.0, 0.0, 0.0],
                body_rot=[0.0, 0.0, 0.0],
                left_leg=[0.0, 0.0, 0.0, 0.0],
                right_leg=[0.0, 0.0, 0.0, 0.0],
                left_arm=[9.0, 5.0, 3.0, 16.0],
                right_arm=[9.0, 5.0, 3.0, 16.0],
                head=[0.0, 0.0, 0.0],
                torso=[0.0, 0.0, 0.0],
            ),
            _kf(
                0.42,
                body_pos=[0.0, -0.32, 0.04],
                body_rot=[0.0, 0.0, 26.0],
                left_leg=[28.0, 5.0, 42.0, 0.0],
                right_leg=[28.0, 5.0, 42.0, 0.0],
                left_arm=[28.0, 18.0, 12.0, 32.0],
                right_arm=[28.0, 18.0, 12.0, 32.0],
                head=[0.0, 0.0, 0.0],
                torso=[0.0, 0.0, 0.0],
            ),
            _kf(
                1.0,
                body_pos=[0.0, -0.70, 0.0],
                body_rot=[0.0, 0.0, 90.0],
                left_leg=[4.0, 6.0, 4.0, 0.0],
                right_leg=[4.0, 6.0, 4.0, 0.0],
                left_arm=[16.0, 8.0, 10.0, 24.0],
                right_arm=[16.0, 8.0, 10.0, 24.0],
                head=[0.0, 0.0, 0.0],
                torso=[0.0, 0.0, 0.0],
            ),
        ],
    ),
    # 仰面横躺，头朝画面右（roll -90）
    "lie_down_right": _preset(
        "躺下（头朝右）",
        2.2,
        [
            _kf(
                0.0,
                body_pos=[0.0, 0.0, 0.0],
                body_rot=[0.0, 0.0, 0.0],
                left_leg=[0.0, 0.0, 0.0, 0.0],
                right_leg=[0.0, 0.0, 0.0, 0.0],
                left_arm=[9.0, 5.0, 3.0, 16.0],
                right_arm=[9.0, 5.0, 3.0, 16.0],
                head=[0.0, 0.0, 0.0],
                torso=[0.0, 0.0, 0.0],
            ),
            _kf(
                0.42,
                body_pos=[0.0, -0.32, 0.04],
                body_rot=[0.0, 0.0, -26.0],
                left_leg=[28.0, 5.0, 42.0, 0.0],
                right_leg=[28.0, 5.0, 42.0, 0.0],
                left_arm=[28.0, 18.0, 12.0, 32.0],
                right_arm=[28.0, 18.0, 12.0, 32.0],
            ),
            _kf(
                1.0,
                body_pos=[0.0, -0.70, 0.0],
                body_rot=[0.0, 0.0, -90.0],
                left_leg=[4.0, 6.0, 4.0, 0.0],
                right_leg=[4.0, 6.0, 4.0, 0.0],
                left_arm=[16.0, 8.0, 10.0, 24.0],
                right_arm=[16.0, 8.0, 10.0, 24.0],
                head=[0.0, 0.0, 0.0],
                torso=[0.0, 0.0, 0.0],
            ),
        ],
    ),
    # 坐在地上：双腿向前微屈，双手放在腿边
    "sit_down": _preset(
        "坐下",
        1.8,
        [
            _kf(
                0.0,
                body_pos=[0.0, 0.0, 0.0],
                body_rot=[0.0, 0.0, 0.0],
                left_leg=[0.0, 0.0, 0.0, 0.0],
                right_leg=[0.0, 0.0, 0.0, 0.0],
                left_arm=[9.0, 5.0, 3.0, 16.0],
                right_arm=[9.0, 5.0, 3.0, 16.0],
                torso=[0.0, 0.0, 0.0],
                head=[0.0, 0.0, 0.0],
            ),
            _kf(
                0.45,
                body_pos=[0.0, -0.26, 0.02],
                left_leg=[56.0, 10.0, 76.0, 0.0],
                right_leg=[56.0, 10.0, 76.0, 0.0],
                torso=[0.0, 10.0, 0.0],
                left_arm=[20.0, 22.0, 8.0, 36.0],
                right_arm=[20.0, 22.0, 8.0, 36.0],
            ),
            _kf(
                1.0,
                body_pos=[0.0, -0.54, 0.0],
                body_rot=[0.0, 0.0, 0.0],
                left_leg=[98.0, 18.0, 118.0, 0.0],
                right_leg=[98.0, 18.0, 118.0, 0.0],
                torso=[0.0, 8.0, 0.0],
                head=[0.0, -4.0, 0.0],
                left_arm=[22.0, 34.0, 8.0, 52.0],
                right_arm=[22.0, 34.0, 8.0, 52.0],
            ),
        ],
    ),
    # 跪下：大腿近直立，小腿向后折，臀部落在脚跟附近
    "kneel": _preset(
        "跪下",
        1.7,
        [
            _kf(
                0.0,
                body_pos=[0.0, 0.0, 0.0],
                body_rot=[0.0, 0.0, 0.0],
                left_leg=[0.0, 0.0, 0.0, 0.0],
                right_leg=[0.0, 0.0, 0.0, 0.0],
                left_arm=[9.0, 5.0, 3.0, 16.0],
                right_arm=[9.0, 5.0, 3.0, 16.0],
                torso=[0.0, 0.0, 0.0],
            ),
            _kf(
                0.5,
                body_pos=[0.0, -0.26, 0.0],
                left_leg=[8.0, 10.0, 82.0, 0.0],
                right_leg=[8.0, 10.0, 82.0, 0.0],
                torso=[0.0, 8.0, 0.0],
            ),
            _kf(
                1.0,
                body_pos=[0.0, -0.50, 0.0],
                left_leg=[-15.0, 15.0, 140.0, 30.0],
                right_leg=[-15.0, 15.0, 140.0, 30.0],
                torso=[0.0, 2.0, 0.0],
                head=[0.0, -3.0, 0.0],
                left_arm=[14.0, 8.0, 4.0, 22.0],
                right_arm=[14.0, 8.0, 4.0, 22.0],
            ),
        ],
    ),
    # 蹲下：屈膝下蹲，上身前倾
    "crouch": _preset(
        "蹲下",
        1.35,
        [
            _kf(
                0.0,
                body_pos=[0.0, 0.0, 0.0],
                body_rot=[0.0, 0.0, 0.0],
                left_leg=[0.0, 0.0, 0.0, 0.0],
                right_leg=[0.0, 0.0, 0.0, 0.0],
                torso=[0.0, 0.0, 0.0],
                left_arm=[9.0, 5.0, 3.0, 16.0],
                right_arm=[9.0, 5.0, 3.0, 16.0],
            ),
            _kf(
                0.55,
                body_pos=[0.0, -0.24, 0.03],
                left_leg=[54.0, 12.0, 86.0, 0.0],
                right_leg=[54.0, 12.0, 86.0, 0.0],
                torso=[0.0, 12.0, 0.0],
                left_arm=[26.0, 32.0, 8.0, 42.0],
                right_arm=[26.0, 32.0, 8.0, 42.0],
                head=[0.0, 4.0, 0.0],
            ),
            _kf(
                1.0,
                body_pos=[0.0, -0.42, 0.04],
                body_rot=[0.0, 0.0, 0.0],
                left_leg=[82.0, 18.0, 125.0, 0.0],
                right_leg=[82.0, 18.0, 125.0, 0.0],
                torso=[0.0, 14.0, 0.0],
                head=[0.0, 6.0, 0.0],
                left_arm=[25.0, 38.0, 8.0, 50.0],
                right_arm=[25.0, 38.0, 8.0, 50.0],
            ),
        ],
    ),
    # 站起回正：不写 t=0 的全身字段，让前端从当前（躺/坐）姿势平滑过渡到站立
    "stand_up": _preset(
        "站起",
        1.6,
        [
            _kf(
                0.0,
                **{k: v for k, v in _rest().items() if k in ("gaze", "head", "torso")},
            ),
            _kf(
                0.4,
                body_pos=[0.0, -0.2, 0.0],
                left_leg=[34.0, 5.0, 42.0, 0.0],
                right_leg=[34.0, 5.0, 42.0, 0.0],
                left_arm=[20.0, 18.0, 10.0, 30.0],
                right_arm=[20.0, 18.0, 10.0, 30.0],
            ),
            _kf(1.0, **_rest()),
        ],
    ),
    # 伸懒腰：举手舒展后回落
    "stretch": _preset(
        "伸懒腰",
        2.4,
        [
            _kf(
                0.0,
                left_arm=[9.0, 5.0, 3.0, 16.0],
                right_arm=[9.0, 5.0, 3.0, 16.0],
                torso=[0.0, 0.0, 0.0],
                head=[0.0, 0.0, 0.0],
                body_pos=[0.0, 0.0, 0.0],
            ),
            _kf(
                0.35,
                left_arm=[132.0, 10.0, 18.0, 18.0],
                right_arm=[132.0, 10.0, 18.0, 18.0],
                left_wrist=-10.0,
                right_wrist=10.0,
                torso=[0.0, -8.0, 0.0],
                head=[0.0, 14.0, 0.0],
                body_pos=[0.0, 0.03, 0.0],
                left_leg=[0.0, 4.0, 0.0, 0.0],
                right_leg=[0.0, 4.0, 0.0, 0.0],
            ),
            _kf(
                0.72,
                left_arm=[122.0, 12.0, 22.0, 28.0],
                right_arm=[122.0, 12.0, 22.0, 28.0],
                torso=[0.0, -4.0, 4.0],
                head=[0.0, 8.0, 4.0],
                body_pos=[0.0, 0.01, 0.0],
            ),
            _kf(1.0, **_rest()),
        ],
        hold=False,
    ),
    # 原地转一圈
    "spin": _preset(
        "转圈",
        1.4,
        [
            _kf(0.0, body_rot=[0.0, 0.0, 0.0], left_arm=[14.0, 10.0, 8.0, 20.0], right_arm=[14.0, 10.0, 8.0, 20.0]),
            _kf(0.5, body_rot=[180.0, 0.0, 0.0], left_arm=[45.0, 10.0, 20.0, 30.0], right_arm=[45.0, 10.0, 20.0, 30.0]),
            _kf(1.0, body_rot=[360.0, 0.0, 0.0], left_arm=[14.0, 10.0, 8.0, 20.0], right_arm=[14.0, 10.0, 8.0, 20.0]),
        ],
        hold=False,
    ),
    # 开心地跳一下
    "hop": _preset(
        "跳一下",
        0.9,
        [
            _kf(
                0.0,
                body_pos=[0.0, 0.0, 0.0],
                left_leg=[0.0, 0.0, 0.0, 0.0],
                right_leg=[0.0, 0.0, 0.0, 0.0],
                left_arm=[9.0, 5.0, 3.0, 16.0],
                right_arm=[9.0, 5.0, 3.0, 16.0],
            ),
            _kf(
                0.24,
                body_pos=[0.0, -0.08, 0.0],
                left_leg=[34.0, 8.0, 58.0, 0.0],
                right_leg=[34.0, 8.0, 58.0, 0.0],
                left_arm=[24.0, 6.0, 14.0, 44.0],
                right_arm=[24.0, 6.0, 14.0, 44.0],
            ),
            _kf(
                0.55,
                body_pos=[0.0, 0.18, 0.0],
                left_leg=[10.0, 8.0, 14.0, 0.0],
                right_leg=[10.0, 8.0, 14.0, 0.0],
                left_arm=[118.0, 10.0, 20.0, 20.0],
                right_arm=[118.0, 10.0, 20.0, 20.0],
            ),
            _kf(
                0.8,
                body_pos=[0.0, -0.04, 0.0],
                left_leg=[24.0, 8.0, 44.0, 0.0],
                right_leg=[24.0, 8.0, 44.0, 0.0],
                left_arm=[44.0, 10.0, 15.0, 30.0],
                right_arm=[44.0, 10.0, 15.0, 30.0],
            ),
            _kf(
                1.0,
                body_pos=[0.0, 0.0, 0.0],
                left_leg=[0.0, 0.0, 0.0, 0.0],
                right_leg=[0.0, 0.0, 0.0, 0.0],
                left_arm=[9.0, 5.0, 3.0, 16.0],
                right_arm=[9.0, 5.0, 3.0, 16.0],
            ),
        ],
        hold=False,
    ),
    # 循环摇摆
    "dance": _preset(
        "跳舞",
        2.4,
        [
            _kf(
                0.0,
                body_pos=[-0.12, 0.0, 0.0],
                body_rot=[0.0, 0.0, -6.0],
                torso=[-8.0, 0.0, 6.0],
                head=[10.0, 0.0, 6.0],
                left_arm=[95.0, 15.0, 20.0, 30.0],
                right_arm=[35.0, 20.0, 15.0, 60.0],
                left_leg=[6.0, 10.0, 12.0, 0.0],
                right_leg=[6.0, 10.0, 4.0, 0.0],
            ),
            _kf(
                0.25,
                body_pos=[0.0, -0.04, 0.0],
                body_rot=[0.0, 0.0, 0.0],
                torso=[0.0, 4.0, 0.0],
                head=[0.0, 6.0, -4.0],
                left_arm=[110.0, 15.0, 25.0, 20.0],
                right_arm=[110.0, 15.0, 25.0, 20.0],
                left_leg=[12.0, 10.0, 18.0, 0.0],
                right_leg=[12.0, 10.0, 18.0, 0.0],
            ),
            _kf(
                0.5,
                body_pos=[0.12, 0.0, 0.0],
                body_rot=[0.0, 0.0, 6.0],
                torso=[8.0, 0.0, -6.0],
                head=[-10.0, 0.0, -6.0],
                left_arm=[35.0, 20.0, 15.0, 60.0],
                right_arm=[95.0, 15.0, 20.0, 30.0],
                left_leg=[6.0, 10.0, 4.0, 0.0],
                right_leg=[6.0, 10.0, 12.0, 0.0],
            ),
            _kf(
                0.75,
                body_pos=[0.0, -0.04, 0.0],
                body_rot=[0.0, 0.0, 0.0],
                torso=[0.0, 4.0, 0.0],
                head=[0.0, 6.0, 4.0],
                left_arm=[110.0, 15.0, 25.0, 20.0],
                right_arm=[110.0, 15.0, 25.0, 20.0],
                left_leg=[12.0, 10.0, 18.0, 0.0],
                right_leg=[12.0, 10.0, 18.0, 0.0],
            ),
            _kf(
                1.0,
                body_pos=[-0.12, 0.0, 0.0],
                body_rot=[0.0, 0.0, -6.0],
                torso=[-8.0, 0.0, 6.0],
                head=[10.0, 0.0, 6.0],
                left_arm=[95.0, 15.0, 20.0, 30.0],
                right_arm=[35.0, 20.0, 15.0, 60.0],
                left_leg=[6.0, 10.0, 12.0, 0.0],
                right_leg=[6.0, 10.0, 4.0, 0.0],
            ),
        ],
        hold=False,
        loop=True,
    ),
}

ACTION_ALIASES: dict[str, str] = {
    "lie": "lie_down",
    "liedown": "lie_down",
    "lie_back": "lie_down",
    "supine": "lie_down",
    "躺下": "lie_down",
    "躺": "lie_down",
    "卧": "lie_down",
    "休息": "lie_down",
    "lie_right": "lie_down_right",
    "躺下右": "lie_down_right",
    "lie_down_left": "lie_down",
    "lie_down_head_right": "lie_down_right",
    "sit": "sit_down",
    "sitdown": "sit_down",
    "坐下": "sit_down",
    "坐": "sit_down",
    "kneel_down": "kneel",
    "kneeling": "kneel",
    "跪下": "kneel",
    "跪": "kneel",
    "crouch_down": "crouch",
    "squat": "crouch",
    "蹲下": "crouch",
    "蹲": "crouch",
    "stand": "stand_up",
    "standup": "stand_up",
    "get_up": "stand_up",
    "站起": "stand_up",
    "站起来": "stand_up",
    "起来": "stand_up",
    "站立": "stand_up",
    "reset": "stand_up",
    "伸懒腰": "stretch",
    "stretching": "stretch",
    "转圈": "spin",
    "旋转": "spin",
    "turn": "spin",
    "跳": "hop",
    "jump": "hop",
    "跳一下": "hop",
    "跳舞": "dance",
    "扭一扭": "dance",
    "sway": "dance",
    "stop": "stop_motion",
    "stop_motion": "stop_motion",
    "stop_animation": "stop_motion",
    "stop_anim": "stop_motion",
    "clear_motion": "stop_motion",
    "clear_animation": "stop_motion",
    "delete_motion": "stop_motion",
    "remove_motion": "stop_motion",
    "停止动画": "stop_motion",
    "停止": "stop_motion",
    "停下": "stop_motion",
    "别动了": "stop_motion",
    "删除动画": "stop_motion",
    "取消动画": "stop_motion",
}


def _parse_args(arguments: Any) -> dict[str, Any] | None:
    if isinstance(arguments, dict):
        return arguments
    if isinstance(arguments, str):
        raw = arguments.strip()
        if not raw:
            return None
        try:
            obj = json.loads(raw)
        except Exception:  # noqa: BLE001
            obj = _lenient_json(raw)
        return obj if isinstance(obj, dict) else None
    return None


def _clamp_num(value: Any, lo: float, hi: float, default: float) -> float:
    try:
        if isinstance(value, bool):
            return default
        v = float(value)
        if v != v:  # NaN
            return default
        return max(lo, min(hi, v))
    except (TypeError, ValueError):
        return default


def _keyframe_controls(item: dict[str, Any]) -> dict[str, Any]:
    sanitized = sanitize_controls(item)
    return {k: v for k, v in sanitized.items() if k in MOTION_CHANNEL_KEYS}


def parse_avatar_motion_call(arguments: Any) -> dict[str, Any] | None:
    """Normalise ``action`` / ``keyframes`` arguments into a motion payload."""
    obj = _parse_args(arguments)
    if not obj:
        return None

    keyframes = obj.get("keyframes")
    if isinstance(keyframes, list) and keyframes:
        normalized: list[dict[str, Any]] = []
        touched = False
        n = len(keyframes)
        for i, item in enumerate(keyframes):
            if not isinstance(item, dict):
                continue
            channels = _keyframe_controls(item)
            t_raw = item.get("t", item.get("time"))
            default_t = i / (n - 1) if n > 1 else 1.0
            t = _clamp_num(t_raw, 0.0, 1.0, default_t)
            if channels:
                touched = True
            normalized.append({"t": round(t, 4), **channels})
        if normalized and touched:
            normalized.sort(key=lambda k: k["t"])
            duration = _clamp_num(obj.get("duration"), 0.3, 12.0, 2.0)
            pingpong = bool(obj.get("pingpong"))
            loop = bool(obj.get("loop")) or pingpong
            hold = bool(obj.get("hold", True))
            return {
                "label": "自定义动作",
                "duration": round(duration, 2),
                "loop": loop,
                "pingpong": pingpong,
                "hold": False if loop else hold,
                "keyframes": normalized,
            }

    action = obj.get("action")
    if isinstance(action, str):
        key = action.strip().lower().replace("-", "_").replace(" ", "_")
        key = ACTION_ALIASES.get(key, key)
        if key == "stop_motion":
            return stop_motion_payload()
        preset = ACTIONS.get(key)
        if preset:
            motion = copy.deepcopy(preset)
            if obj.get("duration") is not None:
                motion["duration"] = round(
                    _clamp_num(obj.get("duration"), 0.4, 12.0, motion["duration"]), 2
                )
            return motion
    return None


def action_names() -> list[str]:
    return list(ACTIONS.keys())
