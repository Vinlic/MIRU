#!/usr/bin/env python3
"""Download MIRU's local models (speech + Qwen4 LLM) with live progress.

Primary source: Hugging Face endpoint (default https://hf-mirror.com, override
with ``HF_ENDPOINT``). Fallback: ModelScope mirror. Large files are downloaded
with parallel HTTP ranges, verified against the listed SHA-256, and resumable
via a sidecar bitmap (``*.part.state``) if the process is interrupted.

Progress protocol (for MIRU.app): each progress line is
    MIRU_PROGRESS <percent> <message>
where <percent> is mapped into ``MIRU_PROGRESS_RANGE="start,end"`` when set.

Usage:
    python scripts/fetch_models.py                  # speech models (TTS + ASR)
    python scripts/fetch_models.py qwen4 qwen4_draft
    python scripts/fetch_models.py tts asr qwen4 qwen4_draft
    python scripts/fetch_models.py tts_clone        # optional Qwen3-TTS Base (~3.1 GB)
    python scripts/fetch_models.py whisper          # optional Whisper fallback
"""
from __future__ import annotations

import concurrent.futures
import hashlib
import json
import os
import sys
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOME = Path.home()
WORKERS = int(os.environ.get("FETCH_WORKERS", "16"))
CHUNK = 4 * 1024 * 1024  # 4 MiB ranges

HF_ENDPOINT = (os.environ.get("HF_ENDPOINT") or "https://hf-mirror.com").strip().rstrip("/")
FETCH_SOURCE = (os.environ.get("MIRU_FETCH_SOURCE") or "hf").strip().lower()
SOURCES = ["ms", "hf"] if FETCH_SOURCE in ("ms", "modelscope") else ["hf", "ms"]


def _env_dir(name: str, default: Path) -> Path:
    value = os.environ.get(name)
    return Path(value).expanduser() if value else default


QWEN4_DIR = _env_dir("QWEN4_MODEL_DIR", HOME / "models" / "Qwen4-35B-A3B-Uncensored-GGUF")
QWEN4_DRAFT_DIR = _env_dir("QWEN4_DRAFT_DIR", HOME / "models" / "Qwen4-35B-A3B-Dflash2")
QWEN4_REPO = os.environ.get("QWEN4_MODEL_REPO", "OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF")
QWEN4_DRAFT_REPO = os.environ.get("QWEN4_DRAFT_REPO", "RadixArk/Qwen4-35B-A3B-Dflash2")
QWEN4_FILES = [
    "Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf",
    "mmproj-Qwen4-35B-A3B-Uncensored-BF16.gguf",
    "mtp-Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf",
]

TARGETS = {
    "tts": {
        "repo": "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit",
        "dir": ROOT / "models" / "tts-qwen3-1.7b-8bit",
    },
    "tts_clone": {
        "repo": "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit",
        "dir": ROOT / "models" / "tts-qwen3-1.7b-base-8bit",
    },
    "qwen_asr": {
        "repo": "mlx-community/Qwen3-ASR-0.6B-8bit",
        "dir": ROOT / "models" / "asr-qwen3-0.6b-8bit",
    },
    "qwen_asr_17b": {
        "repo": "mlx-community/Qwen3-ASR-1.7B-8bit",
        "dir": ROOT / "models" / "asr-qwen3-1.7b-8bit",
    },
    "whisper": {
        "repo": "mlx-community/whisper-large-v3-turbo",
        "dir": ROOT / "models" / "asr-whisper-turbo",
    },
    "qwen4": {
        "repo": QWEN4_REPO,
        "dir": QWEN4_DIR,
        "include": QWEN4_FILES,
    },
    "qwen4_draft": {
        "repo": QWEN4_DRAFT_REPO,
        "dir": QWEN4_DRAFT_DIR,
        "include": ["config.json", "model.safetensors"],
    },
}
DEFAULT_TARGETS = ["tts", "qwen_asr"]
ALIASES = {
    "asr": "qwen_asr",
    "qwen3-asr": "qwen_asr",
    "qwen": "qwen_asr",
    "qwen_asr_06b": "qwen_asr",
    "1.7b": "qwen_asr_17b",
    "whisper-turbo": "whisper",
    "tts-base": "tts_clone",
    "clone": "tts_clone",
    "tts-clone": "tts_clone",
    "base": "tts_clone",
    "draft": "qwen4_draft",
    "qwen4-draft": "qwen4_draft",
    "llm": "qwen4",
    "main": "qwen4",
}


