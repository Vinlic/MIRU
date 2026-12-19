"""Avatar control protocol: whitelisting, clamping and streaming extraction of
``<ctrl>{...}</ctrl>`` tags out of the language model output.

The LLM emits one compact JSON object per control tag. Values are clamped to
safe joint ranges before they ever reach the 3D rig.
"""
from __future__ import annotations

import json
import re
from typing import Any, Iterable

EMOTIONS: list[str] = [
    "neutral",
    "happy",
    "playful",
    "shy",
    "surprised",
    "sad",
    "thinking",
    "relaxed",
]

EMOTION_ALIASES: dict[str, str] = {
    "joy": "happy",
    "joyful": "happy",
    "excited": "happy",
    "amused": "playful",
    "cheerful": "happy",
    "fun": "playful",
    "affectionate": "relaxed",
    "calm": "relaxed",
    "tender": "relaxed",
    "warm": "relaxed",
    "loving": "happy",
    "nervous": "shy",
    "embarrassed": "shy",
    "blush": "shy",
    "curious": "thinking",
    "thoughtful": "thinking",
    "confused": "thinking",
    "pensive": "thinking",
    "upset": "sad",
    "down": "sad",
    "angry": "sad",  # the rig has no dedicated angry face; keep it subtle
    "serious": "neutral",
    "normal": "neutral",
    "idle": "relaxed",
}

# Gestures implemented by the frontend pose presets (frontend/src/avatar/poses.ts).
GESTURE_NAMES: list[str] = [
    "wave",
    "open_palms",
    "hand_on_heart",
    "thinking_chin",
    "shy_hair",
    "skirt_lift",
    "point_self",
    "blush",
    "thumbs_up",
    "peace",
    "relaxed",
    "listening",
    "none",
]

GESTURE_ALIASES: dict[str, str] = {
    "hello": "wave",
    "hi": "wave",
    "greet": "wave",
    "greeting": "wave",
    "goodbye": "wave",
    "bye": "wave",
    "wave_hand": "wave",
    "waving": "wave",
    "hands_open": "open_palms",
    "open_hands": "open_palms",
    "open_arms": "open_palms",
    "arms_open": "open_palms",
    "shrug": "open_palms",
    "welcome": "open_palms",
    "heart": "hand_on_heart",
    "hand_over_heart": "hand_on_heart",
    "hand_to_heart": "hand_on_heart",
    "hand_on_chest": "hand_on_heart",
    "thinking": "thinking_chin",
    "think": "thinking_chin",
    "hand_on_chin": "thinking_chin",
    "chin": "thinking_chin",
    "shy": "shy_hair",
    "shy_hair_touch": "shy_hair",
    "tuck_hair": "shy_hair",
    "hair": "shy_hair",
    "curtsy": "skirt_lift",
    "lift_skirt": "skirt_lift",
    "hold_skirt": "skirt_lift",
    "pinch_skirt": "skirt_lift",
    "skirt": "skirt_lift",
    "dress": "skirt_lift",
    "提裙": "skirt_lift",
    "提裙礼": "skirt_lift",
    "提裙摆": "skirt_lift",
    "撩裙摆": "skirt_lift",
    "撩起裙摆": "skirt_lift",
    "point": "point_self",
    "point_to_self": "point_self",
    "pointing_self": "point_self",
    "blushing": "blush",
    "shy_blush": "blush",
    "thumb_up": "thumbs_up",
    "thumbs": "thumbs_up",
    "like": "thumbs_up",
    "v": "peace",
    "victory": "peace",
    "v_sign": "peace",
    "calm": "relaxed",
    "idle": "relaxed",
    "rest": "relaxed",
    "neutral": "relaxed",
    "listen": "listening",
    "attentive": "listening",
    "": "none",
}

ARG_RE = re.compile(r"-?\d+(?:\.\d+)?")
CTRL_OPEN_RE = re.compile(r"<\s*ctrl\s*>", re.IGNORECASE)
CTRL_CLOSE_RE = re.compile(r"<\s*/\s*ctrl\s*>", re.IGNORECASE)
THINK_OPEN_RE = re.compile(r"<\s*think\s*>", re.IGNORECASE)
THINK_CLOSE_RE = re.compile(r"<\s*/\s*think\s*>", re.IGNORECASE)
# Tool-call / tool-result markup accidentally emitted by chat templates or
# stray model tokens (<tool_call>{...}</tool_call>, <function_call>, ...).
_TOOL_TAG_NAMES = (
    "tool_call",
    "tool_response",
    "tool_result",
    "tool_use",
    "function_call",
    "function_results",
)
_TOOL_ALT = "|".join(_TOOL_TAG_NAMES)
TOOL_OPEN_RE = re.compile(rf"<\s*(?:{_TOOL_ALT})\b[^>]*>", re.IGNORECASE)
TOOL_CLOSE_RE = re.compile(rf"<\s*/\s*(?:{_TOOL_ALT})\s*>", re.IGNORECASE)
TOOL_BLOCK_RE = re.compile(
    rf"<\s*(?:{_TOOL_ALT})\b[^>]*>.*?<\s*/\s*(?:{_TOOL_ALT})\s*>",
    re.IGNORECASE | re.DOTALL,
)
TOOL_SELF_CLOSE_RE = re.compile(rf"<\s*/?\s*(?:{_TOOL_ALT})\b[^>]*/>", re.IGNORECASE)
TOOL_UNCLOSED_RE = re.compile(rf"<\s*(?:{_TOOL_ALT})\b[^>]*>.*$", re.IGNORECASE | re.DOTALL)
TOOL_TAG_RE = re.compile(rf"<\s*/?\s*(?:{_TOOL_ALT})\b[^>]*>", re.IGNORECASE)
KNOWN_TAG_NAMES = ("ctrl", "think", *_TOOL_TAG_NAMES)
TAG_PREFIXES = ("<ctrl>", "</ctrl>", "<think>", "</think>")

PENDING_TAG_SUFFIX_RE = re.compile(r"^<\s*(/?)\s*([A-Za-z_]*)\s*(/?)\s*(>?)\s*$")


def _is_pending_tag_tail(tail: str) -> bool:
    """True if ``tail`` (starting with <) may still become a known tag."""
    m = PENDING_TAG_SUFFIX_RE.match(tail)
    if not m:
        return False
    name = m.group(2).lower()
    if not name:
        return True
    if name in KNOWN_TAG_NAMES:
        return True
    return any(tag.startswith(name) for tag in KNOWN_TAG_NAMES)
