"""离线音素/视素与频谱共振峰提取（纯 numpy + 可选本地 faster_whisper，运行时零网络）。"""
from __future__ import annotations

import os
import subprocess
from pathlib import Path
from typing import Any, Sequence

import numpy as np

SAMPLE_RATE = 16000
VISEMES = ("SIL", "MBP", "FV", "ROUND", "SPREAD", "OPEN", "MID")
VISEME_INDEX = {name: idx for idx, name in enumerate(VISEMES)}
NUM_VISEMES = len(VISEMES)

# 常用中文字符（非专案通用高频字）按声母唇形与韵母主元音分组；未命中字符由声学共振峰 F1/F2/擦音比兜底。
_INIT_MBP = set(
    "八把吧巴霸爸拔罢白百摆败拜班办半板般版颁搬拌伴帮邦榜棒包保宝报抱暴爆薄爆杯北倍备背贝被辈本奔笨"
    "逼比笔必毕闭壁避币秘彼蔽边编变便遍辨辩标表别宾滨冰兵并病拨波播玻博伯泊勃薄补捕布步部簿"
    "怕拍排牌派攀盘判盼旁胖抛跑泡陪培赔配佩喷盆朋彭捧碰批披皮疲脾匹品聘拼贫频平评瓶凭屏萍评坡颇破迫魄扑铺葡蒲普谱瀑"
    "妈麻马码玛骂吗埋买迈卖满慢漫忙盲茫毛矛茅茂冒帽贸么没每美妹魅门们闷萌猛梦迷米秘密蜜免勉面描秒妙灭民敏明名鸣命模磨膜魔抹末莫墨默谋某母木目牧幕募慕墓"
)
_INIT_FV = set(
    "发乏伐罚阀法番翻凡烦繁反返犯范贩方防房妨仿访放飞非菲啡肥费废肺分纷芬粉份奋愤粪风封峰锋蜂丰冯逢缝凤奉佛否夫肤敷扶符幅福服浮伏俘府俯辅腐父付负妇附复副富赋腹覆"
)