# --------------------------------------------------------------------- progress
def progress_range() -> tuple[float, float]:
    raw = os.environ.get("MIRU_PROGRESS_RANGE", "").strip()
    if raw:
        try:
            a, b = [float(x) for x in raw.replace(":", ",").split(",")[:2]]
            return a, b
        except ValueError:
            pass
    return 0.0, 100.0


class Reporter:
    """Throttled global progress reporter -> MIRU_PROGRESS <mapped> <message>."""

    def __init__(self, total_bytes: int) -> None:
        self.total = max(1, int(total_bytes))
        self.range = progress_range()
        self.lock = threading.Lock()
        self.last_emit = 0.0
        self.last_message = ""

    def emit_abs(self, done_bytes: float, message: str, force: bool = False) -> None:
        with self.lock:
            now = time.monotonic()
            if not force and now - self.last_emit < 0.7:
                return
            if not force and message == self.last_message and now - self.last_emit < 2.5:
                return
            self.last_emit = now
            self.last_message = message
            local = max(0.0, min(100.0, done_bytes / self.total * 100.0))
            a, b = self.range
            mapped = a + (b - a) * local / 100.0
            print(f"MIRU_PROGRESS {mapped:.1f} {message}", flush=True)


class FileProgress:
    """Progress callback for one file (bytes completed within that file)."""

    def __init__(self, reporter: Reporter, base_bytes: int, size: int, label: str) -> None:
        self.reporter = reporter
        self.base = base_bytes
        self.size = max(int(size), 1)
        self.label = label
        self.started = False
        self.t0 = 0.0
        self.start_done = 0.0

    def __call__(self, done: int, action: str = "下载") -> None:
        now = time.monotonic()
        if not self.started:
            self.started = True
            self.t0 = now
            self.start_done = float(done)
        elapsed = max(now - self.t0, 0.001)
        speed = max(0.0, (done - self.start_done) / elapsed)
        pct = min(100.0, done / self.size * 100.0)
        if action == "下载":
            msg = (
                f"{self.label}: {pct:5.1f}%  "
                f"{done / 1e9:6.1f}/{self.size / 1e9:.1f} GB  {speed / 1e6:5.1f} MB/s"
            )
        else:
            msg = f"{action} {self.label}: {pct:5.1f}%"
        self.reporter.emit_abs(self.base + done, msg, force=(done >= self.size))


# --------------------------------------------------------------------- listings
class _RedirectHandler(urllib.request.HTTPRedirectHandler):
    # Python's urllib does not handle 308 Permanent Redirect (used by
    # hf-mirror when proxying to huggingface.co); treat it like 307.
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        if code == 308:
            code = 307
        return super().redirect_request(req, fp, code, msg, headers, newurl)

    http_error_308 = urllib.request.HTTPRedirectHandler.http_error_302


_OPENER = urllib.request.build_opener(_RedirectHandler())


def urlopen_follow(req, timeout: float = 60):
    return _OPENER.open(req, timeout=timeout)


def http_json(url: str) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": "MIRU-fetch/1.0"})
    with urlopen_follow(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def ms_files(repo: str) -> list[dict]:
    url = f"https://modelscope.cn/api/v1/models/{repo}/repo/files?Revision=master&Recursive=true"
    data = http_json(url)
    files = (data.get("Data") or {}).get("Files") or []
    return [
        {"path": f["Path"], "size": int(f.get("Size") or 0), "sha256": (f.get("Sha256") or "").lower()}
        for f in files
        if f.get("Type") != "tree"
    ]


def hf_files(repo: str) -> list[dict]:
    url = f"{HF_ENDPOINT}/api/models/{repo}?blobs=true"
    data = http_json(url)
    out = []
    for s in data.get("siblings") or []:
        lfs = s.get("lfs") or {}
        size = int(s.get("size") or lfs.get("size") or 0)
        sha = (lfs.get("sha256") or "").lower()
        out.append({"path": s["rfilename"], "size": size, "sha256": sha})
    return out


def file_url(source: str, repo: str, path: str) -> str:
    safe_path = urllib.parse.quote(path, safe="/")
    if source == "ms":
        return f"https://modelscope.cn/models/{repo}/resolve/master/{safe_path}"
    return f"{HF_ENDPOINT}/{repo}/resolve/main/{safe_path}"


def sha256_file(path: Path, on_progress=None) -> str:
    h = hashlib.sha256()
    done = 0
    total = max(1, path.stat().st_size)
    with open(path, "rb") as f:
        while True:
            block = f.read(8 * 1024 * 1024)
            if not block:
                break
            h.update(block)
            done += len(block)
            if on_progress is not None:
                on_progress(done, total)
    return h.hexdigest()


# -------------------------------------------------------------------- downloads
def fetch_range(url: str, start: int, end: int, attempts: int = 6) -> bytes:
    last_err: Exception | None = None
    want = end - start + 1
    for attempt in range(attempts):
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "Range": f"bytes={start}-{end}",
                    "User-Agent": "MIRU-fetch/1.0",
                },
            )
            with urlopen_follow(req, timeout=90) as r:
                data = r.read()
            if len(data) != want:
                raise IOError(f"short read {len(data)} != {want}")
            return data
        except Exception as e:  # noqa: BLE001 - retry any network/range error
            last_err = e
            time.sleep(min(2 ** attempt, 10) * 0.5)
    raise IOError(f"range {start}-{end} failed: {last_err}")


