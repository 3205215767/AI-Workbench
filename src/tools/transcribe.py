#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AI 工作台 · 本地音视频转写

依赖：
    pip install funasr modelscope

用法：
    python transcribe.py --file 视频.mp4 [--lang zh]

输出：
    一行 JSON：{"text": "..."} 或 {"error": "..."}
"""

import argparse
import json
import os
import re
import sys


TAG_RE = re.compile(r"<\|[^|]*\|>")


def clean_text(t):
    """去掉 SenseVoice 的 <|zh|><|NEUTRAL|> 这类标记"""
    return TAG_RE.sub("", t or "").strip()


def has_cuda():
    try:
        import torch
        return torch.cuda.is_available()
    except Exception:
        return False


def emit(obj, code=0):
    print(json.dumps(obj, ensure_ascii=False), flush=True)
    sys.exit(code)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--file", required=True, help="音视频文件路径")
    ap.add_argument("--lang", default="auto", help="语言：auto/zh/en/ja/ko")
    ap.add_argument("--model", default="iic/SenseVoiceSmall", help="ModelScope 模型 id")
    args = ap.parse_args()

    if not os.path.isfile(args.file):
        emit({"error": "文件不存在：" + args.file}, 1)

    try:
        from funasr import AutoModel
    except ImportError:
        emit({"error": "还没装 FunASR。请先执行：pip install funasr modelscope"}, 2)

    device = "cuda" if has_cuda() else "cpu"

    try:
        model = AutoModel(
            model=args.model,
            vad_model="fsmn-vad",
            vad_kwargs={"max_single_segment_time": 30000},
            device=device,
            disable_update=True,
        )
    except Exception as e:
        emit({"error": "加载模型失败：" + str(e)[:800]}, 3)

    try:
        res = model.generate(
            input=args.file,
            cache={},
            language=args.lang if args.lang != "auto" else "auto",
            use_itn=True,
            batch_size_s=60,
            merge_vad=True,
            merge_length_s=15,
        )
    except Exception as e:
        emit({"error": "转写失败：" + str(e)[:800]}, 4)

    text = "".join(r.get("text", "") for r in res if isinstance(r, dict))
    emit({"text": clean_text(text)})


if __name__ == "__main__":
    main()