# 韵母大类：OPEN(a/ai/an/ang/ia/ua)、ROUND(u/o/v/ao/ou/uo/ong/iong)、SPREAD(i/ie/ei/in/ing/er/zi/ci/si/zhi/chi/shi/ri)、MID(e/en/eng)
_VOWEL_OPEN = set(
    "啊阿矮爱安按案暗岸昂八把吧巴霸爸拔罢白百摆败拜班办半板般版颁搬拌伴帮邦榜棒"
    "才材财采彩菜参餐残惨灿苍仓舱藏草擦拆柴产阐颤昌长常场厂畅唱"
    "大打达答搭呆代带待袋戴丹单担胆淡蛋诞当党档挡荡"
    "发乏伐罚阀法番翻凡烦繁反返犯范贩方防房妨仿访放"
    "该改盖概干甘杆感敢赶刚钢纲岗港杠高搞告"
    "哈孩海害含寒汉汗旱航行好号浩耗"
    "加家佳嘉夹假价架驾嫁间坚兼监肩艰减检简件见建健渐鉴江将奖讲降匠交郊娇骄胶焦教较叫"
    "开凯概看刊堪砍康抗考靠"
    "拉啦来赖兰蓝栏篮览懒烂浪朗"
    "妈麻马码玛骂吗埋买迈卖满慢漫忙盲茫"
    "拿那哪奶乃耐南男难囊"
    "怕拍排牌派攀盘判盼旁胖"
    "恰洽卡千牵签前钱潜浅欠歉枪强墙抢"
    "然燃染让"
    "撒洒赛三散桑丧沙杀纱晒山衫删闪陕善扇散商伤赏上尚"
    "他她它踏塔台抬太态泰谈弹坦叹探炭汤堂唐糖躺趟"
    "瓦挖娃外弯湾完玩晚碗万王亡网往忘旺望"
    "下夏吓先鲜仙闲贤显险现县限线宪献箱香乡详祥想响向象像项巷"
    "呀压牙芽雅亚央秧扬阳羊洋养样"
    "杂咱赞脏葬扎摘宅窄占战站张章掌丈账胀涨"
    "差查茶察产厂场唱超朝潮炒找招照赵"
    "花华划化画话怀坏欢还环缓换唤患黄皇煌慌谎晃"
    "瓜挂拐怪关观官冠管馆贯惯光广逛"
    "夸垮跨快块宽款狂况矿框"
    "刷摔率双爽抓专砖转赚装庄壮状创窗床闯"
    "两亮量粮凉梁良辆娘"
)
_VOWEL_ROUND = set(
    "哦欧偶呕"
    "包保宝报抱暴爆薄拨波播玻博伯泊勃补捕布步部簿"
    "曹草槽操错措初出除厨楚储处触川穿传船喘串春纯唇醇聪从丛葱粗促醋"
    "刀导岛倒道到盗稻都督毒独读堵赌度渡肚杜多夺朵躲堕东冬懂动冻洞豆斗抖陡端短段断锻堆队对兑敦盾顿钝"
    "佛否夫肤敷扶符幅福服浮伏俘府俯辅腐父付负妇附复副富赋腹覆"
    "高搞告哥歌阁格革隔个各工公功攻供宫恭共贡古谷股骨鼓固故顾雇狗构购够孤姑锅国果过"
    "好号浩耗红宏洪鸿虹侯候厚后呼乎忽胡湖壶虎护互户户户花华"
    "就旧救究纠九久酒居局菊橘举句巨拒具俱聚剧据距绝觉决掘掘军均君俊峻骏"
    "考靠口扣空控恐孔苦库酷裤括阔扩"
    "老劳牢佬落洛络乐楼漏露路录陆鹿绿律虑滤龙隆拢笼论轮伦罗逻螺裸"
    "毛矛茂冒帽贸模磨膜魔抹末莫墨默谋某母木目牧幕募慕墓"
    "脑恼闹农浓弄奴努怒女暖挪诺"
    "抛跑泡坡颇破迫魄扑铺葡蒲普谱瀑"
    "区趋屈曲取去趣全泉权劝券群裙穷"
    "绕扰肉柔揉如儒乳入软锐润荣融容溶熔若弱"
    "扫嫂骚搜艘苏俗素速塑宿诉肃酸算蒜虽随岁碎孙损笋松宋送诵缩所索锁"
    "少烧稍梢收手守首受授售兽瘦书殊舒输熟暑署属术述树竖数束说硕"
    "桃逃陶淘讨套头投透突图徒涂途土吐兔团推退吞托拖脱妥拓同童铜统痛通"
    "我握卧沃乌污屋无吴吾五午武舞务物误悟雾"
    "需虚须徐许序叙绪续宣选旋旬巡寻训迅讯熊雄兄凶胸休修秀绣袖"
    "要药耀邀腰摇遥优忧悠尤由油游友有又右幼于余鱼娱与宇雨语玉育域欲遇预裕御愈元原源圆园员远院愿约月悦阅跃越云匀允运韵蕴用拥永泳勇涌"
    "早枣造噪遭糟走奏租足族阻组祖钻嘴最罪尊遵宗综总纵作做坐座座左佐"
    "招朝找照赵周洲州舟轴肘宙昼皱朱珠株诸猪竹逐煮主嘱助注住柱驻祝筑著铸追坠准中忠终钟肿种仲众重桌卓捉着拙"
)
_VOWEL_SPREAD = set(
    "一医依衣伊仪宜遗移疑以已椅亿义艺议异易益意毅翼因音阴银引饮印应英婴鹰迎营盈影映硬"
    "逼比笔必毕闭壁避币秘彼蔽边编变便遍辨辩标表别宾滨冰兵并病"
    "词辞慈磁此刺次"
    "低滴迪敌笛底抵地弟帝第递点典电店殿垫丁盯顶定订丢"
    "飞非菲啡肥费废肺"
    "给"
    "黑"
    "机鸡积基击激及极吉急集级即疾挤几己记纪技际季剂济继既寄系绩迹寂"
    "接皆阶结节杰洁捷截姐解介界借戒届今金津斤巾紧锦仅尽进近晋浸禁京经精惊晶睛景警净静镜竞敬境"
    "力历厉立丽利例励粒栗连联怜莲廉脸练炼链恋列烈裂邻林临淋磷零龄灵凌铃领令另"
    "迷米秘密蜜免勉面描秒妙灭民敏明名鸣命"
    "泥尼你拟逆年念宁凝"
    "批披皮疲脾匹品聘拼贫频平评瓶凭屏萍"
    "七妻期欺漆齐奇歧其棋旗企启起气弃汽器契切且青轻倾清情晴请庆亲侵钦勤琴禽寝沁"
    "日"
    "丝私司思斯死四寺似饲"
    "师诗施失湿十石时识实食拾史使始驶士氏世市示式事侍势视试饰室适释逝"
    "梯踢提题体替天添田甜填铁贴听厅庭停挺"
    "微威危围违维唯伟伪尾纬委位未味胃卫谓慰"
    "西吸希昔析息悉惜稀溪习席袭洗喜戏细系隙先鲜仙闲贤显险现县限线宪献些协斜鞋写泄卸谢心辛欣新薪信兴星腥刑型形行醒幸性姓"
    "爷也野冶业叶页夜液"
    "资姿滋紫子籽字自"
    "之支枝织知肢脂只织执直值职植殖止旨址指纸志制质治致秩智置滞"
    "吃痴池驰迟持尺齿赤斥翅"
    "耳儿二尔"
)

