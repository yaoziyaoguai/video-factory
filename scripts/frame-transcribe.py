"""从本机音轨识别词时间及可校对的停顿。运行时不访问网络。"""
from pathlib import Path
import json
import os
import subprocess
import sys
import numpy as np
from faster_whisper import WhisperModel

RATE = 16000
WINDOW = 30 * RATE
MARGIN = RATE
# 简短中性的简体中文标签：避免完整句式/主题词诱导 Whisper 省略句末时间戳、回退到尾段静音产生幻觉，同时保持简体输出。
CHINESE_PROMPT = "普通话简体中文"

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

def asr_threads():
    # 生产容器限 2 核，还要留给 ffmpeg 解码与 Node：线程多于可用核数只会互相争抢。留空用 2。
    return int(os.environ.get("FRAME_ASR_THREADS") or 2)

def recognize(model_dir, source, language=None):
    model = WhisperModel(model_dir, device="cpu", compute_type="int8", cpu_threads=asr_threads(), local_files_only=True)
    command = ["ffmpeg","-nostdin","-v","error","-xerror","-protocol_whitelist","file,pipe","-i",source,"-map","0:a:0","-ac","1","-ar",str(RATE),"-f","s16le","-"]
    words, starts, ends, uncertain = [], [], [], []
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
                for seg in segments:
                    for word in seg.words:
                        middle = (word.start + word.end) * RATE / 2
                        if (offset and middle < MARGIN / 2) or (not last and middle >= WINDOW + MARGIN/2):
                            continue
                        start = offset + round(word.start * 1000)
                        end = offset + round(word.end * 1000)
                        if word.word.strip() and end > start:
                            words.append({"text":word.word,"offsetMs":start,"durationMs":end-start})
                            # 低可信度只用于提醒逐句回听，不能作为自动删词授权。
                            if word.probability < 0.4 or seg.avg_logprob < -1:
                                uncertain.append(start)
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
    return {"words":words,"starts":sorted(set(starts)),"ends":sorted(set(ends)),"uncertainMs":uncertain}

if __name__ == "__main__":
    print(json.dumps(recognize(str(Path(sys.argv[1])), sys.argv[2], os.environ.get("FRAME_ASR_LANGUAGE") or None),
                     ensure_ascii=False))