_DIRTY_PREFIXES = (
    "reasoning",
    "thinking",
    "thought",
    "analysis",
    "plan:",
    "the user",
    "he's ",
    "he is ",
    "she's ",
    "she is ",
    "i should",
    "i need to",
    "i will ",
    "let's ",
    "let us ",
    "keep under",
    "keep it under",
    "under 45",
    "flirty,",
    "natural.",
    "<tool_call",
    "<tool_response",
    "<tool_result",
    "<tool_use",
    "<function_call",
    "<think",
    "画面变化：",
    "画面变化:",
    "画面情况：",
    "画面情况:",
    "判断：",
    "判断:",
    "分析：",
    "分析:",
    "思考：",
    "思考:",
    "推理：",
    "推理:",
    "决定：",
    "决定:",
    "结论：",
    "结论:",
    "理由：",
    "理由:",
    "观察画面：",
    "观察画面:",
    "观察画面，",
    "观察画面,",
    "观察画面 ",
    "画面观察：",
    "画面观察:",
    "画面内容：",
    "画面内容:",
    "画面分析：",
    "画面分析:",
    "画面判断：",
    "画面判断:",
    "画面描述：",
    "画面描述:",
    "观察内容：",
    "观察内容:",
    "观察结果：",
    "观察结果:",
    "观察到的：",
    "观察到的:",
    "观察到：",
    "观察到:",
    "观察到的画面：",
    "观察到的画面:",
    "观察到的内容：",
    "观察到的内容:",
    "视觉观察：",
    "视觉观察:",
    "图像观察：",
    "图像观察:",
    "连续画面：",
    "连续画面:",
    "从画面看：",
    "从画面看:",
    "从连续画面看：",
    "从连续画面看:",
    "从这组画面看：",
    "从这组画面看:",
    "画面显示：",
    "画面显示:",
    "画面中显示：",
    "画面中显示:",
    "画面里显示：",
    "画面里显示:",
    "观察：",
    "观察:",
    "回复策略：",
    "回复策略:",
    "是否开口：",
    "是否开口:",
    "是否回复：",
    "是否回复:",
    "输出：",
    "输出:",
)
_CN_META_PREFIXES = tuple(p for p in _DIRTY_PREFIXES if any("\u4e00" <= ch <= "\u9fff" for ch in p))
_DIRTY_OUTPUT_PATTERNS = (
    re.compile(r"\bkeep\s+(?:it\s+)?under\s+\d+\s*(?:chars|characters|words)\b", re.IGNORECASE),
    re.compile(r"\b(?:under|less\s+than)\s+\d+\s*(?:chars|characters|words)\b", re.IGNORECASE),
    re.compile(r"\bI\s+should\b", re.IGNORECASE),
    re.compile(r"\bI\s+need\s+to\b", re.IGNORECASE),
    re.compile(r"\bThe\s+user\b", re.IGNORECASE),
    re.compile(r"\bLet'?s\s+(?:tease|respond|reply|comment|ask|say)\b", re.IGNORECASE),
    re.compile(r"\bemotion\s+\w+\s*,\s*gesture\b", re.IGNORECASE),
    re.compile(r"^\s*(?:thoughts?|reasoning|analysis|plan|thinking)\s*[:：]", re.IGNORECASE | re.MULTILINE),
    re.compile(r"（自动观察\s*[·・]\s*非用户发言）|（实时观察\s*[·・]\s*非用户发言）"),
    re.compile(r"这是第\s*\d+\s*次自动观察|系统把这段画面按时间顺序拼成|请结合这组连续画面|按格式主动说一两句"),
    re.compile(r"【自动观察模式|【实时观察模式|【对话方式】|【肢体与表情控制】|控制标签格式："),
    re.compile(r"\{\{[A-Z0-9_]+\}\}|\[Memory\s+\d+\]"),
    re.compile(r"^\s*(?:画面变化|画面情况|画面|变化情况|变化|判断|分析|思考|推理|决定|结论|理由|观察结果|当前状态|是否开口|是否回复|回复策略|输出)\s*[:：]"),
    re.compile(
        r"^\s*(?:观察画面|画面观察|画面内容|画面分析|画面判断|画面描述|观察内容|观察结果|"
        r"观察到的?(?:画面|内容|情况)?|视觉观察|图像观察|连续画面)\s*(?:[:：,，]|\s)"
    ),
    re.compile(r"#\d+\s*(?:到|至|→|⇒|->|~|～|-|—)\s*#\d+"),
    re.compile(r"第?\s*\d+\s*帧\s*(?:到|至|→|⇒|->|~|～|-|—)\s*第?\s*\d+\s*帧"),
    re.compile(
        r"(?:保持安静|保持沉默|不出声|不开口|不回复|无需开口|不需要开口|不需要回应|不需要说话|无需回应)"
        r".{0,24}(?:刚说过话|刚刚才说|刚说过|变化不大|没有明显变化|没有新变化|继续观察|按规则|按提示|这一轮|此次)"
    ),
    re.compile(
        r"(?:刚说过话|刚刚才说|刚说过|变化不大|没有明显变化|没有新变化)"
        r".{0,24}(?:保持安静|保持沉默|不出声|不开口|不回复|继续观察|无需开口|不需要开口)"
    ),
    re.compile(r"^\s*(?:保持安静|保持沉默|静默|不回复|不出声|无需开口)[。.!！]?\s*$"),
)
# Chinese observation/reasoning draft that describes the contact sheet itself
# (e.g. "观察画面：虚拟手从 #1 到 #5 ..."). Everything from such a meta line on
# is never part of the spoken answer.
_META_OBS_TRUNCATE_RE = re.compile(
    r"(?:^|\n)[ \t]*(?:观察画面|画面观察|画面内容|画面分析|画面判断|画面描述|"
    r"观察内容|观察结果|观察到的?(?:画面|内容|情况)?|视觉观察|图像观察|连续画面)"
    r"(?:\s*[:：，,]|\s+)[\s\S]*$"
)
# Any line that cites contact-sheet cell numbers as a range (e.g. "#1 到 #5"
# or "第 1 帧到第 5 帧") is internal observation reasoning, never speech.
_LINE_FRAME_RANGE_RE = re.compile(
    r"^[^\n]*(?:#\d+\s*(?:到|至|→|⇒|->|~|～|-|—)\s*#\d+|"
    r"第?\s*\d+\s*帧\s*(?:到|至|→|⇒|->|~|～|-|—)\s*第?\s*\d+\s*帧)[^\n]*(?:\n|$)",
    re.MULTILINE,
)
_PROMPT_ECHO_RE = re.compile(
    r"(?:\r?\n){0,3}[ \t]*(?:"
    r"（自动观察|（实时观察|【自动观察模式|【实时观察模式|【对话方式】|【肢体与表情控制】|"
    r"这是第\s*\d+\s*次自动观察|系统把这段画面按时间顺序拼成|请结合这组连续画面|请结合连续画面|"
    r"\{\{[A-Z0-9_]+\}\}|\[Memory\s+\d+\]|请结合这组连续画面和上下文自己决定"
    r")[\s\S]*$"
)