_DIGIT_VISEMES: dict[str, tuple[str, str, str]] = {
    "0": ("MID", "SPREAD", "SPREAD"),   # ling
    "1": ("SPREAD", "SPREAD", "SPREAD"),  # yi
    "2": ("MID", "MID", "MID"),          # er
    "3": ("SPREAD", "OPEN", "OPEN"),     # san
    "4": ("SPREAD", "SPREAD", "SPREAD"), # si
    "5": ("ROUND", "ROUND", "ROUND"),    # wu
    "6": ("MID", "SPREAD", "ROUND"),     # liu
    "7": ("SPREAD", "SPREAD", "SPREAD"), # qi
    "8": ("MBP", "OPEN", "OPEN"),        # ba
    "9": ("SPREAD", "SPREAD", "ROUND"),  # jiu
}

_LATIN_VISEMES: dict[str, str] = {
    "b": "MBP", "p": "MBP", "m": "MBP",
    "f": "FV", "v": "FV",
    "o": "ROUND", "u": "ROUND", "w": "ROUND", "q": "ROUND",
    "i": "SPREAD", "e": "SPREAD", "y": "SPREAD", "s": "SPREAD", "z": "SPREAD", "c": "SPREAD", "x": "SPREAD",
    "a": "OPEN",
}


def char_viseme_triplet(ch: str) -> tuple[str | None, str | None, str | None]:
    """把单字符映射到 (声母视素, 主元音视素, 韵尾视素)；未知返回 None 交由声学共振峰判别。"""
    if ch in _DIGIT_VISEMES:
        return _DIGIT_VISEMES[ch]
    low = ch.lower()
    if low in _LATIN_VISEMES:
        v = _LATIN_VISEMES[low]
        return (v, v, v)
    if "\u4e00" <= ch <= "\u9fff":
        init = "MBP" if ch in _INIT_MBP else ("FV" if ch in _INIT_FV else None)
        if ch in _VOWEL_ROUND and ch not in _VOWEL_OPEN:
            nuc = "ROUND"
        elif ch in _VOWEL_OPEN and ch not in _VOWEL_ROUND:
            nuc = "OPEN"
        elif ch in _VOWEL_SPREAD:
            nuc = "SPREAD"
        elif ch in _VOWEL_OPEN:
            nuc = "OPEN"
        elif ch in _VOWEL_ROUND:
            nuc = "ROUND"
        else:
            nuc = None
        # 复韵母（如 ao/ou/ai/ua）由声学 F2 轨迹动态细化，此处保留核音作为主体
        return (init, nuc, nuc)
    return (None, None, None)


