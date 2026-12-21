"""从本机音轨识别词时间及可校对的停顿。运行时不访问网络。"""
from pathlib import Path
import json
import os
import re
import subprocess
import sys
import numpy as np
from faster_whisper import WhisperModel

RATE = 16000
WINDOW = 30 * RATE
MARGIN = RATE
# 简短中性的简体中文标签：避免完整句式/主题词诱导 Whisper 省略句末时间戳、回退到尾段静音产生幻觉，同时保持简体输出。
CHINESE_PROMPT = "普通话简体中文"
LOCAL_RECHECK_PAD_MS = 600
MAX_SPAN_TOKEN_GAP_MS = 500

_PUNCT_STRIP = " \t\r\n,，.。!！?？;；:：、\"'“”‘’()（）[]【】《》"
_DECIMAL_RE = re.compile(r"^(\d{1,2})\.(\d{1,2})$")
_DIGITS_ZH = "零一二三四五六七八九"
_TRAD_TO_SIMP = str.maketrans("點兩鐘萬億參貳壹車發開結來時後這箇個進過還從", "点两钟万亿三二一车发开结来时后这个个进过还从")
_CLAUSE_BREAK_RE = re.compile(r"[,，。!！?？;；\n]")
_RIGHT_QUANTITY_UNITS = (
    "平方米", "摄氏度", "华氏度", "公里", "千米", "厘米", "毫米", "微米", "纳米",
    "千克", "公斤", "毫升", "平米", "小时", "分钟", "盎司", "英尺", "英寸", "海里",
    "元", "块", "毛", "角", "分", "秒", "天", "日", "号", "周", "月", "年", "岁",
    "万", "亿", "千", "百", "倍", "折", "成", "%", "％", "‰", "度", "℃", "℉",
    "米", "克", "斤", "两", "吨", "升", "个", "只", "条", "件", "套", "张", "本",
    "次", "趟", "位", "名", "人", "家", "台", "辆", "架", "艘", "棵", "颗", "粒",
    "滴", "杯", "碗", "瓶", "盒", "袋", "箱", "包", "平", "亩", "寸", "尺", "丈",
    "磅", "码", "兆", "级", "星", "档", "楼", "层", "排", "座", "版", "代", "期",
    "季", "集", "章", "节", "题", "页", "行", "字",
)
_RIGHT_ASCII_UNIT_RE = re.compile(r"^(?:km|cm|mm|kg|mg|ml|gb|mb|kb|tb|khz|mhz|ghz|hz|fps|px|db|kw|mah|m|g|l|w|v|a)(?![a-z])", re.I)
_LEFT_DECIMAL_PREFIXES = (
    "百分之", "千分之", "单价", "售价", "票价", "价格", "原价", "现价", "报价", "总价", "均价",
    "降价", "涨价", "优惠", "折扣", "重量", "体重", "身高", "长度", "宽度", "高度", "厚度", "深度",
    "距离", "面积", "体积", "容量", "速度", "温度", "体温", "海拔", "气压", "湿度", "浓度",
    "评分", "得分", "分数", "成绩", "占比", "比例", "利率", "涨幅", "跌幅", "增速", "同比", "环比",
    "零下", "版本", "型号", "规格", "第", "打", "负", "加", "减", "乘", "除", "约", "共", "满",
    "差", "剩", "每", "¥", "￥", "$", "€", "£", "+", "-", "±", "≈", "=", "<", ">",
)