def dirty_prefix_decision(buf: str) -> str:
    """Streaming guard for the first content tokens: "wait" | "dirty" | "clean".

    Normal Chinese replies (or a <ctrl> tag) return "clean" immediately; text
    that could be the beginning of leaked English reasoning / tool markup waits
    for a few more chars until it matches ("dirty") or diverges ("clean").
    """
    s = (buf or "").lstrip()
    if not s:
        return "wait"
    low = s.lower()
    if low.startswith("<ctrl"):
        return "clean"
    if s[0] == "<":
        for tag in (
            "<ctrl",
            "<think",
            "<tool_call",
            "<tool_response",
            "<tool_result",
            "<tool_use",
            "<function_call",
            "<function_results",
        ):
            if low.startswith(tag):
                return "clean" if tag == "<ctrl" else "dirty"
            if tag.startswith(low):
                return "wait"
        return "clean"
    for prefix in _DIRTY_PREFIXES:
        if low.startswith(prefix):
            return "dirty"
    if ord(s[0]) > 127:
        for prefix in _CN_META_PREFIXES:
            if low.startswith(prefix):
                return "dirty"
            if prefix.startswith(low):
                return "wait"
        return "clean"
    for prefix in _DIRTY_PREFIXES:
        if prefix.startswith(low):
            return "wait"
    return "clean"


def looks_like_dirty_output(raw: str) -> bool:
    """True if output looks polluted (leaked reasoning draft / tool markup)."""
    s = (raw or "").strip()
    if not s:
        return False
    if TOOL_OPEN_RE.search(s) or TOOL_CLOSE_RE.search(s):
        return True
    # A well-formed leading <ctrl>{...}</ctrl> block (legacy tags mode) is
    # expected metadata; judge the visible text that follows it.
    probe = re.sub(
        r"^<\s*ctrl\s*>\s*\{.*?\}\s*<\s*/\s*ctrl\s*>",
        "",
        s,
        count=1,
        flags=re.IGNORECASE | re.DOTALL,
    ).strip()
    for pattern in _DIRTY_OUTPUT_PATTERNS:
        if pattern.search(s) or (probe != s and pattern.search(probe)):
            return True
    # A long English planning paragraph before the Chinese answer.
    m = re.match(r"^([^\u4e00-\u9fff]{16,}?)(?=[\u4e00-\u9fff])", probe, re.DOTALL)
    if m:
        lead = m.group(1)
        letters = len(re.findall(r"[A-Za-z]", lead))
        if letters >= 12 and letters / max(1, len(lead)) > 0.45:
            return True
    return False


def salvage_clean_answer(raw: str) -> str:
    """Last-resort recovery: when reasoning was leaked before a stray tool tag
    followed by a natural Chinese answer, return just that answer."""
    m = re.search(
        rf"<\s*(?:{_TOOL_ALT})\b[^>]*>\s*([^\s<{{][\s\S]*)$",
        raw or "",
        re.IGNORECASE,
    )
    if m:
        candidate = strip_control_leaks(m.group(1)).strip()
        if candidate and re.search(r"[\u4e00-\u9fff]", candidate):
            return sanitize_display_text(candidate)
    # Otherwise, if a clean answer appeared before echoed prompt text /
    # template placeholders, salvage that leading part.
    m2 = re.search(
        r"(?:（自动观察|（实时观察|【自动观察模式|【实时观察模式|\{\{[A-Z0-9_]+\}\}|\[Memory\s+\d+\])",
        raw or "",
    )
    if m2 and m2.start() > 0:
        prefix = strip_control_leaks((raw or "")[: m2.start()]).strip()
        if prefix and re.search(r"[\u4e00-\u9fff]", prefix):
            return sanitize_display_text(prefix)
    # If sanitization removed a leaked tag / reasoning draft and what remains
    # is a clean natural answer, salvage that answer.
    cleaned = sanitize_display_text(raw or "")
    if (
        cleaned
        and cleaned != (raw or "").strip()
        and re.search(r"[\u4e00-\u9fff]", cleaned)
        and not looks_like_dirty_output(cleaned)
    ):
        return cleaned
    return ""


def _pending_ctrl_index(buf: str) -> int | None:
    """Index of a tail that may still become a control / closing tag next chunk."""
    lt = buf.rfind("<")
    if lt != -1 and _is_pending_tag_tail(buf[lt:]):
        return lt
    return None


def _balanced_json_end(s: str) -> int:
    """End index of a balanced JSON object/array starting at s[0], or -1."""
    if not s or s[0] not in "{[":
        return -1
    pairs = {"{": "}", "[": "]"}
    stack: list[str] = []
    in_str = False
    escape = False
    for i, ch in enumerate(s):
        if in_str:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch in "{[":
            stack.append(pairs[ch])
        elif ch in "}]":
            if stack and ch == stack[-1]:
                stack.pop()
                if not stack:
                    return i
            else:
                return -1
    return -1


def _strip_tool_markup(text: str) -> str:
    """Remove closed tool-call blocks; for a stray/unclosed <tool_call> tag keep
    following natural answer text (only strip a following JSON payload)."""
    s = TOOL_BLOCK_RE.sub("", text)
    s = TOOL_SELF_CLOSE_RE.sub("", s)
    out: list[str] = []
    pos = 0
    while True:
        m = TOOL_OPEN_RE.search(s, pos)
        if not m:
            out.append(s[pos:])
            break
        out.append(s[pos : m.start()])
        rest = s[m.end() :]
        stripped = rest.lstrip()
        if stripped and stripped[0] in "{[":
            end = _balanced_json_end(stripped)
            if end != -1:
                pos = m.end() + (len(rest) - len(stripped)) + end + 1
                continue
        pos = m.end()
    s = "".join(out)
    s = TOOL_CLOSE_RE.sub("", s)
    s = TOOL_TAG_RE.sub("", s)
    return s


THINK_BLOCK_RE = re.compile(
    r"<\s*think\b[^>]*>.*?<\s*/\s*think\s*>", re.IGNORECASE | re.DOTALL
)


def strip_control_leaks(text: str) -> str:
    # Keep guards for reasoning/thinking leaking into the visible text:
    # <think> blocks, accidental tool-call markup, echoed observation/system
    # prompt text, template placeholders, and Chinese observation drafts.
    s = THINK_BLOCK_RE.sub("", text or "")
    s = THINK_OPEN_RE.sub("", s)
    s = THINK_CLOSE_RE.sub("", s)
    s = _strip_tool_markup(s)
    s = _PROMPT_ECHO_RE.sub("", s)
    s = _META_OBS_TRUNCATE_RE.sub("", s)
    s = _LINE_FRAME_RANGE_RE.sub("", s)
    return s