def decode_audio_mono_16k(
    media_path: str,
    start_sec: float = 0.0,
    duration_sec: float | None = None,
    ffmpeg_path: str = "ffmpeg",
) -> np.ndarray:
    """用受控 ffmpeg 解码任意音视频文件为 16kHz float32 单声道 PCM；无音轨时返回空数组。"""
    cmd = [ffmpeg_path, "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe"]
    if start_sec > 0:
        cmd += ["-ss", f"{start_sec:.6f}"]
    cmd += ["-i", str(media_path)]
    if duration_sec is not None and duration_sec > 0:
        cmd += ["-t", f"{duration_sec:.6f}"]
    cmd += ["-vn", "-map", "0:a:0?", "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "pipe:1"]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    if proc.returncode != 0 or not proc.stdout:
        return np.zeros(0, dtype=np.float32)
    return np.frombuffer(proc.stdout, dtype="<i2").astype(np.float32) / 32768.0


def load_whisper_model(model_dir: str, threads: int) -> Any:
    try:
        from faster_whisper import WhisperModel
    except Exception:
        return None
    return WhisperModel(
        str(model_dir),
        device="cpu",
        compute_type="int8",
        cpu_threads=max(1, min(4, int(threads))),
        local_files_only=True,
    )


def transcribe_words_offline(
    pcm_16k: np.ndarray,
    model_dir: str | None,
    language: str | None = None,
    threads: int = 2,
    load_model=load_whisper_model,
) -> list[dict[str, Any]]:
    """纯本地离线调用 faster_whisper 识别词级时间界；无模型目录时保守返回空列表（纯声学兜底）。"""
    if pcm_16k.size < SAMPLE_RATE // 10 or not model_dir or not Path(model_dir).is_dir():
        return []
    model = load_model(model_dir, threads)
    if model is None:
        return []
    opts = dict(
        beam_size=2,
        best_of=1,
        temperature=0.0,
        word_timestamps=True,
        condition_on_previous_text=False,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 220, "speech_pad_ms": 100},
    )
    prompt = "普通话简体中文" if language == "zh" else None
    segments, info = model.transcribe(pcm_16k, language=language, initial_prompt=prompt, **opts)
    if getattr(info, "duration_after_vad", 1.0) == 0:
        return []
    if language is None and getattr(info, "language", None) == "zh":
        segments, _ = model.transcribe(pcm_16k, language="zh", initial_prompt="普通话简体中文", **opts)
    words: list[dict[str, Any]] = []
    for seg in segments:
        for w in getattr(seg, "words", None) or ():
            text = (w.word or "").strip()
            s_ms = int(round(float(w.start) * 1000.0))
            e_ms = int(round(float(w.end) * 1000.0))
            if text and e_ms > s_ms:
                words.append({"text": text, "offsetMs": s_ms, "durationMs": e_ms - s_ms})
    return words