def speech_edges(pcm):
    frames = pcm[:len(pcm) // 160 * 160].reshape(-1, 160)
    if len(frames) == 0:
        return [], []
    rms = np.sqrt(np.mean(frames ** 2, axis=1))
    threshold = max(0.003, min(0.016, float(np.percentile(rms, 85)) * 0.09))
    voice = np.flatnonzero(rms >= threshold)
    if len(voice) == 0:
        return [], []
    splits = np.flatnonzero(np.diff(voice) > 12)
    return [int(v) * 10 for v in np.r_[voice[0],voice[splits+1]]], [int(v + 1) * 10 for v in np.r_[voice[splits],voice[-1]]]

def transcribe_window(model, samples, language):
    # 保留词边缘所需的短上下文；固定 temperature=0.0 单次确定性束搜索，避免随机回退采样在安静片尾或低可信片段叠加幻觉词。
    decode_options = dict(beam_size=3, best_of=1, temperature=0.0,
                          word_timestamps=True, condition_on_previous_text=False,
                          vad_filter=True, vad_parameters={"min_silence_duration_ms": 500, "speech_pad_ms": 160})
    segments, info = model.transcribe(samples, language=language,
                                      initial_prompt=CHINESE_PROMPT if language == "zh" else None,
                                      **decode_options)
    if info.duration_after_vad == 0:
        return (), language
    if language is None:
        language = info.language
        if language == "zh":
            # 首次 language=None 返回的 segments 为惰性生成器，此处未消费前一次解码；检出中文后切到简体提示再消费。
            segments, _ = model.transcribe(samples, language=language,
                                           initial_prompt=CHINESE_PROMPT, **decode_options)
    return segments, language

def _split_affixes(text):
    start = 0
    while start < len(text) and text[start] in _PUNCT_STRIP:
        start += 1
    end = len(text)
    while end > start and text[end - 1] in _PUNCT_STRIP:
        end -= 1
    return text[:start], text[start:end], text[end:]

def _core_simp(text):
    _, core, _ = _split_affixes(text)
    return core.translate(_TRAD_TO_SIMP)

def _zh_int_0_59(n):
    if n < 10:
        return _DIGITS_ZH[n]
    tens, ones = divmod(n, 10)
    head = "十" if tens == 1 else f"{_DIGITS_ZH[tens]}十"
    return head if ones == 0 else f"{head}{_DIGITS_ZH[ones]}"

def _zh_hour_forms(hour):
    if hour == 2:
        return ("两", "二")
    if hour == 22:
        return ("二十二", "二十两")
    return (_zh_int_0_59(hour),)

def _expected_clock_and_decimal_forms(hour, dec):
    hours = _zh_hour_forms(hour)
    clock = set()
    if dec == "5":
        for h in hours:
            clock.add(f"{h}点半")
    elif len(dec) == 2:
        minute = int(dec)
        if 0 <= minute <= 59:
            min_forms = []
            if minute == 0:
                min_forms.append("整")
            elif minute < 10:
                # 0X 无“分”字时与小数“点零X”同音，仅在明确听出“分”时视为时刻。
                min_forms.append(f"零{_DIGITS_ZH[minute]}分")
            elif minute == 10:
                min_forms.append("十分")
            else:
                if minute == 15:
                    min_forms.append("一刻")
                elif minute == 30:
                    min_forms.append("半")
                elif minute == 45:
                    min_forms.append("三刻")
                zh_m = _zh_int_0_59(minute)
                min_forms.extend((zh_m, f"{zh_m}分"))
            for h in hours:
                for mf in min_forms:
                    clock.add(f"{h}点{mf}")
    dec_spoken = "".join(_DIGITS_ZH[int(c)] for c in dec)
    decimal = {f"{h}点{dec_spoken}" for h in hours}
    return clock, decimal

def _has_quantity_or_decimal_context(words, i0, i1):
    span_start = words[i0]["offsetMs"]
    span_end = words[i1 - 1]["offsetMs"] + words[i1 - 1]["durationMs"]
    # 右侧紧邻数量/货币/度量单位（同小句且间隔 <= 500ms）
    _, _, tail_punct = _split_affixes(words[i1 - 1]["text"])
    if not _CLAUSE_BREAK_RE.search(tail_punct) and i1 < len(words):
        if words[i1]["offsetMs"] - span_end <= MAX_SPAN_TOKEN_GAP_MS:
            right_parts = []
            prev_end = span_end
            for k in range(i1, min(len(words), i1 + 2)):
                if words[k]["offsetMs"] - prev_end > MAX_SPAN_TOKEN_GAP_MS:
                    break
                raw = words[k]["text"].lstrip()
                right_parts.append(raw)
                prev_end = words[k]["offsetMs"] + words[k]["durationMs"]
                if _CLAUSE_BREAK_RE.search(raw):
                    break
            right_ctx = "".join(right_parts).translate(_TRAD_TO_SIMP)
            if any(right_ctx.startswith(u) for u in _RIGHT_QUANTITY_UNITS) or _RIGHT_ASCII_UNIT_RE.match(right_ctx):
                return True
    # 左侧紧邻价格/指标/版本前缀（同小句且间隔 <= 500ms）
    lead_punct, _, _ = _split_affixes(words[i0]["text"])
    if not _CLAUSE_BREAK_RE.search(lead_punct) and i0 > 0:
        prev_end = words[i0 - 1]["offsetMs"] + words[i0 - 1]["durationMs"]
        if span_start - prev_end <= MAX_SPAN_TOKEN_GAP_MS:
            left_parts = []
            next_start = span_start
            for k in range(i0 - 1, max(-1, i0 - 4), -1):
                w_end = words[k]["offsetMs"] + words[k]["durationMs"]
                if next_start - w_end > MAX_SPAN_TOKEN_GAP_MS:
                    break
                raw = words[k]["text"]
                if _CLAUSE_BREAK_RE.search(raw):
                    break
                left_parts.append(raw.rstrip())
                next_start = words[k]["offsetMs"]
            left_ctx = "".join(reversed(left_parts)).translate(_TRAD_TO_SIMP)
            if any(left_ctx.endswith(p) for p in _LEFT_DECIMAL_PREFIXES) or re.search(r"(?:^|[^a-zA-Z])v$", left_ctx, re.I):
                return True
    return False

def find_ambiguous_zh_decimals(words):
    """在中文首遍词列中定位可能被误写为阿拉伯小数的时刻疑点区间（排除明确数量/小数单位）。"""
    spans = []
    i = 0
    n = len(words)
    while i < n:
        matched = None
        for span_len in (3, 2, 1):
            j = i + span_len
            if j > n:
                continue
            pieces = []
            valid = True
            for k in range(i, j):
                if k > i:
                    prev_end = words[k - 1]["offsetMs"] + words[k - 1]["durationMs"]
                    if words[k]["offsetMs"] - prev_end > MAX_SPAN_TOKEN_GAP_MS:
                        valid = False
                        break
                txt = words[k]["text"]
                if k == i:
                    lead, _, _ = _split_affixes(txt)
                    body = txt[len(lead):]
                else:
                    body = txt
                if k == j - 1:
                    _, _, trail = _split_affixes(body)
                    body = body[:len(body) - len(trail)] if trail else body
                body = body.strip()
                if not body or _CLAUSE_BREAK_RE.search(body):
                    valid = False
                    break
                pieces.append(body)
            if not valid:
                continue
            joined = "".join(pieces)
            m = _DECIMAL_RE.match(joined)
            if not m:
                continue
            hour = int(m.group(1))
            dec = m.group(2)
            if not (0 <= hour <= 23):
                continue
            if not (dec == "5" or (len(dec) == 2 and 0 <= int(dec) <= 59)):
                continue
            if _has_quantity_or_decimal_context(words, i, j):
                matched = (i, j, None)
            else:
                matched = (i, j, (hour, dec))
            break
        if matched is not None:
            i0, i1, info = matched
            if info is not None:
                spans.append((i0, i1, info[0], info[1]))
            i = i1
        else:
            i += 1
    return spans

def digit_suppress_tokens(model):
    tokenizer = getattr(model, "hf_tokenizer", None)
    if tokenizer is None or not hasattr(tokenizer, "get_vocab"):
        return None
    vocab = tokenizer.get_vocab()
    return [-1, *[v for k, v in vocab.items() if not k.startswith("<|") and any(c in "0123456789" for c in k)]]

def _verify_local_recheck(words, i0, i1, hour, dec, p2_words):
    """核对局部二次解码结果：仅在唯一匹配、时间与相邻锚点齐备且区分字置信充足时返回局部替换词。"""
    clock_forms, decimal_forms = _expected_clock_and_decimal_forms(hour, dec)
    span_start = words[i0]["offsetMs"]
    span_end = words[i1 - 1]["offsetMs"] + words[i1 - 1]["durationMs"]

    left_word = None
    if i0 > 0:
        prev_end = words[i0 - 1]["offsetMs"] + words[i0 - 1]["durationMs"]
        if span_start - prev_end <= MAX_SPAN_TOKEN_GAP_MS and _core_simp(words[i0 - 1]["text"]):
            left_word = words[i0 - 1]
    right_word = None
    if i1 < len(words):
        if words[i1]["offsetMs"] - span_end <= MAX_SPAN_TOKEN_GAP_MS and _core_simp(words[i1]["text"]):
            right_word = words[i1]

    left_anchor_idx = None
    if left_word is not None:
        left_char = _core_simp(left_word["text"])[-1]
        left_end = left_word["offsetMs"] + left_word["durationMs"]
        hits = [
            idx for idx, w in enumerate(p2_words)
            if _core_simp(w["text"]) and _core_simp(w["text"])[-1] == left_char and abs(w["endMs"] - left_end) <= 280
        ]
        if len(hits) == 1:
            left_anchor_idx = hits[0]

    right_anchor_idx = None
    if right_word is not None:
        right_char = _core_simp(right_word["text"])[0]
        right_start = right_word["offsetMs"]
        hits = [
            idx for idx, w in enumerate(p2_words)
            if _core_simp(w["text"]) and _core_simp(w["text"])[0] == right_char and abs(w["offsetMs"] - right_start) <= 280
        ]
        if len(hits) == 1:
            right_anchor_idx = hits[0]

    if left_anchor_idx is not None and right_anchor_idx is not None and left_anchor_idx < right_anchor_idx:
        cand = p2_words[left_anchor_idx + 1:right_anchor_idx]
    elif left_anchor_idx is not None or right_anchor_idx is not None:
        lo = (left_anchor_idx + 1) if left_anchor_idx is not None else 0
        hi = right_anchor_idx if right_anchor_idx is not None else len(p2_words)
        cand = [
            w for w in p2_words[lo:hi]
            if (w["offsetMs"] + w["endMs"]) / 2 >= span_start - 120 and (w["offsetMs"] + w["endMs"]) / 2 <= span_end + 120
        ]
    else:
        # 前后均无可用相邻锚点（含孤立“8.5”）：保守标疑点，不自动改写。
        return "uncertain", None

    if not cand:
        return "uncertain", None

    cand_start = cand[0]["offsetMs"]
    cand_end = cand[-1]["endMs"]
    if abs(cand_start - span_start) > 240 or abs(cand_end - span_end) > 240:
        return "uncertain", None
    overlap = min(cand_end, span_end) - max(cand_start, span_start)
    if overlap <= 0 or overlap < 0.65 * max(1, span_end - span_start):
        return "uncertain", None

    spoken = "".join(_core_simp(w["text"]) for w in cand)
    if spoken in decimal_forms:
        return "confirmed_decimal", None
    if spoken not in clock_forms:
        return "uncertain", None

    # 区分字（点/半/刻/分/十/整）声学概率门槛，无把握不自动改词。
    disc_probs = [w["probability"] for w in cand if any(ch in _core_simp(w["text"]) for ch in "点半刻分十整")]
    if not disc_probs or min(disc_probs) < 0.50 or (sum(disc_probs) / len(disc_probs)) < 0.65:
        return "uncertain", None

    # 严格限制替换词落在本段原时间区间 [span_start, span_end] 且不越过邻词边界。
    bound_lo = max(span_start, words[i0 - 1]["offsetMs"] + words[i0 - 1]["durationMs"]) if i0 > 0 else span_start
    bound_hi = min(span_end, words[i1]["offsetMs"]) if i1 < len(words) else span_end
    if bound_hi - bound_lo < len(cand) * 20:
        return "uncertain", None

    lead_punct, _, _ = _split_affixes(words[i0]["text"])
    _, _, trail_punct = _split_affixes(words[i1 - 1]["text"])
    replaced = []
    cursor = bound_lo
    total = len(cand)
    for idx, w in enumerate(cand):
        core = _core_simp(w["text"])
        if not core:
            continue
        rem = total - idx - 1
        s = max(cursor, min(bound_hi - (rem + 1) * 20, w["offsetMs"]))
        e = max(s + 20, min(bound_hi - rem * 20, w["endMs"]))
        cursor = e
        replaced.append({"text": core, "offsetMs": s, "durationMs": e - s})
    if not replaced or "".join(r["text"] for r in replaced) != spoken:
        return "uncertain", None
    replaced[0]["text"] = f"{lead_punct}{replaced[0]['text']}"
    replaced[-1]["text"] = f"{replaced[-1]['text']}{trail_punct}"
    return "replace", replaced

def recheck_ambiguous_zh_numbers(model, samples, window_offset_ms, window_words, uncertain, suppress_cache):
    """仅对中文首遍中可疑的阿拉伯小数时刻窗执行局部禁数字二次解码，安全替换该处或标注疑点。"""
    spans = find_ambiguous_zh_decimals(window_words)
    if not spans:
        return window_words
    if suppress_cache[0] is None:
        suppress_cache[0] = digit_suppress_tokens(model) or False
    suppress = suppress_cache[0]
    if suppress is False:
        for i0, _, _, _ in spans:
            uncertain.append(window_words[i0]["offsetMs"])
        return window_words

    decode_opts = dict(beam_size=3, best_of=1, temperature=0.0,
                       word_timestamps=True, condition_on_previous_text=False,
                       vad_filter=False, suppress_tokens=suppress)
    sample_len_ms = len(samples) * 1000 // RATE
    # 从后向前局部替换，保证索引与前后邻词时轴严格不受影响。
    updated = list(window_words)
    for i0, i1, hour, dec in reversed(spans):
        span_start = updated[i0]["offsetMs"]
        span_end = updated[i1 - 1]["offsetMs"] + updated[i1 - 1]["durationMs"]
        local_start = max(0, span_start - window_offset_ms)
        local_end = min(sample_len_ms, span_end - window_offset_ms)
        slice_start_ms = max(0, local_start - LOCAL_RECHECK_PAD_MS)
        slice_end_ms = min(sample_len_ms, local_end + LOCAL_RECHECK_PAD_MS)
        s0 = slice_start_ms * RATE // 1000
        s1 = min(len(samples), slice_end_ms * RATE // 1000)
        if s1 - s0 < RATE // 4:
            uncertain.append(span_start)
            continue
        segs2, _ = model.transcribe(samples[s0:s1], language="zh", initial_prompt=None, **decode_opts)
        p2_words = []
        base_ms = window_offset_ms + slice_start_ms
        for seg in segs2:
            for w in seg.words:
                ws = base_ms + round(w.start * 1000)
                we = base_ms + round(w.end * 1000)
                if w.word.strip() and we > ws:
                    p2_words.append({"text": w.word, "offsetMs": ws, "endMs": we, "probability": w.probability})
        verdict, replaced = _verify_local_recheck(updated, i0, i1, hour, dec, p2_words)
        if verdict == "replace" and replaced:
            updated[i0:i1] = replaced
        elif verdict == "uncertain":
            uncertain.append(span_start)
    return updated

def asr_threads():
    # 生产容器限 2 核，还要留给 ffmpeg 解码与 Node：线程多于可用核数只会互相争抢。留空用 2。
    return int(os.environ.get("FRAME_ASR_THREADS") or 2)

def recognize(model_dir, source, language=None):
    model = WhisperModel(model_dir, device="cpu", compute_type="int8", cpu_threads=asr_threads(), local_files_only=True)
    command = ["ffmpeg","-nostdin","-v","error","-xerror","-protocol_whitelist","file,pipe","-i",source,"-map","0:a:0","-ac","1","-ar",str(RATE),"-f","s16le","-"]
    words, starts, ends, uncertain = [], [], [], []
    suppress_cache = [None]
    offset = 0
    with subprocess.Popen(command, stdout=subprocess.PIPE) as decoder:
        try:
            carry = b""
            while True:
                chunk = decoder.stdout.read((WINDOW + MARGIN) * 2 - len(carry))
                raw = carry + chunk
                if not raw:
                    break
                samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768
                last = len(samples) < WINDOW + MARGIN
                segments, language = transcribe_window(model, samples, language)
                window_words = []
                for seg in segments:
                    for word in seg.words:
                        middle = (word.start + word.end) * RATE / 2
                        if (offset and middle < MARGIN / 2) or (not last and middle >= WINDOW + MARGIN/2):
                            continue
                        start = offset + round(word.start * 1000)
                        end = offset + round(word.end * 1000)
                        if word.word.strip() and end > start:
                            window_words.append({"text":word.word,"offsetMs":start,"durationMs":end-start})
                            # 低可信度只用于提醒逐句回听，不能作为自动删词授权。
                            if word.probability < 0.4 or seg.avg_logprob < -1:
                                uncertain.append(start)
                if language == "zh" and window_words:
                    window_words = recheck_ambiguous_zh_numbers(
                        model, samples, offset, window_words, uncertain, suppress_cache,
                    )
                words.extend(window_words)
                local_starts, local_ends = speech_edges(samples)
                starts.extend(offset+t for t in local_starts)
                ends.extend(offset+t for t in local_ends)
                print(f"processed={offset + min(WINDOW, len(samples)) * 1000 // RATE}", file=sys.stderr, flush=True)
                if last:
                    break
                carry = raw[WINDOW*2:]
                offset += 30000
            status = decoder.wait()
            if status:
                raise subprocess.CalledProcessError(status, command)
        finally:
            if decoder.poll() is None:
                decoder.kill()
    return {"words":words,"starts":sorted(set(starts)),"ends":sorted(set(ends)),"uncertainMs":sorted(set(uncertain))}

if __name__ == "__main__":
    print(json.dumps(recognize(str(Path(sys.argv[1])), sys.argv[2], os.environ.get("FRAME_ASR_LANGUAGE") or None),
                     ensure_ascii=False))
