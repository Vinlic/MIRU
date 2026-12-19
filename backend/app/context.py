"""Context-window management for long conversations.

Inspired by pi coding agent's compaction design (``docs/compaction.md``):
when the running conversation exceeds a token budget, older turns are folded
into a structured, incrementally updated long-term memory summary while the
most recent turns stay verbatim. The previous summary is fed back into the
summarizer on every compaction so surviving context is carried forward rather
than lost, and the summary is injected into the system prompt as memory.
"""
from __future__ import annotations

import asyncio
import logging
import re
import time
from typing import Any

from . import config

log = logging.getLogger("miru.context")

_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")
_AMBIENT_PREFIX = "（系统自动观察"

SUMMARY_TEMPLATE = """## 用户画像与偏好
- (暂无)

## 重要事件与约定
- (暂无)

## 关系与共同记忆
- (暂无)

## 用户近况与情绪
- (暂无)

## 待续话题
- (暂无)

## 早期对话脉络
- (暂无)"""

SUMMARY_SYSTEM_PROMPT = f"""你是对话长期记忆整理助手。你会看到一段较早的对话记录（可能还包含旧版长期记忆摘要）。请把它压缩成一份供另一个 AI 继续陪伴用户时使用的「长期记忆摘要」。

要求：
- 严格使用以下格式（保留全部标题，每个小节用短横线要点；没有内容就写 (暂无)）：
{SUMMARY_TEMPLATE}
- 只记录对话中明确出现的信息，绝不编造；保留姓名、称呼、年龄/职业、喜好与雷点、重要的人/宠物/地点/日期/数字、约定和承诺、尚未聊完的话题，以及有意义的原话。
- 只把用户明确说过的内容记为用户事实；不要把助手自己的猜测、角色扮演、调侃、撒娇或一次性的露骨互动当成用户的稳定偏好或经历，也不要记录未经用户确认的推断。自动观察里的日常寒暄/调情互动最多概括为「日常陪伴互动」。
- 主人的个人身份设定由用户自己在设置里维护并拥有最高优先级；摘要里不要试图覆盖它，遇到明显矛盾或不确定的身份信息一律省略。
- 「早期对话脉络」按时间顺序简要列出这一段发生过的主要话题与变化，不要逐句复述。
- 如果提供了 <previous-summary>，必须保留其中仍然重要的信息，并与新记录合并、去重、修正更新；只有确实过时或不再重要的细节才可以删去。
- 使用简体中文，简洁紧凑，总长度控制在 600 字以内（最多不超过 900 字）。不要输出摘要之外的任何解释。"""


def estimate_tokens(text: str | None) -> int:
    """Rough token estimate (CJK ~1 token/char, other text ~3.2 chars/token)."""
    if not text:
        return 0
    s = str(text)
    cjk = len(_CJK_RE.findall(s))
    other = max(0, len(s) - cjk)
    return int(cjk + other / 3.2 + 0.999) + 2


def _message_text(message: dict[str, Any]) -> str:
    content = message.get("content")
    if isinstance(content, list):
        parts: list[str] = []
        for part in content:
            if isinstance(part, dict):
                if part.get("type") == "text":
                    parts.append(str(part.get("text") or ""))
                elif part.get("type") == "image_url":
                    parts.append("（图片）")
            elif isinstance(part, str):
                parts.append(part)
        return "\n".join(parts)
    return str(content or "")


def estimate_message_tokens(message: dict[str, Any]) -> int:
    return estimate_tokens(_message_text(message)) + 4


def estimate_messages_tokens(messages: list[dict[str, Any]]) -> int:
    return sum(estimate_message_tokens(m) for m in messages)


def render_transcript(messages: list[dict[str, Any]]) -> str:
    """Render history as labeled text so the summarizer doesn't continue it."""
    lines: list[str] = []
    for message in messages:
        role = message.get("role")
        text = _message_text(message).strip()
        if not text:
            continue
        if role == "assistant":
            label = "助手"
        elif text.startswith(_AMBIENT_PREFIX):
            label = "自动观察"
        else:
            label = "用户"
        if len(text) > 2000:
            text = text[:2000] + "…（截断）"
        lines.append(f"[{label}] {text}")
    return "\n".join(lines)


def find_compaction_cut(
    history: list[dict[str, Any]],
    keep_recent_tokens: int,
    keep_recent_messages: int | None = None,
) -> int:
    """Index where the kept verbatim suffix starts (always a user turn), or 0."""
    total = len(history)
    if total < 4:
        return 0
    acc = 0
    kept = 0
    cut = total
    for i in range(total - 1, -1, -1):
        acc += estimate_message_tokens(history[i])
        kept += 1
        if acc >= keep_recent_tokens or (keep_recent_messages and kept >= keep_recent_messages):
            cut = i
            break
    # Keep the suffix aligned to the start of a user turn.
    while cut < total and history[cut].get("role") != "user":
        cut += 1
    if cut <= 0 or cut >= total:
        # Fallback: summarize everything except the most recent exchange.
        last_user = total - 1
        while last_user >= 0 and history[last_user].get("role") != "user":
            last_user -= 1
        if last_user <= 0:
            return 0
        cut = last_user
    while cut > 0 and history[cut].get("role") != "user":
        cut -= 1
    return cut if cut > 0 else 0