def _mel_filterbank(n_fft: int, n_mels: int = 26, fmin: float = 80.0, fmax: float = 7600.0) -> np.ndarray:
    def hz2mel(f: np.ndarray) -> np.ndarray:
        return 2595.0 * np.log10(1.0 + f / 700.0)

    def mel2hz(m: np.ndarray) -> np.ndarray:
        return 700.0 * (10.0 ** (m / 2595.0) - 1.0)

    mels = np.linspace(hz2mel(np.array(fmin)), hz2mel(np.array(fmax)), n_mels + 2)
    hz = mel2hz(mels)
    bins = np.floor((n_fft + 1) * hz / SAMPLE_RATE).astype(np.int32)
    fb = np.zeros((n_mels, n_fft // 2 + 1), dtype=np.float32)
    for m in range(1, n_mels + 1):
        left, center, right = int(bins[m - 1]), int(bins[m]), int(bins[m + 1])
        if center > left:
            fb[m - 1, left:center] = (np.arange(left, center) - left) / float(center - left)
        if right > center:
            fb[m - 1, center:right] = (right - np.arange(center, right)) / float(right - center)
    return fb


def _dct_matrix(n_in: int, n_out: int) -> np.ndarray:
    n = np.arange(n_in, dtype=np.float32)[None, :]
    k = np.arange(n_out, dtype=np.float32)[:, None]
    mat = np.cos(np.pi * k * (n + 0.5) / float(n_in))
    mat[0, :] *= np.sqrt(1.0 / n_in)
    mat[1:, :] *= np.sqrt(2.0 / n_in)
    return mat


def extract_acoustic_viseme_timeline(
    pcm_16k: np.ndarray,
    num_frames: int,
    fps: float,
    word_boundaries: Sequence[dict[str, Any]] | None = None,
) -> dict[str, np.ndarray]:
    """
    为每个视频帧生成连续视素分布、张口/圆唇/展唇/闭唇目标与声学 MFCC 特征。
    融合：
      1) 词界 + 字符声韵母分段（初声闭唇/唇齿 -> 核元音 -> 协同过渡）；
      2) 纯 numpy 频谱共振峰代理（F1 开口度、F2 展/圆唇、高频擦音比、爆破谷值、13 维 MFCC）。
    """
    if num_frames <= 0:
        return {
            "viseme_probs": np.zeros((0, NUM_VISEMES), dtype=np.float32),
            "energy": np.zeros(0, dtype=np.float32),
            "vad": np.zeros(0, dtype=np.float32),
            "open_target": np.zeros(0, dtype=np.float32),
            "round_target": np.zeros(0, dtype=np.float32),
            "spread_target": np.zeros(0, dtype=np.float32),
            "close_target": np.ones(0, dtype=np.float32),
            "mfcc": np.zeros((0, 13), dtype=np.float32),
            "has_audio": np.array(False),
        }

    if pcm_16k.size < 160:
        vp = np.zeros((num_frames, NUM_VISEMES), dtype=np.float32)
        vp[:, VISEME_INDEX["SIL"]] = 1.0
        return {
            "viseme_probs": vp,
            "energy": np.zeros(num_frames, dtype=np.float32),
            "vad": np.zeros(num_frames, dtype=np.float32),
            "open_target": np.zeros(num_frames, dtype=np.float32),
            "round_target": np.zeros(num_frames, dtype=np.float32),
            "spread_target": np.zeros(num_frames, dtype=np.float32),
            "close_target": np.ones(num_frames, dtype=np.float32),
            "mfcc": np.zeros((num_frames, 13), dtype=np.float32),
            "has_audio": np.array(False),
        }

    n_fft = 512
    win_len = 480  # 30ms window centered on each video frame
    hann = np.hanning(win_len).astype(np.float32)
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / SAMPLE_RATE).astype(np.float32)
    fb = _mel_filterbank(n_fft, n_mels=26)
    dct = _dct_matrix(26, 13)

    b_low = (freqs >= 120) & (freqs < 380)
    b_f1_hi = (freqs >= 520) & (freqs < 1050)
    b_f1_all = (freqs >= 240) & (freqs < 1050)
    b_f2_lo = (freqs >= 750) & (freqs < 1350)
    b_f2_hi = (freqs >= 1650) & (freqs < 2900)
    b_f2_all = (freqs >= 750) & (freqs < 2900)
    b_fric = (freqs >= 3400) & (freqs <= 7600)
    b_voice = (freqs >= 120) & (freqs <= 3400)

    rms = np.zeros(num_frames, dtype=np.float32)
    f1_cent = np.zeros(num_frames, dtype=np.float32)
    f1_ratio = np.zeros(num_frames, dtype=np.float32)
    f2_cent = np.zeros(num_frames, dtype=np.float32)
    f2_spread = np.zeros(num_frames, dtype=np.float32)
    fric_ratio = np.zeros(num_frames, dtype=np.float32)
    zcr = np.zeros(num_frames, dtype=np.float32)
    mfcc = np.zeros((num_frames, 13), dtype=np.float32)

    n_pcm = pcm_16k.size
    for t in range(num_frames):
        center = int(round((t + 0.5) * SAMPLE_RATE / fps))
        s0 = center - win_len // 2
        s1 = s0 + win_len
        seg = np.zeros(win_len, dtype=np.float32)
        a0 = max(0, s0)
        a1 = min(n_pcm, s1)
        if a1 > a0:
            seg[a0 - s0:a1 - s0] = pcm_16k[a0:a1]
        rms[t] = float(np.sqrt(np.mean(seg * seg) + 1e-12))
        zcr[t] = float(np.mean(seg[1:] * seg[:-1] < 0.0))
        # Pre-emphasis for formant & MFCC clarity
        pe = np.empty_like(seg)
        pe[0] = seg[0]
        pe[1:] = seg[1:] - 0.95 * seg[:-1]
        spec = np.abs(np.fft.rfft(pe * hann, n=n_fft)).astype(np.float32)
        pwr = spec * spec + 1e-10
        f1_p = pwr[b_f1_all]
        f1_cent[t] = float(np.sum(freqs[b_f1_all] * f1_p) / np.sum(f1_p))
        f1_ratio[t] = float(np.sum(pwr[b_f1_hi]) / (np.sum(pwr[b_low]) + np.sum(pwr[b_f1_hi])))
        f2_p = pwr[b_f2_all]
        f2_cent[t] = float(np.sum(freqs[b_f2_all] * f2_p) / np.sum(f2_p))
        f2_spread[t] = float(np.sum(pwr[b_f2_hi]) / (np.sum(pwr[b_f2_lo]) + np.sum(pwr[b_f2_hi])))
        fric_ratio[t] = float(np.sum(pwr[b_fric]) / (np.sum(pwr[b_voice]) + np.sum(pwr[b_fric])))
        mel_e = np.log(np.maximum(fb @ pwr, 1e-9))
        mfcc[t] = dct @ mel_e

    # Robust voice-activity & normalized energy
    p95 = float(np.percentile(rms, 95))
    p15 = float(np.percentile(rms, 15))
    if p95 < 0.004:
        # 实质静音音轨
        vp = np.zeros((num_frames, NUM_VISEMES), dtype=np.float32)
        vp[:, VISEME_INDEX["SIL"]] = 1.0
        return {
            "viseme_probs": vp,
            "energy": np.zeros(num_frames, dtype=np.float32),
            "vad": np.zeros(num_frames, dtype=np.float32),
            "open_target": np.zeros(num_frames, dtype=np.float32),
            "round_target": np.zeros(num_frames, dtype=np.float32),
            "spread_target": np.zeros(num_frames, dtype=np.float32),
            "close_target": np.ones(num_frames, dtype=np.float32),
            "mfcc": mfcc,
            "has_audio": np.array(True),
        }

    noise_floor = min(p15 * 1.4, p95 * 0.14)
    vad_thr = max(0.0045, noise_floor + (p95 - noise_floor) * 0.085)
    log_rms = np.log10(np.maximum(rms, 1e-6))
    log_lo = np.log10(max(vad_thr * 0.65, 1e-5))
    log_hi = np.log10(max(p95, vad_thr * 2.5))
    energy = np.clip((log_rms - log_lo) / max(log_hi - log_lo, 0.25), 0.0, 1.0).astype(np.float32)
    vad = (1.0 / (1.0 + np.exp(-12.0 * (energy - 0.16)))).astype(np.float32)

    # Normalize acoustic formant cues across voiced frames of this track
    voiced = vad > 0.45
    if np.sum(voiced) >= 3:
        f1_lo, f1_hi = float(np.percentile(f1_cent[voiced], 15)), float(np.percentile(f1_cent[voiced], 88))
        f2_lo, f2_hi = float(np.percentile(f2_cent[voiced], 15)), float(np.percentile(f2_cent[voiced], 88))
        f1_norm = np.clip((f1_cent - f1_lo) / max(f1_hi - f1_lo, 90.0), 0.0, 1.0)
        f2_norm = np.clip((f2_cent - f2_lo) / max(f2_hi - f2_lo, 220.0), 0.0, 1.0)
    else:
        f1_norm = np.clip((f1_cent - 360.0) / 480.0, 0.0, 1.0)
        f2_norm = np.clip((f2_cent - 1050.0) / 1350.0, 0.0, 1.0)

    # Pure acoustic viseme priors per frame
    ac_probs = np.zeros((num_frames, NUM_VISEMES), dtype=np.float32)
    # Detect brief plosive dips (energy drops sharply right before a strong syllable burst)
    e_next = np.roll(energy, -1)
    e_next[-1] = energy[-1]
    e_prev = np.roll(energy, 1)
    e_prev[0] = energy[0]
    plosive_dip = np.clip((e_next - energy - 0.18) * 2.4, 0.0, 1.0) * (energy < 0.45)

    ac_probs[:, VISEME_INDEX["SIL"]] = np.clip(1.0 - vad, 0.0, 1.0) * 1.3
    ac_probs[:, VISEME_INDEX["MBP"]] = plosive_dip * 0.85
    ac_probs[:, VISEME_INDEX["FV"]] = vad * np.clip((fric_ratio - 0.36) * 2.2, 0.0, 1.0) * (1.0 - f1_norm * 0.6)
    ac_probs[:, VISEME_INDEX["OPEN"]] = vad * (0.55 * f1_norm + 0.45 * f1_ratio) * np.clip(energy * 1.25, 0.0, 1.0) * (1.0 - 0.6 * fric_ratio)
    ac_probs[:, VISEME_INDEX["ROUND"]] = vad * (1.0 - f2_norm) * (1.0 - 0.55 * f2_spread) * (1.0 - 0.7 * fric_ratio) * (0.45 + 0.55 * (1.0 - f1_norm))
    ac_probs[:, VISEME_INDEX["SPREAD"]] = vad * (0.60 * f2_norm + 0.40 * f2_spread) * (0.55 + 0.45 * np.clip(fric_ratio * 2.0 + 0.3, 0.0, 1.0))
    ac_probs[:, VISEME_INDEX["MID"]] = vad * (0.35 + 0.35 * (1.0 - np.abs(f1_norm - 0.45)) * (1.0 - np.abs(f2_norm - 0.50)))

    # Linguistic word-boundary viseme prior (stronger when real ASR / TTS boundaries exist!)
    ling_probs = np.zeros((num_frames, NUM_VISEMES), dtype=np.float32)
    ling_weight = np.zeros(num_frames, dtype=np.float32)

    if word_boundaries:
        for wb in word_boundaries:
            raw_txt = str(wb.get("text", "")).strip()
            off_ms = float(wb.get("offsetMs", 0.0))
            dur_ms = float(wb.get("durationMs", 0.0))
            if not raw_txt or dur_ms <= 10.0:
                continue
            chars = [c for c in raw_txt if c.isalnum() or ("\u4e00" <= c <= "\u9fff")]
            if not chars:
                continue
            ch_dur = dur_ms / len(chars)
            for ci, ch in enumerate(chars):
                c0_ms = off_ms + ci * ch_dur
                c1_ms = c0_ms + ch_dur
                f0 = max(0, int(np.floor(c0_ms * fps / 1000.0)))
                f1 = min(num_frames, int(np.ceil(c1_ms * fps / 1000.0)))
                if f1 <= f0:
                    continue
                init_v, nuc_v, coda_v = char_viseme_triplet(ch)
                if init_v is None and nuc_v is None:
                    continue
                for t in range(f0, f1):
                    t_ms = (t + 0.5) * 1000.0 / fps
                    frac = (t_ms - c0_ms) / max(ch_dur, 1.0)
                    if init_v in ("MBP", "FV") and frac < 0.30:
                        ling_probs[t, VISEME_INDEX[init_v]] += 1.35
                        ling_weight[t] = max(ling_weight[t], 0.82)
                    elif nuc_v is not None:
                        v_pick = coda_v if (frac > 0.78 and coda_v is not None) else nuc_v
                        ling_probs[t, VISEME_INDEX[v_pick]] += 1.0
                        ling_weight[t] = max(ling_weight[t], 0.74)

    # Fuse linguistic & acoustic distributions (keep SIL strict when truly silent!)
    fused = np.zeros((num_frames, NUM_VISEMES), dtype=np.float32)
    for t in range(num_frames):
        ac_row = ac_probs[t]
        ac_sum = float(np.sum(ac_row))
        ac_p = ac_row / ac_sum if ac_sum > 1e-6 else np.eye(1, NUM_VISEMES, 0, dtype=np.float32)[0]
        lw = float(ling_weight[t])
        if lw > 0.0 and vad[t] > 0.25 and float(np.sum(ling_probs[t])) > 1e-6:
            lp = ling_probs[t] / float(np.sum(ling_probs[t]))
            # Bilabial MBP can happen even at low energy onset right before vowel release!
            eff_w = lw if lp[VISEME_INDEX["MBP"]] < 0.5 else max(lw, 0.85)
            mix = (1.0 - eff_w) * ac_p + eff_w * lp
            if vad[t] < 0.45 and lp[VISEME_INDEX["MBP"]] < 0.5:
                mix[VISEME_INDEX["SIL"]] += (0.45 - vad[t]) * 1.2
            fused[t] = mix / max(float(np.sum(mix)), 1e-6)
        elif lw > 0.0 and ling_probs[t, VISEME_INDEX["MBP"]] > 0.5 and (e_next[t] > 0.22 or vad[t] > 0.15):
            # Capture pre-vowel bilabial closure cleanly even in low-energy hold
            fused[t] = 0.25 * ac_p + 0.75 * (ling_probs[t] / float(np.sum(ling_probs[t])))
            fused[t] /= max(float(np.sum(fused[t])), 1e-6)
        else:
            fused[t] = ac_p

    # Gentle 3-frame coarticulation smoothing on probabilities (preserves brief MBP dips!)
    if num_frames >= 3:
        sm = fused.copy()
        for t in range(1, num_frames - 1):
            if fused[t, VISEME_INDEX["MBP"]] > 0.45:
                sm[t] = 0.12 * fused[t - 1] + 0.76 * fused[t] + 0.12 * fused[t + 1]
            else:
                sm[t] = 0.20 * fused[t - 1] + 0.60 * fused[t] + 0.20 * fused[t + 1]
        fused = sm / np.maximum(np.sum(sm, axis=1, keepdims=True), 1e-6)

    # Derive physical articulatory targets from fused viseme distribution + energy
    p_sil = fused[:, VISEME_INDEX["SIL"]]
    p_mbp = fused[:, VISEME_INDEX["MBP"]]
    p_fv = fused[:, VISEME_INDEX["FV"]]
    p_rnd = fused[:, VISEME_INDEX["ROUND"]]
    p_spr = fused[:, VISEME_INDEX["SPREAD"]]
    p_opn = fused[:, VISEME_INDEX["OPEN"]]
    p_mid = fused[:, VISEME_INDEX["MID"]]

    e_drive = np.clip(0.35 + 0.65 * energy, 0.0, 1.0)
    open_target = np.clip((1.00 * p_opn + 0.58 * p_mid + 0.42 * p_rnd + 0.34 * p_spr + 0.16 * p_fv) * e_drive, 0.0, 1.0)
    round_target = np.clip(1.00 * p_rnd + 0.22 * p_mid * (1.0 - f2_norm), 0.0, 1.0)
    spread_target = np.clip(1.00 * p_spr + 0.45 * p_fv + 0.28 * p_opn * f2_norm, 0.0, 1.0)
    close_target = np.clip(1.00 * p_sil + 0.95 * p_mbp + 0.35 * p_fv, 0.0, 1.0)

    # Normalize MFCC zero-mean unit-var per coefficient across voiced frames for speaker-matched retrieval
    mfcc_n = mfcc.copy()
    if np.sum(voiced) >= 4:
        mu = np.mean(mfcc[voiced], axis=0, keepdims=True)
        sd = np.std(mfcc[voiced], axis=0, keepdims=True) + 1e-4
        mfcc_n = np.clip((mfcc - mu) / sd, -3.5, 3.5).astype(np.float32)

    return {
        "viseme_probs": fused.astype(np.float32),
        "energy": energy.astype(np.float32),
        "vad": vad.astype(np.float32),
        "open_target": open_target.astype(np.float32),
        "round_target": round_target.astype(np.float32),
        "spread_target": spread_target.astype(np.float32),
        "close_target": close_target.astype(np.float32),
        "mfcc": mfcc_n.astype(np.float32),
        "has_audio": np.array(True),
    }


def resolve_default_asr_model_dir() -> str | None:
    """按 Frame 既有约定解析离线 Whisper 模型目录，不访问网络。"""
    env_dir = os.environ.get("FRAME_ASR_MODEL_DIR")
    if env_dir and Path(env_dir).is_dir():
        return env_dir
    asr_home = os.environ.get("FRAME_ASR_HOME", "/opt/frame-asr")
    cand = Path(asr_home) / "model"
    if cand.is_dir():
        return str(cand)
    return None