# Joint ranges in the order they are serialized to the frontend.
ARM_RANGES = [(0.0, 130.0), (-30.0, 90.0), (-20.0, 60.0), (0.0, 130.0)]
ARM_KEYS = {
    "raise": ("raise", "lift", "up", "raised", "抬臂", "抬起"),
    "forward": ("forward", "front", "fwd", "前伸", "向前"),
    "spread": ("spread", "out", "outward", "open", "外展", "展开"),
    "elbow": ("elbow", "bend", "bent", "屈肘", "弯曲"),
}

CONTROL_TAG_DOC = (
    "控制标签是一段 JSON 姿态指令，会被前端实时解析并驱动 3D 角色。"
)

# OpenAI-compatible tool definition for the "tools" avatar control mode.
AVATAR_TOOL_NAME = "avatar_control"


def avatar_control_tool(allow_silent: bool = False) -> dict[str, Any]:
    """JSON schema for the avatar_control function tool.

    ``allow_silent`` adds the ambient-observation ``silent`` flag (keep quiet).
    """
    props: dict[str, Any] = {
        "emotion": {
            "type": "string",
            "enum": EMOTIONS,
            "description": "你的当前表情。",
        },
        "intensity": {
            "type": "number",
            "minimum": 0,
            "maximum": 1,
            "description": "情绪强度 0~1。",
        },
        "gaze": {
            "type": "array",
            "items": {"type": "number"},
            "minItems": 2,
            "maxItems": 2,
            "description": "[水平 -1~1, 垂直 -1~1]；[0,0] 是看着镜头。",
        },
        "head": {
            "type": "array",
            "items": {"type": "number"},
            "minItems": 3,
            "maxItems": 3,
            "description": "[偏航 -35~35, 俯仰 -25~25, 侧倾 -25~25]，单位度；正值分别为看向画面右侧、抬头、向右歪头。",
        },
        "torso": {
            "type": "array",
            "items": {"type": "number"},
            "minItems": 3,
            "maxItems": 3,
            "description": "[扭转 -20~20, 前倾 -15~15, 侧倾 -15~15]，单位度。",
        },
        "left_arm": {
            "type": "array",
            "items": {"type": "number"},
            "minItems": 4,
            "maxItems": 4,
            "description": "[raise 抬臂 0~130, forward 前伸 -30~90, spread 外展 -20~60, elbow 屈肘 0~130]；raise 0 自然下垂，90 水平抬起，130 举过头顶。",
        },
        "right_arm": {
            "type": "array",
            "items": {"type": "number"},
            "minItems": 4,
            "maxItems": 4,
            "description": "[raise 抬臂 0~130, forward 前伸 -30~90, spread 外展 -20~60, elbow 屈肘 0~130]；raise 0 自然下垂，90 水平抬起，130 举过头顶。",
        },
        "left_wrist": {
            "type": "number",
            "minimum": -60,
            "maximum": 60,
            "description": "左手腕旋转 -60~60。",
        },
        "right_wrist": {
            "type": "number",
            "minimum": -60,
            "maximum": 60,
            "description": "右手腕旋转 -60~60。",
        },
        "hips": {
            "type": "number",
            "minimum": -15,
            "maximum": 15,
            "description": "髋部重心左右摆动 -15~15。",
        },
        "left_grip": {
            "type": "number",
            "minimum": 0,
            "maximum": 1,
            "description": "左手手指抓握程度 0~1：0 张开，1 握紧/握拳（握东西时约 0.6~0.9，轻捧约 0.3~0.5）。",
        },
        "right_grip": {
            "type": "number",
            "minimum": 0,
            "maximum": 1,
            "description": "右手手指抓握程度 0~1：0 张开，1 握紧/握拳。",
        },
        "left_hand_pos": {
            "type": "array",
            "items": {"type": "number"},
            "minItems": 3,
            "maxItems": 3,
            "description": "左手 IK 目标位置（米，相对髋部中心）：[x 画面右/角色左侧, y 向上, z 向前/朝镜头]；胸口约 y=0.25、身前约 z=0.28、腹部约 y=0.10。设置后左臂用 IK 精确把手移到该点（超出臂长自动伸直）；双手在胸前握住/捧住物体时设左右手在物体两侧，例如 left_hand_pos [0.06,0.20,0.28]、right_hand_pos [-0.06,0.20,0.28] 并配 grip 0.6~0.9。不填则用 left_arm 角度控制。",
        },
        "right_hand_pos": {
            "type": "array",
            "items": {"type": "number"},
            "minItems": 3,
            "maxItems": 3,
            "description": "右手 IK 目标位置（米，相对髋部中心）：[x 画面右/角色左侧, y 向上, z 向前/朝镜头]；胸口约 y=0.25、身前约 z=0.28。与 left_hand_pos 配合可让双手在身前精确靠拢握住/捧住物体。",
        },
        "left_hand_ik": {
            "type": "number",
            "minimum": 0,
            "maximum": 1,
            "description": "左手 IK 权重（0~1，可选）；填了 left_hand_pos 会自动为 1，设 0 可取消 IK 回到 left_arm 角度控制。",
        },
        "right_hand_ik": {
            "type": "number",
            "minimum": 0,
            "maximum": 1,
            "description": "右手 IK 权重（0~1，可选）；填了 right_hand_pos 会自动为 1，设 0 可取消 IK 回到 right_arm 角度控制。",
        },
        "body_pos": {
            "type": "array",
            "items": {"type": "number"},
            "minItems": 3,
            "maxItems": 3,
            "description": "全身位置偏移（米）[x 画面右, y 上, z 朝镜头]，默认 [0,0,0]；躺下时约 [0,-0.7,0]，坐下约 [0,-0.5,0]。",
        },
        "body_rot": {
            "type": "array",
            "items": {"type": "number"},
            "minItems": 3,
            "maxItems": 3,
            "description": "全身绕髋部旋转（度）[yaw 水平转身, pitch 前后俯仰, roll 左右侧倾]；仰面横躺面向镜头、头朝画面左约 [0,0,90]，头朝右约 [0,0,-90]；向前趴下约 pitch 90。",
        },
        "left_leg": {
            "type": "array",
            "items": {"type": "number"},
            "minItems": 4,
            "maxItems": 4,
            "description": "左腿 [hip_forward 前抬 0~125, hip_spread 外展 0~65, knee_bend 屈膝 0~145, ankle 脚踝 -45~45]，度；全 0 为直立。",
        },
        "right_leg": {
            "type": "array",
            "items": {"type": "number"},
            "minItems": 4,
            "maxItems": 4,
            "description": "右腿 [hip_forward 前抬 0~125, hip_spread 外展 0~65, knee_bend 屈膝 0~145, ankle 脚踝 -45~45]，度；全 0 为直立。",
        },
        "action": {
            "type": "string",
            "enum": [
                "lie_down",
                "lie_down_right",
                "sit_down",
                "kneel",
                "crouch",
                "stand_up",
                "stretch",
                "spin",
                "hop",
                "dance",
                "stop_motion",
            ],
            "description": "播放内置全身动作或停止循环动画（用户要求全身动作时必填，不要只在台词里描述）：lie_down 仰面躺下（听到躺下/躺一会儿/休息一下用这个）、lie_down_right 仰面躺下头朝右、sit_down 坐下、kneel 跪下、crouch 蹲下、stand_up 站起回正（听到起来/站起来/站好用这个）、stretch 伸懒腰、spin 原地转一圈、hop 跳一下、dance 循环摇摆；stop_motion 停止并删除当前正在播放的循环/往复动画（听到停止动画/停下/别动了/删除动画时用）。",
        },
        "keyframes": {
            "type": "array",
            "description": "自定义动态动作关键帧（2~5 帧，t 从 0 到 1；未写字段沿用上一帧/动作开始时）；用于模型自己编排连续/特殊动作，例如慢慢躺下再抬手、躺下后坐起来。用户要求复杂动态动作时用它（优先于 action 或配合使用）。",
            "items": {
                "type": "object",
                "properties": {
                    "t": {"type": "number", "minimum": 0, "maximum": 1, "description": "归一化时间 0~1"},
                    "body_pos": {"type": "array", "items": {"type": "number"}, "minItems": 3, "maxItems": 3},
                    "body_rot": {"type": "array", "items": {"type": "number"}, "minItems": 3, "maxItems": 3},
                    "left_leg": {"type": "array", "items": {"type": "number"}, "minItems": 4, "maxItems": 4},
                    "right_leg": {"type": "array", "items": {"type": "number"}, "minItems": 4, "maxItems": 4},
                    "left_arm": {"type": "array", "items": {"type": "number"}, "minItems": 4, "maxItems": 4},
                    "right_arm": {"type": "array", "items": {"type": "number"}, "minItems": 4, "maxItems": 4},
                    "left_wrist": {"type": "number"},
                    "right_wrist": {"type": "number"},
                    "left_grip": {"type": "number", "minimum": 0, "maximum": 1},
                    "right_grip": {"type": "number", "minimum": 0, "maximum": 1},
                    "left_hand_pos": {"type": "array", "items": {"type": "number"}, "minItems": 3, "maxItems": 3},
                    "right_hand_pos": {"type": "array", "items": {"type": "number"}, "minItems": 3, "maxItems": 3},
                    "left_hand_ik": {"type": "number", "minimum": 0, "maximum": 1},
                    "right_hand_ik": {"type": "number", "minimum": 0, "maximum": 1},
                    "head": {"type": "array", "items": {"type": "number"}, "minItems": 3, "maxItems": 3},
                    "torso": {"type": "array", "items": {"type": "number"}, "minItems": 3, "maxItems": 3},
                    "gaze": {"type": "array", "items": {"type": "number"}, "minItems": 2, "maxItems": 2},
                    "hips": {"type": "number"},
                },
            },
        },
        "duration": {
            "type": "number",
            "minimum": 0.3,
            "maximum": 12,
            "description": "动作时长（秒）；keyframes 默认 2.0，action 可覆盖默认时长。",
        },
        "hold": {
            "type": "boolean",
            "description": "自定义 keyframes 结束时是否保持最后一帧姿势（默认 true）；短暂动作（转圈/跳/伸懒腰）可设 false 恢复原姿势。",
        },
        "loop": {
            "type": "boolean",
            "description": "自定义 keyframes 是否循环播放（默认 false）；正向循环时首尾关键帧应一致。",
        },
        "pingpong": {
            "type": "boolean",
            "description": "自定义 keyframes 是否往复播放（默认 false）：true 时自动循环前进→倒放→前进（等效 loop，关键帧只需写单程，无需首尾一致）；适合左右摇摆、点头、挥手等来回动画。",
        },
        "gesture": {
            "type": "string",
            "enum": GESTURE_NAMES,
            "description": (
                "语义手势预设，会自动带动手臂：wave 挥手/打招呼，open_palms 摊手/欢迎/期待，"
                "hand_on_heart 抚心/真诚感谢，thinking_chin 托腮思考，shy_hair 害羞撩发，"
                "skirt_lift 提裙礼，point_self 指自己/得意，blush 捧脸脸红，thumbs_up 点赞，"
                "peace 比耶/胜利，relaxed 自然放松，listening 倾听，none 无动作。"
            ),
        },
    }
    if allow_silent:
        props["silent"] = {
            "type": "boolean",
            "description": "仅自动观察模式使用：true = 保持安静、不开口（不要写任何台词）；false 或省略 = 开口说话。",
        }
    return {
        "type": "function",
        "function": {
            "name": AVATAR_TOOL_NAME,
            "description": (
                "设置你（3D 角色）的表情、视线、头部、躯干、四肢姿态、手指握持和手部位置（双手握住/捧住东西用 left_hand_pos/right_hand_pos + left_grip/right_grip），以及全身动作（躺下/坐下/站起等）。"
                "每次回复开头先调用一次；工具返回后再直接写台词正文。"
                "简单全身动作填 action；自定义动态动作填 keyframes（duration/hold/loop 可选）。"
                "这个工具只控制身体，不要在台词里提到工具名、参数或 JSON。"
            ),
            "parameters": {
                "type": "object",
                "properties": props,
                "required": ["emotion"],
            },
        },
    }