def build_summary_messages(
    previous_summary: str, messages: list[dict[str, Any]]
) -> list[dict[str, str]]:
    transcript = render_transcript(messages)
    blocks: list[str] = []
    previous = (previous_summary or "").strip()
    if previous:
        blocks.append(
            "<previous-summary>\n"
            + previous
            + "\n</previous-summary>\n\n请保留旧摘要中仍然重要的信息，并与下面的新记录合并、去重、更新。"
        )
    blocks.append("<conversation>\n" + transcript + "\n</conversation>")
    blocks.append("请按照要求输出更新后的完整长期记忆摘要。")
    return [
        {"role": "system", "content": SUMMARY_SYSTEM_PROMPT},
        {"role": "user", "content": "\n\n".join(blocks)},
    ]


def _clean_summary(raw: str) -> str:
    s = (raw or "").strip()
    s = re.sub(r"^```[a-zA-Z]*\s*\n?", "", s)
    s = re.sub(r"\n?```\s*$", "", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    s = s.strip()
    if len(s) > config.CONTEXT_SUMMARY_MAX_CHARS:
        s = s[: config.CONTEXT_SUMMARY_MAX_CHARS].rstrip()
    return s


def _drop_leading_turn(history: list[dict[str, Any]]) -> None:
    if not history:
        return
    history.pop(0)
    while history and history[0].get("role") != "user":
        history.pop(0)


def enforce_hard_limit(session: Any) -> bool:
    """Last-resort safety cap if compaction is disabled/fails: drop oldest turns."""
    changed = False
    limit = max(4, config.HISTORY_MAX_MESSAGES)
    while session.history and (
        len(session.history) > limit
        or estimate_tokens(session.summary)
        + estimate_messages_tokens(session.history)
        > config.CONTEXT_HARD_LIMIT_TOKENS
    ):
        _drop_leading_turn(session.history)
        changed = True
    return changed


async def maybe_compact(session: Any, llm: Any) -> bool:
    """Compact older turns into session.summary when over the context budget."""
    if not config.CONTEXT_COMPACTION_ENABLED:
        enforce_hard_limit(session)
        return False
    tokens = estimate_tokens(session.summary) + estimate_messages_tokens(session.history)
    if (
        tokens <= config.CONTEXT_TRIGGER_TOKENS
        and len(session.history) <= config.CONTEXT_TRIGGER_MESSAGES
    ):
        return False
    cut = find_compaction_cut(
        session.history,
        config.CONTEXT_KEEP_RECENT_TOKENS,
        config.CONTEXT_KEEP_RECENT_MESSAGES,
    )
    if cut <= 0:
        enforce_hard_limit(session)
        return False
    prefix = list(session.history[:cut])
    suffix = list(session.history[cut:])
    messages = build_summary_messages(session.summary, prefix)
    parts: list[str] = []
    try:
        async for delta in llm.stream_chat(
            messages,
            max_tokens=config.CONTEXT_SUMMARY_MAX_TOKENS,
            temperature=0.3,
            top_p=0.9,
            top_k=20,
            presence_penalty=0.2,
            reasoning_effort="none",
        ):
            parts.append(delta)
    except asyncio.CancelledError:
        raise
    except Exception as e:  # noqa: BLE001
        log.warning("context compaction failed (%s); keeping history", e)
        enforce_hard_limit(session)
        return False
    summary = _clean_summary("".join(parts))
    if len(summary) < 20:
        log.warning("context compaction produced an empty/short summary; keeping history")
        enforce_hard_limit(session)
        return False
    session.summary = summary
    session.history = suffix
    session.compacted_messages += len(prefix)
    session.compaction_count += 1
    session.summary_updated_at = time.time()
    log.info(
        "compacted %d messages into %d-char memory summary; kept %d messages",
        len(prefix),
        len(summary),
        len(suffix),
    )
    return True


def summary_prompt_block(summary: str | None) -> str:
    s = (summary or "").strip()
    if not s:
        return ""
    return (
        "\n\n【长期记忆摘要（更早之前的对话）】\n"
        "以下是你和用户更早之前聊过的内容经过压缩后的记忆小结。它就是你自己真实记得的经历与事实；"
        "请自然地运用其中的信息，不要在回复里复述摘要，也不要提到「摘要」「压缩」之类的词。\n"
        "<memory_summary>\n"
        + s
        + "\n</memory_summary>"
    )
