"""Async OpenAI-compatible client for the local Splash server."""
from __future__ import annotations

import json
import time
from typing import Any, AsyncIterator

import httpx


class LLMError(RuntimeError):
    pass


class LLMClient:
    def __init__(self, base_url: str, api_key: str, model: str) -> None:
        self.base_url = base_url.rstrip("/")
        self.model = model
        self._headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        self._client = httpx.AsyncClient(
            base_url=self.base_url,
            headers=self._headers,
            timeout=httpx.Timeout(connect=5.0, read=180.0, write=30.0, pool=10.0),
            limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
        )

    async def aclose(self) -> None:
        await self._client.aclose()

    async def health(self) -> dict[str, Any]:
        started = time.perf_counter()
        try:
            resp = await self._client.get("/models", timeout=httpx.Timeout(4.0))
            elapsed = (time.perf_counter() - started) * 1000
            if resp.status_code >= 400:
                return {
                    "ok": False,
                    "error": f"HTTP {resp.status_code}",
                    "latency_ms": round(elapsed, 1),
                }
            data = resp.json()
            items = data.get("data") or data.get("models") or []
            first = items[0] if items else {}
            return {
                "ok": True,
                "latency_ms": round(elapsed, 1),
                "model": first.get("id") or first.get("name") or self.model,
                "vision": bool(first.get("vision", False)),
                "context_length": first.get("context_length") or first.get("max_model_len"),
                "input_modalities": first.get("input_modalities") or [],
                "reasoning": first.get("reasoning"),
                "base_url": self.base_url,
            }
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "error": str(e), "base_url": self.base_url}

    def _payload(self, messages: list[dict[str, Any]], **overrides: Any) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "stream": True,
            "max_tokens": overrides.get("max_tokens", 900),
            "temperature": overrides.get("temperature", 0.75),
            "top_p": overrides.get("top_p", 0.85),
            "top_k": overrides.get("top_k", 20),
            "presence_penalty": overrides.get("presence_penalty", 1.1),
        }
        if overrides.get("frequency_penalty") is not None:
            payload["frequency_penalty"] = overrides["frequency_penalty"]
        # Per-request thinking switch: "none" disables reasoning, an effort name
        # ("low"/"medium"/"high"/"xhigh") enables it (Splash must not be started
        # with --reasoning-effort, which would override this).
        effort = overrides.get("reasoning_effort")
        if effort:
            payload["reasoning_effort"] = effort
        budget = overrides.get("thinking_budget")
        if budget is not None:
            payload["thinking_token_budget"] = int(budget)
        tools = overrides.get("tools")
        if tools:
            payload["tools"] = tools
        if overrides.get("tool_choice") is not None:
            payload["tool_choice"] = overrides["tool_choice"]
        return payload

    async def stream_events(
        self, messages: list[dict[str, Any]], **overrides: Any
    ) -> AsyncIterator[tuple[str, Any]]:
        """Yield ("reasoning" | "content", text) deltas and completed
        ("tool_call", {"id", "name", "arguments"}) entries from a streaming
        completion. Tool-call argument fragments are accumulated per index and
        emitted once the stream finishes (ordered by index)."""
        payload = self._payload(messages, **overrides)
        tool_calls: dict[int, dict[str, str]] = {}
        try:
            async with self._client.stream("POST", "/chat/completions", json=payload) as resp:
                if resp.status_code >= 400:
                    body = (await resp.aread()).decode("utf-8", "replace")
                    raise LLMError(f"模型服务返回 HTTP {resp.status_code}: {body[:300]}")
                async for line in resp.aiter_lines():
                    if not line:
                        continue
                    line = line.strip()
                    if line.startswith(":"):
                        continue
                    if line.startswith("data:"):
                        data = line[5:].strip()
                    elif line.startswith("{"):
                        data = line
                    else:
                        continue
                    if data == "[DONE]":
                        break
                    try:
                        chunk = json.loads(data)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(chunk, dict) and chunk.get("error"):
                        err = chunk["error"]
                        msg = err.get("message") if isinstance(err, dict) else str(err)
                        raise LLMError(f"模型服务错误: {msg}")
                    choices = chunk.get("choices") or []
                    if not choices:
                        continue
                    delta = choices[0].get("delta") or {}
                    reasoning = delta.get("reasoning_content") or delta.get("reasoning")
                    if reasoning:
                        yield "reasoning", reasoning
                    content = delta.get("content")
                    if content:
                        yield "content", content
                    for tc in delta.get("tool_calls") or []:
                        if not isinstance(tc, dict):
                            continue
                        raw_idx = tc.get("index", 0)
                        try:
                            idx = int(raw_idx)
                        except (TypeError, ValueError):
                            idx = 0
                        entry = tool_calls.setdefault(idx, {"id": "", "name": "", "arguments": ""})
                        if tc.get("id"):
                            entry["id"] = str(tc["id"])
                        fn = tc.get("function") or {}
                        if isinstance(fn, dict):
                            name = fn.get("name")
                            if name:
                                name_s = str(name)
                                if not entry["name"]:
                                    entry["name"] = name_s
                                elif not entry["name"].endswith(name_s):
                                    entry["name"] += name_s
                            args = fn.get("arguments")
                            if args:
                                entry["arguments"] += str(args)
        except httpx.HTTPError as e:
            raise LLMError(f"无法连接本地模型服务 ({self.base_url}): {e}") from e
        for idx in sorted(tool_calls):
            entry = tool_calls[idx]
            if entry.get("name") or entry.get("arguments"):
                yield "tool_call", entry

    async def stream_chat(
        self, messages: list[dict[str, Any]], **overrides: Any
    ) -> AsyncIterator[str]:
        """Yield visible content deltas only (reasoning tokens are skipped)."""
        async for kind, text in self.stream_events(messages, **overrides):
            if kind == "content":
                yield text

    async def complete(
        self, messages: list[dict[str, Any]], **overrides: Any
    ) -> str:
        """Non-streaming helper used by tests and diagnostics."""
        parts: list[str] = []
        async for delta in self.stream_chat(messages, **overrides):
            parts.append(delta)
        return "".join(parts)