STOP_MOTION_TOOL_NAME = "stop_avatar_motion"


def stop_motion_tool() -> dict[str, Any]:
    """Dedicated tool for deleting the currently looping/ping-pong motion."""
    return {
        "type": "function",
        "function": {
            "name": STOP_MOTION_TOOL_NAME,
            "description": (
                "停止并删除当前正在播放的循环/往复全身动画（角色平滑回到动画前的姿势）。"
                "只要用户要求停止动画、别动了、删除动画，或你主动决定结束循环动画，就调用这个工具；"
                "如果还想让角色站直，随后再调用 avatar_control 的 action='stand_up'。"
            ),
            "parameters": {"type": "object", "properties": {}},
        },
    }


def parse_avatar_tool_call(arguments: Any) -> tuple[bool, dict[str, Any] | None]:
    """Parse an avatar_control tool call's arguments.

    Returns ``(silent, controls)``. ``silent`` is true only for the ambient
    observation flag; ``controls`` is the sanitized control patch or None.
    """
    obj: Any = None
    if isinstance(arguments, dict):
        obj = arguments
    elif isinstance(arguments, str):
        raw = arguments.strip()
        if not raw:
            return False, None
        try:
            obj = json.loads(raw)
        except Exception:  # noqa: BLE001
            obj = _lenient_json(raw)
    if not isinstance(obj, dict):
        return False, None
    silent_val = obj.get("silent")
    silent = silent_val is True or (isinstance(silent_val, str) and silent_val.strip().lower() in ("true", "1", "yes"))
    controls = sanitize_controls(obj)
    return silent, controls or None