def _chunk_ranges(size: int) -> list[tuple[int, int]]:
    return [(s, min(s + CHUNK - 1, size - 1)) for s in range(0, size, CHUNK)]


def download_parallel(url: str, dest: Path, size: int, on_progress=None) -> None:
    """Parallel ranged download with resume via ``.part`` + ``.part.state``."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".part")
    state = dest.with_name(dest.name + ".part.state")
    ranges = _chunk_ranges(size)
    n = len(ranges)
    fd = sfd = -1
    try:
        resume_ok = (
            tmp.exists()
            and tmp.stat().st_size == size
            and state.exists()
            and state.stat().st_size == n
        )
        if resume_ok:
            fd = os.open(tmp, os.O_RDWR)
            sfd = os.open(state, os.O_RDWR)
            flags = os.pread(sfd, n, 0)
        else:
            if tmp.exists() or state.exists():
                tmp.unlink(missing_ok=True)
                state.unlink(missing_ok=True)
            fd = os.open(tmp, os.O_CREAT | os.O_RDWR | os.O_TRUNC, 0o644)
            os.ftruncate(fd, size)
            sfd = os.open(state, os.O_CREAT | os.O_RDWR | os.O_TRUNC, 0o644)
            os.ftruncate(sfd, n)
            flags = b"\x00" * n
        done = sum((ranges[i][1] - ranges[i][0] + 1) for i in range(n) if flags[i : i + 1] == b"\x01")
        if on_progress is not None:
            on_progress(done)
        pending = [(i, rng) for i, rng in enumerate(ranges) if flags[i : i + 1] != b"\x01"]
        lock = threading.Lock()

        def work(item: tuple[int, tuple[int, int]]) -> None:
            nonlocal done
            idx, (s, e) = item
            data = fetch_range(url, s, e)
            os.pwrite(fd, data, s)
            os.pwrite(sfd, b"\x01", idx)
            with lock:
                done += len(data)
                if on_progress is not None:
                    on_progress(done)

        if pending:
            with concurrent.futures.ThreadPoolExecutor(max_workers=WORKERS) as pool:
                list(pool.map(work, pending))
        if on_progress is not None:
            on_progress(size)
        os.close(fd)
        fd = -1
        os.close(sfd)
        sfd = -1
        tmp.replace(dest)
        state.unlink(missing_ok=True)
    finally:
        if fd >= 0:
            os.close(fd)
        if sfd >= 0:
            os.close(sfd)


def download_small(url: str, dest: Path, size: int, on_progress=None) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "MIRU-fetch/1.0"})
    done = 0
    try:
        with urlopen_follow(req, timeout=60) as r, open(tmp, "wb") as f:
            while True:
                block = r.read(1024 * 1024)
                if not block:
                    break
                f.write(block)
                done += len(block)
                if on_progress is not None:
                    on_progress(done)
        actual = tmp.stat().st_size
        if size and actual != size:
            raise IOError(f"size mismatch for {dest.name}: {actual} != {size}")
        tmp.replace(dest)
    finally:
        tmp.unlink(missing_ok=True)


def list_repo_files(repo: str) -> tuple[str, list[dict]]:
    errors: list[str] = []
    for source in SOURCES:
        try:
            files = hf_files(repo) if source == "hf" else ms_files(repo)
            if files:
                return source, files
            errors.append(f"{source}: empty listing")
        except Exception as e:  # noqa: BLE001
            errors.append(f"{source}: {e}")
    raise RuntimeError(f"failed to list {repo}: {'; '.join(errors)}")


def filter_files(files: list[dict], include: list[str] | None) -> list[dict]:
    if not include:
        return [f for f in files if f["path"] and not f["path"].endswith("/")]
    wanted = set(include)
    selected = [f for f in files if f["path"] in wanted]
    missing = wanted - {f["path"] for f in selected}
    if missing:
        raise RuntimeError(f"model repo is missing expected files: {sorted(missing)}")
    return selected


def download_with_fallback(
    repo: str,
    rel: str,
    dest: Path,
    size: int,
    sources: list[str],
    on_progress=None,
) -> None:
    last_err: Exception | None = None
    for source in sources:
        url = file_url(source, repo, rel)
        attempts = 1 if size > 16 * 1024 * 1024 else 3
        for attempt in range(attempts):
            try:
                if size > 16 * 1024 * 1024:
                    download_parallel(url, dest, size, on_progress)
                else:
                    download_small(url, dest, size, on_progress)
                return
            except Exception as e:  # noqa: BLE001
                last_err = e
                if attempt + 1 < attempts:
                    time.sleep(1.0 + attempt)
                    continue
                print(f"   {source} download failed for {rel}: {e}; trying next source", flush=True)
    raise IOError(f"failed to download {repo}/{rel}: {last_err}")


def main() -> None:
    raw = sys.argv[1:] or DEFAULT_TARGETS
    keys = [ALIASES.get(k, k) for k in raw]
    for key in keys:
        if key not in TARGETS:
            raise SystemExit(f"unknown target {key!r}; choose from {list(TARGETS)}")

    # 1) List all requested repos and work out what is cached vs. missing.
    jobs: list[dict] = []
    total_bytes = 0
    cached_bytes = 0
    for key in dict.fromkeys(keys):
        t = TARGETS[key]
        try:
            source, files = list_repo_files(t["repo"])
        except Exception as e:  # noqa: BLE001
            raise SystemExit(f"error: {e}") from e
        try:
            files = filter_files(files, t.get("include"))
        except Exception as e:  # noqa: BLE001
            raise SystemExit(f"error: {e}") from e
        files.sort(key=lambda f: f["path"])
        print(f"\n== {key}: {t['repo']} -> {t['dir']}", flush=True)
        print(f"   source: {'Hugging Face mirror (' + HF_ENDPOINT + ')' if source == 'hf' else 'ModelScope'} · {len(files)} files", flush=True)
        for f in files:
            rel, size, expected = f["path"], int(f["size"]), f["sha256"]
            if not rel or rel.endswith("/"):
                continue
            dest = t["dir"] / rel
            cached = dest.is_file() and (size <= 0 or dest.stat().st_size == size)
            job = {
                "key": key,
                "repo": t["repo"],
                "rel": rel,
                "dest": dest,
                "size": size,
                "sha256": expected,
                "sources": [source] + [s for s in SOURCES if s != source],
                "cached": cached,
            }
            jobs.append(job)
            total_bytes += max(size, 0)
            if cached:
                cached_bytes += max(size, 0)
                print(f"  ✓ {rel} (cached)", flush=True)

    reporter = Reporter(total_bytes)
    reporter.emit_abs(cached_bytes, "准备下载模型…", force=True)
    fixed_done = cached_bytes
    for job in jobs:
        if job["cached"]:
            continue
        rel, size, dest = job["rel"], job["size"], job["dest"]
        label = f"{job['key']}/{rel}"
        print(f"  ↓ {job['key']}/{rel} ({size / 1e9:.2f} GB)", flush=True)
        prog = FileProgress(reporter, fixed_done, size, label)
        download_with_fallback(job["repo"], rel, dest, size, job["sources"], prog)
        if job["sha256"]:
            expected = job["sha256"]
            verify_base = fixed_done + max(size, 0)

            def on_hash(done: int, total: int, lbl=label, vb=verify_base) -> None:
                if total > 0:
                    reporter.emit_abs(vb, f"校验 {lbl}: {done / total * 100:.0f}%")

            actual = sha256_file(dest, on_hash)
            if actual != expected:
                dest.unlink(missing_ok=True)
                raise SystemExit(f"checksum mismatch for {rel}: {actual} != {expected}")
            print(f"  ✓ {rel} sha256 verified", flush=True)
        fixed_done += max(size, 0)
        reporter.emit_abs(fixed_done, f"已完成 {job['key']}/{rel}", force=True)

    a, b = reporter.range
    print(f"MIRU_PROGRESS {b:.1f} 模型已就绪", flush=True)
    print("\nAll requested models are ready.", flush=True)


if __name__ == "__main__":
    main()