def emotion_names() -> list[str]:
    return EMOTIONS


def _num(value: Any, lo: float, hi: float, default: float = 0.0) -> float:
    if isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        v = float(value)
    elif isinstance(value, str):
        m = ARG_RE.search(value)
        if not m:
            return default
        v = float(m.group(0))
    else:
        return default
    if v != v:  # NaN
        return default
    return round(max(lo, min(hi, v)), 2)


def _vec(value: Any, ranges: Iterable[tuple[float, float]]) -> list[float]:
    ranges = list(ranges)
    if isinstance(value, dict):
        # e.g. {"x": 0.2, "y": -0.1}
        value = [value.get(k, 0) for k in ("x", "y", "z", "w")][: len(ranges)]
    if not isinstance(value, (list, tuple)):
        value = [value]
    out: list[float] = []
    for i, (lo, hi) in enumerate(ranges):
        out.append(_num(value[i] if i < len(value) else 0, lo, hi))
    return out


def _arm(value: Any) -> list[float]:
    if isinstance(value, dict):
        lowered = {str(k).lower(): v for k, v in value.items()}
        picked: list[Any] = []
        for canon, aliases in ARM_KEYS.items():
            found = 0
            for a in aliases:
                if a in lowered:
                    found = lowered[a]
                    break
            picked.append(found)
        value = picked
    return _vec(value, ARM_RANGES)


def _single(value: Any, lo: float, hi: float) -> float:
    if isinstance(value, dict):
        for k in ("value", "v", "x", "angle"):
            if k in value:
                return _num(value[k], lo, hi)
        nums = [v for v in value.values() if isinstance(v, (int, float))]
        return _num(nums[0] if nums else 0, lo, hi)
    if isinstance(value, (list, tuple)):
        value = value[0] if value else 0
    return _num(value, lo, hi)


def sanitize_controls(raw: Any) -> dict[str, Any]:
    """Clamp an untrusted control object into the whitelisted schema."""
    if not isinstance(raw, dict):
        return {}
    # Some models wrap the payload in {"controls": {...}} or {"pose": {...}}.
    for wrapper in ("controls", "pose", "avatar", "action"):
        if isinstance(raw.get(wrapper), dict):
            raw = raw[wrapper]
            break
    out: dict[str, Any] = {}

    emo = raw.get("emotion", raw.get("expression", raw.get("mood")))
    if isinstance(emo, str):
        key = emo.strip().lower()
        key = EMOTION_ALIASES.get(key, key)
        if key in EMOTIONS:
            out["emotion"] = key

    if "intensity" in raw:
        out["intensity"] = _num(raw["intensity"], 0.0, 1.0, 0.75)

    if "gaze" in raw and raw["gaze"] is not None:
        out["gaze"] = _vec(raw["gaze"], [(-1, 1), (-1, 1)])
    if "head" in raw and raw["head"] is not None:
        out["head"] = _vec(raw["head"], [(-35, 35), (-25, 25), (-25, 25)])
    if "torso" in raw and raw["torso"] is not None:
        out["torso"] = _vec(raw["torso"], [(-20, 20), (-15, 15), (-15, 15)])

    for key in ("left_arm", "right_arm"):
        if key in raw and raw[key] is not None:
            out[key] = _arm(raw[key])
    # tolerate {"arms": {"left": [...], "right": [...]}}
    if isinstance(raw.get("arms"), dict):
        arms = raw["arms"]
        for side in ("left", "right"):
            if side in arms and f"{side}_arm" not in out:
                out[f"{side}_arm"] = _arm(arms[side])

    if "left_wrist" in raw and raw["left_wrist"] is not None:
        out["left_wrist"] = _single(raw["left_wrist"], -60, 60)
    if "right_wrist" in raw and raw["right_wrist"] is not None:
        out["right_wrist"] = _single(raw["right_wrist"], -60, 60)
    if "hips" in raw and raw["hips"] is not None:
        out["hips"] = _single(raw["hips"], -15, 15)

    if "body_pos" in raw and raw["body_pos"] is not None:
        out["body_pos"] = _vec(raw["body_pos"], [(-1.5, 1.5), (-1.1, 1.0), (-1.0, 1.0)])
    if "body_rot" in raw and raw["body_rot"] is not None:
        out["body_rot"] = _vec(raw["body_rot"], [(-360.0, 360.0), (-100.0, 100.0), (-100.0, 100.0)])
    for leg_key in ("left_leg", "right_leg"):
        if leg_key in raw and raw[leg_key] is not None:
            out[leg_key] = _vec(raw[leg_key], [(-35.0, 125.0), (-15.0, 65.0), (0.0, 145.0), (-45.0, 45.0)])

    for grip_key in ("left_grip", "right_grip"):
        if grip_key in raw and raw[grip_key] is not None:
            out[grip_key] = _num(raw[grip_key], 0.0, 1.0, 0.0)
    for side in ("left", "right"):
        pos_key = f"{side}_hand_pos"
        if pos_key in raw and raw[pos_key] is not None and isinstance(raw[pos_key], (list, tuple, dict)):
            out[pos_key] = _vec(raw[pos_key], [(-0.75, 0.75), (-0.6, 0.9), (-0.25, 0.8)])
            out[f"{side}_hand_ik"] = 1.0
        ik_key = f"{side}_hand_ik"
        if ik_key in raw and raw[ik_key] is not None:
            v = raw[ik_key]
            if isinstance(v, bool):
                out[ik_key] = 1.0 if v else 0.0
            else:
                out[ik_key] = _num(v, 0.0, 1.0, 0.0)

    gesture = raw.get("gesture", raw.get("action_name"))
    if isinstance(gesture, str):
        key = gesture.strip().lower().replace("-", "_").replace(" ", "_")
        key = GESTURE_ALIASES.get(key, key)
        if key in GESTURE_NAMES:
            out["gesture"] = key

    return out


def merge_controls(base: dict[str, Any] | None, patch: dict[str, Any] | None) -> dict[str, Any]:
    merged = dict(base or {})
    if patch:
        merged.update(patch)
    return merged


def _lenient_json(block: str) -> Any | None:
    s = block.strip()
    s = re.sub(r"^```(?:json)?\s*", "", s, flags=re.IGNORECASE)
    s = re.sub(r"\s*```$", "", s)
    start = s.find("{")
    end = s.rfind("}")
    if start == -1:
        return None
    candidate = s[start : end + 1] if end > start else s[start:]
    for attempt in (candidate, re.sub(r",\s*([}\]])", r"\1", candidate)):
        try:
            return json.loads(attempt)
        except Exception:  # noqa: BLE001
            continue
    fixed = candidate.replace("“", '"').replace("”", '"')
    fixed = re.sub(r",\s*([}\]])", r"\1", fixed)
    try:
        return json.loads(fixed)
    except Exception:  # noqa: BLE001
        return None


def parse_controls_block(block: str) -> dict[str, Any] | None:
    obj = _lenient_json(block)
    if isinstance(obj, list):
        merged: dict[str, Any] = {}
        for item in obj:
            merged.update(sanitize_controls(item))
        return merged or None
    controls = sanitize_controls(obj)
    return controls or None


class CtrlStreamParser:
    """Incrementally strips reasoning/tool-tag leaks and legacy ``<ctrl>``
    blocks from a token stream and returns human-readable text plus sanitized
    control objects.

    Only the canonical ``<ctrl>{...}</ctrl>`` form is recognised (legacy tags
    mode); accidental ``<tool_call>``/``<function_call>`` blocks, stray tool
    tags and ``<think>`` blocks are discarded and never shown or spoken.
    """

    def __init__(self) -> None:
        self.buf = ""
        self._started = False
        self._startup = True
        self._in_think = False
        self._in_tool = False

    def feed(self, chunk: str) -> tuple[str, list[dict[str, Any]]]:
        self.buf += chunk
        return self._drain(final=False)

    def flush(self) -> tuple[str, list[dict[str, Any]]]:
        return self._drain(final=True)

    def _drain(self, final: bool) -> tuple[str, list[dict[str, Any]]]:
        out: list[str] = []
        controls: list[dict[str, Any]] = []

        while self.buf:
            # ---- inside a <tool_call> block: discard until its closing tag ----
            if self._in_tool:
                close = TOOL_CLOSE_RE.search(self.buf)
                if close:
                    self.buf = self.buf[close.end() :]
                    self._in_tool = False
                    continue
                keep = len("</function_results>") + 8
                self.buf = self.buf[-keep:] if not final else ""
                if final:
                    self._in_tool = False
                break

            # ---- inside a <think> block: discard until its closing tag ----
            if self._in_think:
                close = THINK_CLOSE_RE.search(self.buf)
                if close:
                    self.buf = self.buf[close.end() :]
                    self._in_think = False
                    continue
                self.buf = self.buf[-(len("</think>") + 8) :] if not final else ""
                if final:
                    self._in_think = False
                break

            if self._startup:
                stripped = self.buf.lstrip(" \t\r\n")
                if not stripped:
                    self.buf = ""
                    break
                self._startup = False

            think = THINK_OPEN_RE.search(self.buf)
            tool_open = TOOL_OPEN_RE.search(self.buf)
            ctrl_legacy = CTRL_OPEN_RE.search(self.buf)
            close_think = THINK_CLOSE_RE.search(self.buf)
            close_tool = TOOL_CLOSE_RE.search(self.buf)

            candidates: list[tuple[int, int, re.Match[str]]] = []
            if think:
                candidates.append((think.start(), 0, think))
            if tool_open:
                candidates.append((tool_open.start(), 3, tool_open))
            if ctrl_legacy:
                candidates.append((ctrl_legacy.start(), 2, ctrl_legacy))
            if close_think:
                candidates.append((close_think.start(), -1, close_think))
            if close_tool:
                candidates.append((close_tool.start(), -1, close_tool))

            if candidates:
                pos, kind, match = min(candidates, key=lambda c: (c[0], c[1]))
                if kind == -1:
                    # Stray closing tag (e.g. after a control JSON): drop it.
                    before = self.buf[:pos]
                    if before:
                        out.append(before)
                    self.buf = self.buf[match.end() :]
                    continue
                if kind == 3:
                    # ---- <tool_call> / <function_call> markup is never shown ----
                    before = self.buf[:pos]
                    if before:
                        out.append(before)
                    rest = self.buf[match.end() :]
                    if match.group(0).rstrip().endswith("/>"):
                        self.buf = rest
                        continue
                    stripped = rest.lstrip()
                    if not stripped:
                        if final:
                            self.buf = ""
                            break
                        self.buf = self.buf[pos:]
                        break
                    first = stripped[0]
                    if ord(first) > 127:
                        # Natural text after a stray tool tag (e.g. a model using
                        # <tool_call> as a separator before its real answer):
                        # drop only the tag and keep parsing the answer.
                        self.buf = rest
                        continue
                    # Tool-like payload: drop a closed block, or an unclosed
                    # JSON payload, otherwise discard until closing/EOF.
                    close = TOOL_CLOSE_RE.search(rest)
                    if close:
                        self.buf = rest[close.end() :]
                        continue
                    if first in "{[":
                        end = _balanced_json_end(stripped)
                        if end != -1:
                            self.buf = stripped[end + 1 :]
                            continue
                        if final:
                            self.buf = ""
                            break
                        self.buf = self.buf[pos:]
                        break
                    if final:
                        self.buf = ""
                        break
                    keep = len("</function_results>") + 8
                    self.buf = rest[-keep:] if len(rest) > keep else rest
                    self._in_tool = True
                    break
                if kind == 0:
                    # ---- <think> reasoning is never shown ----
                    before = self.buf[:pos]
                    if before:
                        out.append(before)
                    rest = self.buf[match.end() :]
                    close = THINK_CLOSE_RE.search(rest)
                    if close:
                        self.buf = rest[close.end() :]
                        continue
                    keep = len("</think>") + 8
                    self.buf = (
                        rest[-keep:]
                        if (not final and len(rest) > keep)
                        else ("" if final else rest)
                    )
                    self._in_think = not final
                    break

                before = self.buf[:pos]
                if before:
                    out.append(before)

                # ---- canonical <ctrl> ... </ctrl> (legacy tags mode) ----
                rest = self.buf[match.end() :]
                close = CTRL_CLOSE_RE.search(rest)
                if not close:
                    if final:
                        self.buf = ""
                        break
                    self.buf = self.buf[pos:]
                    break
                parsed = parse_controls_block(rest[: close.start()])
                if parsed:
                    controls.append(parsed)
                self.buf = rest[close.end() :]
                continue

            if final:
                out.append(self.buf)
                self.buf = ""
                break

            # Hold back a tail that may become a tag across chunk boundaries
            # ("<", "<ct", "<ctrl>", "</...").
            hold_idx = _pending_ctrl_index(self.buf)
            if hold_idx is not None:
                if hold_idx > 0:
                    out.append(self.buf[:hold_idx])
                self.buf = self.buf[hold_idx:]
            else:
                out.append(self.buf)
                self.buf = ""
            break

        text = "".join(out)
        if text:
            if not self._started:
                text = text.lstrip(" \t\r\n")
                if text:
                    self._started = True
        return text, controls


# ---------------------------------------------------------------------------
# Speech helpers
# ---------------------------------------------------------------------------
EMOJI_RE = re.compile(
    "["
    "\U0001f300-\U0001faff"
    "\U0001f000-\U0001f2ff"
    "\U00002600-\U000027bf"
    "\U0000fe00-\U0000fe0f"
    "\U0000200d"
    "\U000020e3"
    "\U00002190-\U000021ff"
    "\U00002b00-\U00002bff"
    "]+",
    flags=re.UNICODE,
)

SENTENCE_END = "。！？!?；;\n"
TRAILING_JOINERS = "。！？!?…～~；;”’」』）)】\n "
SOFT_BREAK = "，,、：:—"


STAR_ACTION_RE = re.compile(r"\*[^*\n]{1,80}\*")
BOLD_RE = re.compile(r"\*\*([^*\n]{1,120})\*\*")


def strip_actions(text: str) -> str:
    """Remove role-play stage directions such as *眨眨眼* from model output."""
    s = BOLD_RE.sub(r"\1", text)
    s = STAR_ACTION_RE.sub("", s)
    return s


def sanitize_display_text(text: str) -> str:
    """Final polish for what the chat bubble shows (and what history stores)."""
    s = strip_actions(text)
    s = strip_control_leaks(s)
    s = re.sub(r"```[a-zA-Z]*", "", s).replace("`", "")
    s = re.sub(r"^[ \t]*\n+", "", s.strip())
    s = re.sub(r"[ \t]+\n", "\n", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    s = re.sub(r"[ \t]{2,}", " ", s)
    return s.strip()


PAUSE_RUN_RE = re.compile(r"…+|\.{3,}|。{3,}|·{3,}|[~～]+|[—–]{2,}|-{2,}")
SPEECH_CONTENT_RE = re.compile(r"[\u4e00-\u9fffA-Za-z0-9]")
ALLOWED_SPEECH_RE = re.compile(r"[^\u4e00-\u9fffA-Za-z0-9，。！？；：、,.!?;:'\"“”‘’()%\- ]")


def _pause_token(match: re.Match[str]) -> str:
    """Normalise ellipses / tilde / dash runs that make TTS emit glitchy audio.

    Leading runs are dropped, trailing runs become a short full stop, and runs
    between words become a comma pause. This keeps the *display* text intact
    (the bubble still shows “……”) while giving TTS clean prosody.
    """
    before = match.string[: match.start()]
    after = match.string[match.end() :]
    has_before = bool(SPEECH_CONTENT_RE.search(before))
    has_after = bool(SPEECH_CONTENT_RE.search(after))
    if not has_before:
        return ""
    if not has_after:
        return "。"
    return "，"


def clean_for_speech(text: str) -> str:
    """Strip things a TTS model should not read out loud.

    Besides tags / emoji / markdown, this normalises typographic runs such as
    ``……``, ``～～`` and ``——`` (a common source of garbled audio clips in
    Qwen3-TTS) and returns "" for punctuation-only chunks so they are skipped
    entirely instead of being synthesised.
    """
    s = strip_control_leaks(text)
    s = strip_actions(s)
    s = EMOJI_RE.sub("", s)
    s = re.sub(r"[\u200b-\u200f\ufeff]", "", s)
    s = re.sub(r"```[a-zA-Z]*", "", s)
    s = s.replace("`", "").replace("*", "").replace("#", "")
    s = re.sub(r"\[(.*?)\]\((.*?)\)", r"\1", s)  # markdown links
    s = re.sub(r"（[^（）\n]{1,24}）|\([^()\n]{1,24}\)", "", s)
    s = re.sub(r"[ \t]+", " ", s)
    s = re.sub(r"\s*\n+\s*", " ", s)
    # Ellipses, tilde runs and dash runs -> clean pause punctuation.
    s = PAUSE_RUN_RE.sub(_pause_token, s)
    # Collapse repeated punctuation.
    s = re.sub(r"[!！]{2,}", "！", s)
    s = re.sub(r"[?？]{2,}", "？", s)
    s = re.sub(r"[，,]{2,}", "，", s)
    s = re.sub(r"。{2,}", "。", s)
    s = re.sub(r"[；;]{2,}", "；", s)
    s = re.sub(r"[，,、\s]+([。！？!?；;])", r"\1", s)
    s = re.sub(r"([。！？!?；;])[，,、\s]+", r"\1", s)
    s = re.sub(r"([。！？!?；;])[。！？!?；;]+", r"\1", s)
    # Keep only speakable characters and ordinary punctuation.
    s = ALLOWED_SPEECH_RE.sub("", s)
    # Trim leading/trailing pause punctuation.
    s = re.sub(r"^[\s，,、；;：:.!！?？\-]+", "", s)
    s = re.sub(r"[\s，,、；;：:\-]+$", "", s)
    s = re.sub(r"[ \t]{2,}", " ", s).strip()
    if not SPEECH_CONTENT_RE.search(s):
        return ""
    return s


def split_for_tts(buffer: str, max_chars: int = 64) -> tuple[list[str], str]:
    """Cut completed sentences off the front of ``buffer`` for low-latency TTS.

    Returns (chunks, remainder). The remainder stays buffered until more text
    or the final flush arrives.
    """
    chunks: list[str] = []
    start = 0
    i = 0
    n = len(buffer)
    soft_min = 22 if not chunks else 28

    while i < n:
        ch = buffer[i]
        is_end = ch in SENTENCE_END
        if ch == ".":
            nxt = buffer[i + 1] if i + 1 < n else ""
            prev = buffer[i - 1] if i > 0 else ""
            # Don't split decimals (3.5) or ellipses; split sentence periods.
            is_end = not (nxt.isdigit() or (prev.isdigit() and nxt and not nxt.isspace()))
        if is_end:
            j = i + 1
            while j < n and buffer[j] in TRAILING_JOINERS:
                j += 1
            piece = buffer[start:j].strip()
            if piece:
                chunks.append(piece)
            start = j
            i = j
            continue
        if ch in SOFT_BREAK and (i - start + 1) >= soft_min:
            piece = buffer[start : i + 1].strip()
            if piece:
                chunks.append(piece)
            start = i + 1
            i += 1
            continue
        if (i - start + 1) >= max_chars:
            window = buffer[start : i + 1]
            cut = max(window.rfind("，"), window.rfind(","), window.rfind("、"))
            if cut >= 12:
                end = start + cut + 1
            else:
                end = i + 1
            piece = buffer[start:end].strip()
            if piece:
                chunks.append(piece)
            start = end
            i = end
            continue
        i += 1

    return chunks, buffer[start:]
