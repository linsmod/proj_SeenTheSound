#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
beat_follow_py.py — beat_follow.html 的 Python 频谱对照实验后端

目的：排查"长按琴键时图形幅度衰减"到底是谁的锅。
本版完全不经过 Web Audio：麦克风 PCM → numpy FFT → 字节频谱 → SSE 推给前端。
前端 beat_follow_py.html 的分频/音级分拣/环形缓冲/绘制逻辑与原版完全一致，
唯一变量就是频谱来源（Web Audio AnalyserNode vs Python FFT）。

页面上额外提供了两个实验开关：
  1. 平滑滑块   —— 模拟 AnalyserNode.smoothingTimeConstant（EMA），可调 0 关闭
  2. 基线扣除开关 —— 关掉 advanceBuffer 里的 buf.base 慢速基线
若关掉基线扣除后长按不再衰减 → 衰减是原版"显示超出基线的起伏"这一设计导致的，与音频链路无关。

bin 不均匀问题：
  FFT 的 bin 线性均匀（48kHz/8192 → 5.86Hz/bin），低频段一个 bin 横跨数个半音，
  "每盘只取落在该音级上的 bin" 在低频完全失真。--mode cqt 改用恒定 Q 变换（CQT）：
  每八度 36 个 bin（每半音 3 个）、对数等距；幅值定标与 FFT 路径一致
  （满幅正弦 ≈ 1.0 → 0dBFS），字节映射/阈值可直接沿用。前端按后端下发的每 bin
  中心频率表取数，FFT 模式行为不变（仍只发 binHz 标量），可随时 --mode fft 对照。
  CQT 默认频率范围对准钢琴 88 键（A0 27.5Hz – C8 4186Hz），栅格两端各外扩 1 个 bin
  （1/3 半音）让首尾的 A0 / C8 也各拿到 3 个 bin；页面音区每八度一区；
  注意最低频窗长 Q·fs/fmin ≈ 1.9s 超过 1 秒环形缓冲，会被截断（A0–G1 有效 Q 下降）。
  字节频谱已按 A 计权（IEC 61672）修正：低频读数随人耳响度下降而非物理电平，
  取代了原版每频段 boost 增益滑块（boost 无法表示八度内的斜率，且需手调）。

依赖:
    pip install flask numpy sounddevice
    （CQT 为纯 numpy 实现，无额外依赖）

用法:
    python beat_follow_py.py                 # 采集默认麦克风（默认 CQT）
    python beat_follow_py.py --device 2      # 指定输入设备索引
    python beat_follow_py.py --tone 440      # 内置恒幅正弦测试音（不经麦克风，彻底排除硬件/AGC）
    python beat_follow_py.py --mode fft      # 切回线性 FFT bin 做对照
    python beat_follow_py.py --fmin 27.5 --bpo 36  # CQT 参数（最低频/每八度 bin 数）
    python beat_follow_py.py --no-aweight      # 关闭 A 计权，看物理 dB 电平
浏览器打开: http://127.0.0.1:8000/
"""
import argparse
import base64
import binascii
import fnmatch
import json
import os
import queue
import re
import threading
import time
from collections import deque

import numpy as np
from flask import Flask, Response, jsonify, request, send_from_directory

HERE = os.path.dirname(os.path.abspath(__file__))

# Windows 定时器精度默认 ~15.6ms，time.sleep(会实际睡 ~15.6ms，60fps 的 16.7ms
# 帧间隔会被撑到 ~32ms（计算再快也上不去）。提升到 1ms 粒度，进程退出自动恢复。
try:
    import ctypes
    ctypes.windll.winmm.timeBeginPeriod(1)
except Exception:
    pass

FFT_SIZE = 8192                      # 与 beat_follow.html 的 analyser.fftSize 一致
DEFAULT_FS = 48000
MIN_DB, MAX_DB = -100.0, -30.0       # 对应 getByteFrequencyData 默认 min/maxDecibels
A_WEIGHTING =  False                  # A 计权（等响度）：按 bin 频率修正 dB，显示随人耳响度而非物理电平
FPS = 60
# [deprecated] 逐格 onset 门控（OnsetGate）整条链路已弃用：前端已移除 gate.grid 缓冲，
# 本开关及相关接口（/set_gate_params、/api/sources 的 gate.grid、SSE 的 gate 字段）保留仅为向后兼容。
GATE_ENABLED = False    # [deprecated] 默认关闭逐格 onset 门控（已弃用，前端不再消费）
FLAGS = {"gate": True}  # [deprecated] 门控特性标志（已弃用）
SPEC = None             # 频谱引擎，__main__ 里按 --mode 创建；/set_aweight 切换时在其上重建加权曲线
GATE_HOLDER = {"obj": None, "a4": 440.0}   # [deprecated] OnsetGate 引用与音准参考（已弃用）；/set_a4 仍会更新但门控不再下发

# [deprecated] OnsetGate 可调参数（已弃用）：OnsetGate.process 每帧读取，/set_gate_params 实时修改
GATE_P = {
    # ---- onset 判定（决定何时开门）----
    "min_rise_db": 3.0,   # 单帧最小上升（dB）：抗稳态噪声的主闸门
    "thresh_mult": 1.6,   # 自适应阈值 = flux 中位数 × 倍数 + 下限
    "thresh_floor": 1.5,  # 阈值下限（dB）：抗"静音期间中位数为 0"
    "min_abs_db": -80.0,  # 绝对静音门限（dB）：防底噪误触
    "prev_ema": 0.6,      # prev_db 平滑系数 0~1：越大越抗单帧抖动
    # ---- AHDSR 包络（决定开门后的形状）----
    "attack": 0.005,      # A：0→1 斜坡时长（秒）；0 = 瞬时全开（旧行为）
    # H：各音区峰值保持时长（秒），低音余韵长、高音短（顺序同前端 ZONE_DEFS）
    "hold": [8.0, 6.0, 4.0, 3.0, 2.0, 1.5, 1.0, 0.6, 0.4],
    "decay": 0.6,         # D：1→Sustain 线性衰减时长（秒）
    "sustain": 0.3,       # S：持续电平 0~1（余韵期间的亮度）
    "note_off_db": -60.0, # 持续段内能量跌破此值 → 进入 Release（衰减到底/松键）
    "release_tau": 0.45,  # R：释放时间常数（秒），指数衰减到 0
}
GATE_HOLD_N = len(GATE_P["hold"])

# ---- CQT 配置（--mode cqt）：对数等距 bin，解决 FFT 线性 bin 低频分辨率不足 ----
# 频率范围对准钢琴 88 键：A0(27.5Hz) – C8(4186Hz)，前端音区按八度对齐划分。
# 栅格两端各外扩 1 个 bin（1/3 半音）：让 A0 的"平侧肩"、C8 的"锐侧肩"也有 bin，
# 于是 88 键每键都拿到 {note-1/3, note, note+1/3} 三个 bin（否则首尾各只有 2 个）。
CQT_BINS_PER_OCTAVE = 36  # 每八度 bin 数：36 → 每个半音 3 个 bin
CQT_PAD_BINS = 1                                      # 栅格向两端各外扩的 bin 数（0 = 严格 A0..C8）
CQT_FMIN = 27.5 * 2.0 ** (-CQT_PAD_BINS / CQT_BINS_PER_OCTAVE)    # ≈26.98Hz（A0 往下 1/3 半音）
CQT_FMAX = 4186.01 * 2.0 ** (CQT_PAD_BINS / CQT_BINS_PER_OCTAVE)  # ≈4267Hz（C8 往上 1/3 半音）

SM = {"alpha": 0.6}                  # 平滑系数（页面滑块实时改）

app = Flask(__name__)


def a_weight_db(freqs):
    """IEC 61672 A 计权曲线（dB，1kHz 归零）。

    低频为负、2kHz 附近略正：同一物理电平的低音读数更低，匹配"低频要响得多才被感知"。
    直接加在 dB 上使用（db_display = db + A(f)），不是反向补偿。
    """
    f = np.maximum(np.asarray(freqs, dtype=np.float64), 1e-6)
    f2 = f * f
    ra = (12194.0 ** 2 * f2 ** 2) / (
        (f2 + 20.6 ** 2)
        * np.sqrt((f2 + 107.7 ** 2) * (f2 + 737.9 ** 2))
        * (f2 + 12194.0 ** 2)
    )
    return 20.0 * np.log10(ra) + 2.00


def _resample_to(x, src_fs, dst_fs):
    """线性重采样到目标采样率。仅在确实需要时调用（源已是目标率就直接返回，不浪费一遍）。"""
    if src_fs == dst_fs or len(x) < 2:
        return x.astype(np.float32)
    n_out = max(1, int(round(len(x) * float(dst_fs) / float(src_fs))))
    t = np.linspace(0.0, len(x) - 1.0, n_out)
    return np.interp(t, np.arange(len(x)), x).astype(np.float32)


class FileSource:
    """文件音源：把磁盘上的音频重采样到图统一的 fs，按帧喂给 Capture.latest()。

    **和实时采集的分工**（这正是它单列一个角色而不是复用 Capture.ring 的原因）：
      · 实时采集  = 不可回放、不保证完整、绝不能阻塞 → 固定容量环形、覆盖写；
      · 离线解码  = 可 seek、可重算、可慢 → 整段读进内存、随机取。
    同一时刻只有一个源，所以整段进内存是可行的；哪天要真并发多源了，这里得换成按需分块读。

    只吃 WAV：stdlib `wave` + numpy 就够，不引新依赖。mp3/flac/aac 需要 soundfile/librosa/ffmpeg，
    届时在这里换掉解码那一步即可，上层接口（read(n)）不变。
    """

    def __init__(self, path, fs, loop=True):
        import wave
        self.path = path
        self.loop = bool(loop)
        self.err = ""
        self.x = np.zeros(0, dtype=np.float32)
        self.src_fs = 0
        self.ch = 0
        self.pos = 0
        try:
            with wave.open(path, "rb") as w:
                self.ch = w.getnchannels()
                self.src_fs = w.getframerate()
                sw = w.getsampwidth()
                raw = w.readframes(w.getnframes())
        except Exception as e:
            self.err = f"读不了 {os.path.basename(path)}：{type(e).__name__}: {e}"
            return
        if sw != 2:
            # 8/24/32 位 WAV 的 int 解释各不相同，交给下面的分支各自处理，不猜
            self.err = f"暂只支持 16 位 WAV（{os.path.basename(path)} 是 {sw * 8} 位）"
            return
        x = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
        if self.ch > 1:
            x = x.reshape(-1, self.ch).mean(axis=1)      # 多声道下混成单声道（与采集侧 channels=1 同口径）
        if len(x) == 0:
            self.err = f"{os.path.basename(path)} 里没有音频帧"
            return
        self.x = _resample_to(x, self.src_fs, fs)
        self.n = len(self.x)

    def read(self, n):
        """取接下来 n 个样本。loop=循环播放；loop=False 走到末尾就停在最后一帧（不静默回零）。"""
        if self.n == 0:
            return np.zeros(n, dtype=np.float32)
        if self.loop:
            idx = (self.pos + np.arange(n)) % self.n
            self.pos = (self.pos + n) % self.n
        else:
            idx = np.minimum(self.pos + np.arange(n), self.n - 1)
            self.pos += n
        return self.x[idx]


class Capture:
    """麦克风采集（或内置测试音）→ 1 秒环形缓冲"""

    def __init__(self, fs, device=None, tone=None):
        self.fs = fs
        self.ring = np.zeros(fs, dtype=np.float32)  # 1 秒
        self.pos = 0
        self.lock = threading.Lock()
        self.tone = tone
        self.device = device
        self.src = None              # 文件源（解码器）。与 tone / device 三者互斥，apply() 负责拆装
        self.gain = 1.0          # 采集配置里的输入增益（线性倍数）。改了不必重开流，下一帧就生效
        self.ok = False
        self.err = ""
        self._stream = None
        if tone is None:
            self._open(device)
        else:
            self.ok = True

    def _open(self, device):
        """开一条输入流。成功返回 True；失败只记 err 不抛 —— 设备/驱动问题要能显示到页面上。"""
        try:
            import sounddevice as sd
            if device is None:
                # None = 系统默认输入。**当场解析成具体索引再开**：PortAudio 开流那一刻
                # 绑定就定死了（OS 默认之后再变，这条流也不跟着变），self.device 记下
                # 真实绑的那台，/api/devices 才能上报真相 —— 不然页面只能拿 "current=null"
                # 去"猜 OS 默认是哪台"，服务器重启后列表标记就没了依据。
                # 注意**不能**拿 sd.default.device[1]：那是裸的默认输入索引，实测在这台
                # 机器上指向一个没有输入声道的设备（MME #3）——照它开流就是
                # "Invalid number of channels [-9998]"，主采集直接起不来。
                # query_devices(kind='input') 才是"真的有输入的默认设备"，两者不一致时以后者为准。
                try:
                    device = int(sd.query_devices(kind="input")["index"])
                except Exception:
                    device = None             # 系统没配默认输入：维持 None，让 err 去说话
            self._stream = sd.InputStream(
                samplerate=self.fs, channels=1, dtype="float32",
                blocksize=1024, device=device, callback=self._cb)
            self._stream.start()
            self.device = device
            self.tone = None
            self.ok = True
            self.err = ""
            return True
        except Exception as e:
            self.ok = False
            self.err = f"{type(e).__name__}: {e}"
            return False

    def _close(self):
        old, self._stream = self._stream, None
        if old is not None:
            try:
                old.stop()
                old.close()
            except Exception:
                pass

    def apply(self, device, gain=None, src=None):
        """把一个**源**应用到这个对象上。返回 (成功?, 错误串)。

        刻意不"新建一个 Capture"：/stream 上已经在跑的 SSE 循环握的是同一个 CAP 引用，
        换对象的话页面已经打开的那些流会一直吃旧源的音频，非得重开页面不可。
        就地换源则所有在跑的流下一帧就跟着切过去了。

        src = None    → 设备源：device 为 None/"default" = 系统默认输入，int = 设备索引
        src = "tone:<hz>" → 测试音源：不需要设备（进程用 --tone 起的也能被切回真麦克风，反之亦然）
        src = FileSource → 文件源（解码器）：走离线那一路，不碰硬件
        gain: 线性倍数；None = 不改。
        **采样率/声道不在这里改** —— fs 是进程级决定，它同时决定环形缓冲长度、CQT bin 数和
        前端所有缓冲的历史长度，换它等于重启。文件源的重采样由 FileSource 内部做完，结果对齐 fs。
        """
        if gain is not None:
            self.gain = gain
        # 三种源互斥：先全部拆掉，再装新的 —— 顺序反了会在"设备→文件"时留下一条还在吐数据的流
        self.src = None
        self._close()
        self.tone = None
        self.device = None
        if isinstance(src, FileSource):
            if src.err:
                self.ok = False
                self.err = src.err
                return False, src.err
            self.src, self.ok, self.err = src, True, ""
            return True, ""
        if isinstance(src, str) and src.startswith("tone:"):
            self.tone = float(src[5:] or 440)
            self.ok, self.err = True, ""
            return True, ""
        if device is not None and device == self.device and self.ok:
            return True, ""                              # 已经绑在这个设备上，别白开一条
        return self._open(device), ("" if self.ok else self.err)

    def _cb(self, indata, frames, time_info, status):
        x = indata[:, 0]
        with self.lock:
            n = len(x)
            i = self.pos % self.fs
            end = i + n
            if end <= self.fs:
                self.ring[i:end] = x
            else:
                k = self.fs - i
                self.ring[i:] = x[:k]
                self.ring[:end - self.fs] = x[k:]
            self.pos += n

    def latest(self, n):
        """取最近 n 个样本（不足前面补零），并施加采集配置的 gain。

        gain 统一在**这里**施加，不在回调里 —— 环形缓冲存原始样本，gain 是读出时的参数。
        放读出点有两个实在的好处：
          ① 测试音和真实设备走**同一条**施加路径。只在 _cb 里做的话，tone 源会完全无视 gain，
             一切换源电平就悄悄跳变 —— 这种坑最难查，因为"配置文件写着 gain=1，一半的时候却不生效"。
          ② 改 gain 不用重开流：下一帧自然按新的算。
        """
        if self.src is not None:
            return (self.src.read(n) * self.gain).astype(np.float32)   # 文件源：离线那一路，取得到就够
        if self.tone is not None:
            # 恒幅正弦 + 极小噪声：验证"信号本身不衰减时显示是否衰减"
            t = (self.pos + np.arange(n)) / self.fs
            x = 0.3 * np.sin(2 * np.pi * self.tone * t) + 1e-4 * np.random.randn(n)
            self.pos += n
            return (x * self.gain).astype(np.float32)
        i = (self.pos - n) % self.fs
        with self.lock:
            if i + n <= self.fs:
                x = self.ring[i:i + n].copy()
            else:
                # 跨回绕点：第一段 ring[i:] 有 fs-i 个，第二段补足剩余 n-(fs-i) 个
                x = np.concatenate([self.ring[i:], self.ring[:i + n - self.fs]])
        return (x * self.gain).astype(np.float32) if self.gain != 1.0 else x


class Spectrum:
    """PCM → blackman 窗 FFT → dBFS → 0..255 字节频谱（模拟 getByteFrequencyData）"""

    kind = "fft"                       # 线性均匀 bin

    def __init__(self, fs):
        self.fs = fs
        self.win = np.blackman(FFT_SIZE).astype(np.float64)
        self.win_sum2 = self.win.sum() / 2.0
        self.smoothed = None
        self.window = FFT_SIZE         # 每帧需要的样本数
        self.bin_freqs = (np.arange(FFT_SIZE // 2) + 0.5) * (fs / 2.0) / (FFT_SIZE // 2)
        self.a_weight = a_weight_db(self.bin_freqs) if A_WEIGHTING else None

    def compute(self, x):
        X = np.abs(np.fft.rfft(x.astype(np.float64) * self.win))[: FFT_SIZE // 2]
        mag = X / self.win_sum2                      # 振幅谱（满幅正弦 ≈ 1.0）
        self.last_mags = mag                # ← 新增：原始线性幅度，供 onset 检测
        db = 20.0 * np.log10(mag + 1e-12)
        if self.a_weight is not None:
            db = db + self.a_weight                  # A 计权：显示随人耳响度
        b = np.clip((db - MIN_DB) / (MAX_DB - MIN_DB), 0, 1) * 255.0
        a = SM["alpha"]
        if a > 0 and self.smoothed is not None:
            b = a * self.smoothed + (1 - a) * b      # 与 smoothingTimeConstant 同型 EMA
        self.smoothed = b
        return b.astype(np.uint8)


class CQTSpectrum:
    """PCM → CQT → dBFS → 0..255 字节频谱（对数等距 bin）

    FFT 的 bin 线性均匀（48kHz/8192 → 5.86Hz/bin），低频段一个 bin 横跨数个半音，
    音级分拣在低频完全失真。CQT 每八度固定 bpo 个 bin（默认 36 → 每半音 3 个），
    各 bin 窗长 N_k = Q·fs/f_k 随频率升高而缩短，全部右对齐到"当前帧"。

    幅值定标与 FFT 路径一致：核 = Hann 窗 × 复指数，响应除以 窗和/2，
    于是满幅正弦落在该 bin 中心频率时 mag ≈ 1.0（0 dBFS），
    MIN_DB/MAX_DB 字节映射与前端阈值可直接沿用。

    性能：低通抽取（DECIM）。CQT 最高 bin（4186Hz）远低于 fs/DECIM/2（6kHz），
    先把整窗信号降采样到 fs_d = fs/DECIM 再算核，核长 N_k 同步 ÷DECIM——
    原瓶颈正是低频长核（A0 起 32 个 bin 被 1 秒窗钳制、各 48000 点复点积，
    262 个核共 ~400 万复 MAC/帧、核内存 ~64MB 全走内存带宽）。
    核形不变（hanning(N)·exp(2πi f N/fs_d) 即全速率核按 DECIM 抽取），
    带外只有核旁瓣本就要抑制的成分，幅值误差可忽略。
    """

    kind = "cqt"                       # 对数等距 bin
    DECIM = 4                          # 低通抽取倍数（fs_d = fs/4 = 12kHz）

    def __init__(self, fs, fmin=CQT_FMIN, fmax=CQT_FMAX, bpo=CQT_BINS_PER_OCTAVE, a4=440.0):
        self.fs = fs
        self.bpo = bpo
        self.a4 = a4                                 # 音准参考（/set_a4 可切，整条 CQT 栅格随其缩放）
        self.fmin0, self.fmax0 = fmin, fmax          # 440 参考下的标称频率范围
        self._lp_len = -1
        self._lp_mask = None
        self.smoothed = None
        self._build()
        # 预热：触发 FFT 计划与矩阵内存首触，避免服务首帧尖峰
        self.compute(np.zeros(self.window, dtype=np.float64))
        self.smoothed = None

    def _build(self):
        """按当前 a4 重建 CQT 栅格与全部核。

        fmin/fmax 同比缩放（×a4/440）→ fmax/fmin 比值不变 → n_bins 不变，
        仅整条频率表平移；bin 数恒定使 smoothed EMA 长度兼容，可直接续用。
        """
        fs, bpo = self.fs, self.bpo
        scale = self.a4 / 440.0
        fmax = min(self.fmax0 * scale, fs / 2.0 * 0.98)
        fmin = min(max(self.fmin0 * scale, 20.0), fmax / 2.0)
        n_bins = int(np.floor(bpo * np.log2(fmax / fmin))) + 1
        bin_freqs = fmin * 2.0 ** (np.arange(n_bins) / bpo)
        q = 1.0 / (2.0 ** (1.0 / bpo) - 1.0)         # 恒定 Q 值（1/3 半音间距 → Q≈50.4）
        # ---- 抽取域参数 ----
        d = self.DECIM
        fs_d = fs / d                                # 抽取后采样率（核就在这个域里算）
        # 最长窗（最低频 bin）不超过 1 秒环形缓冲；fmin 过低时最低频 bin 窗长被截断
        ideal_window = int(np.ceil(q * fs_d / fmin))
        window = min(int(np.ceil(q * fs / fmin)), fs)  # 每帧取样数（整秒，抽取在 compute 内做）
        window_d = max(1, window // d)               # 抽取后窗长
        # 预计算每 bin 的共轭核与幅值定标（长度已按抽取域缩短）
        kernels, gains = [], []
        for f in bin_freqs:
            n = min(window_d, int(np.ceil(q * fs_d / f)))
            w = np.hanning(n)
            kernels.append((w * np.exp(2j * np.pi * f * np.arange(n) / fs_d)).conj())
            gains.append(2.0 / w.sum())              # 满幅正弦 → 1.0
        # ---- 分组矩阵：核长按 2 的幂分桶，组内左侧补零、共用一个右对齐信号段 ----
        # 补零不改变点积值；整组一次 ZGEMV。逐个 np.dot 只有 ~1 亿复MAC/s，
        # ZGEMV ~20 亿复MAC/s——262 个核的点积从 ~9.6ms 降到 ~1ms。
        buckets = {}
        for k, c in enumerate(kernels):
            g = 1 << max(0, (len(c) - 1).bit_length())   # 核长向上取 2 的幂
            buckets.setdefault(g, []).append(k)
        groups = []                                    # [(bin 索引, 核矩阵, 增益)]
        for g, idxs in sorted(buckets.items()):
            width = max(len(kernels[k]) for k in idxs)   # 组宽 = 组内最大核长
            K = np.zeros((len(idxs), width), dtype=np.complex128)
            gns = np.empty(len(idxs))
            for row, k in enumerate(idxs):
                c = kernels[k]
                K[row, width - len(c):] = c            # 右对齐，左侧补零
                gns[row] = gains[k]
            groups.append((np.asarray(idxs), K, gns))
        # 一次性赋值（与 SSE 线程并发时至多一帧旧新混用，无害）
        self.bin_freqs = bin_freqs
        self.fs_d = fs_d
        self.window = window
        self.window_d = window_d
        self.window_clamped = ideal_window > window_d
        self._kernels, self._gain = kernels, gains
        self._groups = groups
        self.a_weight = a_weight_db(bin_freqs) if A_WEIGHTING else None

    def set_a4(self, a4):
        """切换音准参考并重建 CQT 栅格（bin 数不变，smoothed EMA 可续用）。"""
        if a4 != self.a4:
            self.a4 = a4
            self._build()

    def _lowpass_decimate(self, x):
        """FFT 砖壁低通（截止 fs_d/2）→ 按 DECIM 抽取：目标频段 ≤4186Hz 全保留"""
        n = len(x)
        if self._lp_len != n:
            fr = np.fft.rfftfreq(n, 1.0 / self.fs)
            self._lp_mask = fr <= self.fs_d / 2.0
            self._lp_len = n
        X = np.fft.rfft(x)
        X[~self._lp_mask] = 0
        return np.fft.irfft(X, n=n)[::self.DECIM]

    def compute(self, x):
        x = np.asarray(x, dtype=np.float64)
        xd = self._lowpass_decimate(x)   # 48000 → 12000 样本（12kHz）
        L = len(xd)
        mags = np.empty(len(self._kernels))
        for idxs, K, gains in self._groups:
            seg = xd[L - K.shape[1]:]                   # 组内公共右对齐段
            mags[idxs] = np.abs(K @ seg) * gains        # 整组一次 ZGEMV
        self.last_mags = mags               # ← 新增
        db = 20.0 * np.log10(mags + 1e-12)
        if self.a_weight is not None:
            db = db + self.a_weight                  # A 计权：显示随人耳响度
        b = np.clip((db - MIN_DB) / (MAX_DB - MIN_DB), 0, 1) * 255.0
        a = SM["alpha"]
        if a > 0 and self.smoothed is not None:
            b = a * self.smoothed + (1 - a) * b      # 与 smoothingTimeConstant 同型 EMA
        self.smoothed = b
        return b.astype(np.uint8)

class OnsetGate:
    """[deprecated] 钢琴击弦 onset 检测 + 逐格 AHDSR 门控（按音区 × 音级）。

    整条门控链路已弃用：前端 gate.grid 缓冲已移除，本类及 /set_gate_params、
    SSE 的 gate 字段保留仅为向后兼容，不再有前端消费。

    对每个 (音区, 音级) 单元格：
      1. 该格所有 bin 线性幅度均值 → dB
      2. 帧间正通量 flux = max(0, db - prev_db)
      3. 用最近 ~0.7s flux 中位数做自适应阈值
      4. flux > 阈值 且 > MIN_RISE_DB → 判定为击弦，启动 AHDSR 包络：
         A(0→1 斜坡) → H(峰值保持, 按音区) → D(衰减到 S) →
         S(持续, 直到能量跌破 note_off_db) → R(指数释放到 0)
      5. 输出 9×12 门增益，随 SSE 下发，前端乘到每格幅度上

    连续噪声/人声/弦乐渐强没有陡上升沿，通量低 → 门一直关，被抑制。
    """

    # 88 键音区（与前端 ZONE_DEFS 一致）
    ZONES_MIDI = (
        (21, 23), (24, 35), (36, 47), (48, 59), (60, 71),
        (72, 83), (84, 95), (96, 107), (108, 108),
    )

    def __init__(self, fs, bin_freqs, fps=FPS, a4=440.0):
        self.fs = fs
        self.fps = fps
        self.n_zones = len(self.ZONES_MIDI)
        self.n_pc = 12
        self.frame_dt = 1.0 / fps
        self.a4 = a4                                 # 音准参考（/set_a4 运行时可切）
        self.bin_freqs = np.asarray(bin_freqs, dtype=np.float64)
        self._build_bins()

        # 逐格状态
        self.prev_db = np.full((self.n_zones, self.n_pc), -120.0)
        H = int(round(0.7 * fps))          # ~0.7s flux 历史
        self.flux_hist = np.zeros((H, self.n_zones, self.n_pc))
        self.hist_pos = 0
        self.hist_count = 0
        # AHDSR 状态机（逐格）：0=off 1=attack 2=hold 3=decay 4=sustain 5=release
        self.env_stage = np.zeros((self.n_zones, self.n_pc), dtype=np.int8)
        self.env_level = np.zeros((self.n_zones, self.n_pc))
        self.env_t = np.zeros((self.n_zones, self.n_pc))

        # ---- 可调参数：见模块级 GATE_P（/set_gate_params 实时改，process 每帧读取）----

    def _build_bins(self):
        """按当前 a4 重建每格 bin 索引：每个 bin 归到"最近的音"（round），该音符同时决定行(zone)与列(pc)。

        与前端 ensurePitchClassBins / drawBinScatter 同一口径；音符正落在 bin 中心，
        于是每格拿到 {note-1/3, note, note+1/3} 三颗、关于音符对称。
        （原按 key_hz(lo) <= f <= key_hz(hi) 过滤，会把每八度 B 的上面两颗丢进 zone 间隙）
        """
        self.cell_bins = [[] for _ in range(self.n_zones * self.n_pc)]
        for i, f in enumerate(self.bin_freqs):
            midi = 69 + 12 * np.log2(max(f, 1e-6) / self.a4)
            note = int(round(midi))
            pc = note % 12
            for z, (lo, hi) in enumerate(self.ZONES_MIDI):
                if lo <= note <= hi:                     # 行 = 该音符所属音区
                    self.cell_bins[z * self.n_pc + pc].append(i)
                    break
        self.cell_bins = [np.asarray(b, dtype=np.int64) for b in self.cell_bins]

    def set_a4(self, a4, bin_freqs=None):
        """切换音准参考并重建 bin→音 映射（包络状态按格索引保留，无需清零）。

        bin_freqs：可选的新频率表（CQT 栅格随 a4 缩放后由 /set_a4 传入）；
        表或 a4 任一变化都重建映射。
        """
        rebuild = False
        if bin_freqs is not None:
            bin_freqs = np.asarray(bin_freqs, dtype=np.float64)
            if bin_freqs.shape != self.bin_freqs.shape or not np.array_equal(bin_freqs, self.bin_freqs):
                self.bin_freqs = bin_freqs
                rebuild = True
        if a4 != self.a4:
            self.a4 = a4
            rebuild = True
        if rebuild:
            self._build_bins()

    def process(self, mags_linear, dt):
        """mags_linear: (n_bins,) 线性幅度；返回 gate_gain (n_zones, n_pc) ∈ [0,1]"""
        P = GATE_P  # 每帧读最新参数（/set_gate_params 实时生效）
        cur_db = np.full((self.n_zones, self.n_pc), -120.0)
        for k, idxs in enumerate(self.cell_bins):
            if idxs.size:
                z, pc = divmod(k, self.n_pc)
                m = float(np.mean(mags_linear[idxs]))
                cur_db[z, pc] = 20.0 * np.log10(m + 1e-12)

        # 正通量
        flux = np.maximum(0.0, cur_db - self.prev_db)
        self.prev_db = P["prev_ema"] * self.prev_db + (1.0 - P["prev_ema"]) * cur_db

        # 写入历史
        self.flux_hist[self.hist_pos] = flux
        self.hist_pos = (self.hist_pos + 1) % self.flux_hist.shape[0]
        self.hist_count = min(self.hist_count + 1, self.flux_hist.shape[0])

        # 自适应阈值
        if self.hist_count >= 8:
            med = np.median(self.flux_hist[:self.hist_count], axis=0)
        else:
            med = np.zeros_like(flux)
        thr = med * P["thresh_mult"] + P["thresh_floor"]

        # onset 判定
        onset = (flux > thr) & (flux > P["min_rise_db"]) & (cur_db > P["min_abs_db"])

        # ---- AHDSR 包络状态机（逐格推进）----
        A, D, S = P["attack"], P["decay"], P["sustain"]
        hold = np.asarray(P["hold"], dtype=np.float64)   # (n_zones,)
        tau, off_db = P["release_tau"], P["note_off_db"]
        stage, lvl, t = self.env_stage, self.env_level, self.env_t

        # onset → 从 Attack 重启（连奏/踏板自然刷新整段包络）
        if onset.any():
            stage[onset] = 1
            t[onset] = 0.0

        # A：0→1 线性斜坡（从当前电平起，retrigger 不回落到 0）
        m = stage == 1
        if A > 0:
            t[m] += dt
            lvl[m] = np.minimum(1.0, lvl[m] + dt / A)
        else:
            lvl[m] = 1.0
        done = m & (lvl >= 1.0)
        stage[done] = 2
        t[done] = 0.0

        # H：峰值保持（按音区时长）
        m = stage == 2
        t[m] += dt
        done = m & (t >= hold[:, None])
        stage[done] = 3
        t[done] = 0.0

        # D：1→S 线性衰减
        m = stage == 3
        t[m] += dt
        if D > 0:
            lvl[m] = 1.0 + (S - 1.0) * np.clip(t[m] / D, 0.0, 1.0)
        else:
            lvl[m] = S
        done = m & (t >= D)
        stage[done] = 4
        t[done] = 0.0

        # S：持续段——能量跌破 note_off_db（衰减到底/松键）→ Release
        m = stage == 4
        done = m & (cur_db < off_db)
        stage[done] = 5
        t[done] = 0.0

        # R：指数衰减到 0
        m = stage == 5
        lvl[m] *= np.exp(-dt / tau)
        done = m & (lvl < 0.002)
        lvl[done] = 0.0
        stage[done] = 0

        return lvl


def sse_stream(cap, spec):
    interval = 1.0 / FPS
    stamps = deque()
    # [deprecated] 门控对象：整条门控链路已弃用，保留仅为向后兼容（前端已移除 gate.grid）
    gate = OnsetGate(cap.fs, spec.bin_freqs, a4=GATE_HOLDER["a4"]) if GATE_ENABLED else None
    GATE_HOLDER["obj"] = gate
    last_t = time.perf_counter()
    wave_step = max(1, cap.fs // 2000)   # 波形抽取步长：fs/2000 ≈ 2kHz 包络，波形显示足够
    while True:
        t0 = time.perf_counter()
        x = cap.latest(spec.window)
        t_c = time.perf_counter()
        b = spec.compute(x)
        cms_ms = (time.perf_counter() - t_c) * 1000.0    # 算谱耗时：分段延迟表的第一段
        now = time.perf_counter()
        dt = min(now - last_t, 0.1)     # 钳制：卡顿/切页时 dt 别爆
        last_t = now

        stamps.append(now)
        while stamps and now - stamps[0] > 1.0:
            stamps.popleft()

        payload = {
            "s": base64.b64encode(b.tobytes()).decode(),
            "kind": spec.kind,
            "fs": cap.fs,
            "fps": FPS,
            "rfps": len(stamps),
            "err": cap.err,
            # 产帧时刻（epoch ms）：页面管线分段计时的 ① 段起点（dsp-lab.html PIPE）。
            # 用 time.time() 而非 perf_counter —— 只有 epoch 时钟能和浏览器 Date.now() 对上。
            "t": round(time.time() * 1000),
            # 分析窗长（ms）：谱 = 过去这么长的音频的加权平均 —— 感知延迟的大头在这，
            # 不在 ①..⑥ 的数字段里。显示端把它并排摆出来，"端到端"才不会显得自欺。
            "wms": round(spec.window / cap.fs * 1000),
            "cms": round(cms_ms, 1),   # 算谱耗时（ms）：分段延迟明细表的第一段
        }

        # [deprecated] ---- 逐格 onset 门控（已弃用：前端已移除 gate.grid，本字段保留仅向后兼容）----
        if gate is not None:
            g = gate.process(spec.last_mags, dt)
            payload["gate"] = base64.b64encode(
                np.round(g * 255.0).astype(np.uint8).tobytes()).decode()

        # ---- 原始波形：峰保持抽取，**每帧只发增量段**（客户端按 wHz 自己拼环形缓冲）----
        # x 是最近 spec.window 个样本（整窗），真正新增的只有最右端 dt*fs 那一段。
        # 以前这里发的是整窗：30fps × 0.2s 窗 = 每秒把同一段音频重复写进环 6 次，
        # 环里于是留下多份重叠拷贝 —— 波形上同一声响会在写头与中间各冒一个峰。
        new_n = int(round(dt * cap.fs))
        n = min(new_n // wave_step, x.size // wave_step)
        if n > 0:
            seg = x[x.size - n * wave_step:].reshape(n, wave_step)
            peak = seg[np.arange(n), np.abs(seg).argmax(axis=1)].astype(np.float32)
            payload["w"] = base64.b64encode(peak.tobytes()).decode()
            payload["wHz"] = cap.fs / wave_step

        if spec.kind == "cqt":
            payload["freqs"] = spec.bin_freqs.tolist()
            payload["bpo"] = spec.bpo
        else:
            payload["binHz"] = (cap.fs / 2.0) / (FFT_SIZE // 2)

        yield f"data: {json.dumps(payload)}\n\n"
        dt_work = time.perf_counter() - t0
        if dt_work < interval:
            time.sleep(interval - dt_work)


@app.route("/")
def index():
    return send_from_directory(HERE, "index.html")


@app.route("/dsp-lab")
def dsp_lab():
    """Sound DSP 实验室页 （数据源与主面板同为 /stream）"""
    resp = send_from_directory(HERE, "dsp-lab.html")
    # 这一页在开发期改得很勤：不许缓存，否则改完刷新看到的还是旧 JS，
    # 排查问题时会被"上一版构建的日志"骗半天。
    resp.headers["Cache-Control"] = "no-store, must-revalidate"
    resp.headers["Pragma"] = "no-cache"
    return resp


# ---- 代码目录的静态下发：content/<子目录>/*.js ----
# DSP 处理核心的模块脚本（Processor / Compile / 各算子）、参数控件、数据面缓冲、面板视图、
# 图表渲染器都是"一个文件一个模块"，页面用 <script src> 逐个引入。
# 只放行 .js：这些是"代码目录"，别顺手把 content/ 下的用户数据一起带出去；
# send_from_directory 自带路径穿越防护（../ 一律 404）。
#
# 这些目录构成一张表（= 前端 Resources.js 里各 provider 声明的 srcDir 的服务端镜像）：
# 加一个代码目录，往这张表里加一行即可，路由由下面的工厂统一生成。
# 前端那侧的同一个表是 content/Resources.js 的 provider 注册表，两边靠目录名对齐。
SRC_DIRS = {
    "Functions": os.path.join(HERE, "content", "Functions"),
    "My Functions": os.path.join(HERE, "content", "My Functions"),
    "UIControls": os.path.join(HERE, "content", "UIControls"),
    "Buffers": os.path.join(HERE, "content", "Buffers"),
    "Views": os.path.join(HERE, "content", "Views"),
    "Renderers": os.path.join(HERE, "content", "Renderers"),
}
# 算子来源目录：出厂的 Functions/ + 用户自己的 My Functions/。两者都参与 all.js 合并。
FUNC_DIRS = (SRC_DIRS["Functions"], SRC_DIRS["My Functions"])
FUNC_DIR = SRC_DIRS["Functions"]
UIC_DIR = SRC_DIRS["UIControls"]
BUF_DIR = SRC_DIRS["Buffers"]
VIEW_SRC_DIR = SRC_DIRS["Views"]
RDR_DIR = SRC_DIRS["Renderers"]


def _make_src_viewer(subdir, dirpath):
    """一条代码目录路由的闭包：/content/<子目录>/<name>.js → 只读那份 .js。"""

    def serve(name):
        # 两道闸门分工：SRC_DIRS 决定"从哪个目录下发"，扩展名注册表的 srcDir 决定"什么算代码"。
        # 只放行注册表里 srcDir 的扩展名（今天就是 .js）—— 别顺手改成"content/ 下的都放行"，
        # 那等于把用户的 .json/.sad 也当脚本端出去。放宽别的类型请走 /api/raw（它只给纯文本）。
        t = ext_type(name)
        if not t or not t.get("srcDir"):
            return jsonify({"ok": False, "error": "only code files are served here"}), 404
        resp = send_from_directory(dirpath, name, mimetype="text/javascript")
        resp.headers["Cache-Control"] = "no-cache"      # 改完刷新生效，别被浏览器缓存骗
        return resp

    serve.__name__ = f"src_{subdir.lower()}"
    return serve


for _sub, _dir in SRC_DIRS.items():
    # 端点名不能带空格（目录名里有），把分隔符换成下划线
    app.add_url_rule(f"/content/{_sub}/<path:name>",
                     "src_" + _sub.lower().replace(" ", "_"),
                     _make_src_viewer(_sub, _dir))


# 算子模块自动合并：把**两个**算子目录（出厂 content/Functions/ + 用户 content/My Functions/）
# 下的 .js 按名序拼成单个文件 —— 自己写的算子落盘 + 刷新页面即注册，
# 不需要往 dsp-lab.html 的 <script> 清单里加条目。
# 载入顺序：Functions 在前、My Functions 在后 —— 用户算子**后注册**，所以同名 id 会覆盖出厂那份。
# 这是有意的（"改出厂行为"就该在自己目录里覆盖），但要知道它会静默生效，别当 bug 查。
# 排除：_ 开头（_smoke/_equiv 等载入即跑断言的内部件）、Processor/Compile（运行时核心，
# 顺序敏感，由页面显式先载）。
RUNTIME_CORE = ("Processor.js", "Compile.js")


def _bundle_operator_files():
    """按载入顺序产出 (目录名, [文件名…])：出厂算子目录 + 用户算子目录。目录不存在就跳过。"""
    for dirpath in FUNC_DIRS:
        try:
            names = sorted(n for n in os.listdir(dirpath)
                           if n.endswith(".js") and not n.startswith("_")
                           and n not in RUNTIME_CORE)
        except OSError:
            names = []
        if names:
            yield os.path.basename(dirpath), names


@app.route("/content/Functions/all.js")
def func_bundle():
    groups = list(_bundle_operator_files())
    header = "、".join(f"{d}: {', '.join(ns)}" for d, ns in groups) or "（两个目录都没有算子）"
    parts = ["// 自动合并生成（server.py func_bundle）：" + header, "globalThis.DSP_SRC_FILE='';"]
    for _dir, names in groups:
        dirpath = os.path.join(HERE, "content", _dir)
        for n in names:
            try:
                with open(os.path.join(dirpath, n), "r", encoding="utf-8") as f:
                    # 每个文件前设一次 DSP_SRC_FILE：registerFunction 把它记进模块元数据，
                    # 前端的元数据视图/虚拟树靠它把"算子 → 它住在哪个 .js"对上号。
                    # **只给文件名、不含目录**：Resources.childrenOf 是按 provider 声明的 srcDir
                    # 切前缀后再比对的，两个目录里同名文件因此不会互相串。
                    parts.append(f"// ==== {_dir}/{n} ====\nglobalThis.DSP_SRC_FILE='{n}';\n" + f.read().strip())
            except OSError:
                continue
    resp = Response("\n\n".join(parts), mimetype="text/javascript")
    resp.headers["Cache-Control"] = "no-cache"      # 合并结果不缓存：改算子/增删文件刷新即生效
    return resp


# content/ 根下的独立模块（不进任何代码子目录）：资源注册表本身。
# 走白名单而不是"content/*.js 全放行" —— content/ 下还有 .hidden、用户的 .json，
# 这里只开列出来的这几份代码。
ROOT_MODULES = {"Resources.js"}


@app.route("/content/<name>")
def root_module(name):
    if name not in ROOT_MODULES:
        return jsonify({"ok": False, "error": "not a public root module"}), 404
    resp = send_from_directory(CONTENT_DIR, name, mimetype="text/javascript")
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.route("/stream")
def stream():
    return Response(sse_stream(CAP, SPEC),
                    mimetype="text/event-stream",
                    headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ---- Sound DSP 实验室页的视图状态存档：一张 JSON 落在 content/ViewState/ 里 ----
# 这张存档**只管视图**：开着哪些标签 / 展开哪些目录 / 暂停与快照 / 输入源 / 渲染方式。
# 一条 DSP 的内容不在这里 —— 它的身份与链都在 content/My Modules/<id>.json，那个文件是唯一真相。
# （早期版本这张 JSON 还存一份 charts，等于每条链有两个文件、两个真相；页面启动时反正会用
#   文件覆盖它，留着只是给 git 多一份噪音。现在读写两侧都只认 view。）
# 落盘用"先写临时文件再改名"的原子替换：写到一半断电不会留下半个坏 JSON。
DOC_PATH = os.path.join(HERE, "content", "$appState.json")
DOC_V = 1


def _viewState_view_only(viewState):
    """把任意一份存档收敛成 {v, view}：charts 一律丢掉（内容在 content/My Modules/ 下）。

    老存档（带 charts）也走这里，所以升级后第一次写盘就自动瘦身，不用手工清理。
    """
    view = viewState.get("view") if isinstance(viewState, dict) else None
    return {"v": DOC_V, "view": view if isinstance(view, dict) else {}}


# ---------- 数据源元数据：流水线里有哪些原始数据、在哪个接口、什么格式 ----------
# 页面据此展示"数据源清单"，并与客户端的 Buffers 注册表对账（id 缺失即报）。
#
# **轴词表以本表为准**：字段与客户端的缓冲契约逐字对齐 —— dims 是命名轴
# （name/size/unit），axis = 帧内轴名，variadic = 帧长是否随源变，role = 能否当链输入。
# 三边（这里 /api/sources、Buffers.registerBuffer、值的 ax）说同一套话，
# 不再出现"服务端叫 pitch、客户端叫 ch"这种对不上的情况。
def _sources_meta():
    t_dim = {"name": "t", "unit": "帧"}
    ch_dim = {"name": "ch", "size": 12, "unit": "音名"}
    spec_dim = {"name": "bin", "unit": "Hz", "axis": "freqs"}
    if SPEC is not None:
        spec_dim["size"] = int(len(SPEC.bin_freqs))      # bin 数随 CQT/FFT 模式变化
    return {"sources": [
        {
            "id": "spec.level", "label": "频谱(dB)",
            "iface": "/stream#s", "fmt": "table", "dtype": "u8",
            # 线上是 bin 级 u8，按音级折叠后才成为这条 12 行缓冲；bin 轴见 note 与 spec_dim
            "dims": [dict(ch_dim), dict(t_dim)],
            "rate": FPS, "axis": "ch", "variadic": False, "role": "input", "status": "live",
            "note": "每帧 FFT → dBFS → 0..255（可 A 计权 + EMA 平滑）；Hz 轴走 payload.freqs(CQT) / binHz(FFT)。DSP 实验室按音级折叠（pcBins 内 u8 均值/255）当链输入",
        },
        {
            "id": "spec.raw", "label": "原始频谱（未折叠）",
            "iface": "/stream#s", "fmt": "table", "dtype": "u8",
            "dims": [dict(spec_dim), dict(t_dim)],
            "rate": FPS, "axis": "bin", "variadic": True, "role": "input", "status": "live",
            "note": "bin 级原始频谱（未折叠），供 chroma-proj 算子按任意口径聚合（mean/max 每图自选）；实验室 ring 通道上限 = FFT bin 数",
        },
        {
            # [deprecated] 门控包络(AHDSR)：前端已移除 gate.grid 缓冲，本条目保留仅向后兼容
            "id": "gate.grid", "label": "门控包络(AHDSR) [deprecated]",
            "iface": "/stream#gate", "fmt": "table", "dtype": "u8",
            "dims": [{"name": "zone", "size": 9, "unit": "音区"}, dict(ch_dim), dict(t_dim)],
            "rate": FPS, "axis": "ch", "variadic": False, "role": "aux",
            "status": "deprecated",
            "note": "已弃用：逐格 onset 门控，9 音区 × 12 音级，行主序 z*12+pc；前端 gate.grid 已移除，不再有消费端。--no-gate 时本就不下发",
        },
        {
            "id": "sfm.flatness", "label": "SFM 平坦度（客户端合成）",
            "iface": "client:updateBuffers", "fmt": "table", "dtype": "f32",
            "dims": [dict(ch_dim), dict(t_dim)],
            "rate": FPS, "axis": "ch", "variadic": False, "role": "input", "status": "live",
            "note": "由 spec.level 按音级分拣 + 平坦窗滑窗合成（写入时冻结）；当前链的输入就是它",
        },
        {
            "id": "wave.trace", "label": "原始波形（峰保持抽取）",
            "iface": "/stream#w", "fmt": "series", "dtype": "f32",
            "dims": [{"name": "sample", "unit": "点"}],
            "rate": round((globals().get("CAP").fs if globals().get("CAP") else 48000) / max(1, (globals().get("CAP").fs if globals().get("CAP") else 48000) // 2000)),
            # 自管环（没有列缓冲），role=aux：单通道喂不进 12 通道的链
            "axis": "sample", "variadic": True, "role": "aux", "status": "live",
            "note": "每帧随流下发峰保持抽取段（fs/2000 ≈ 2kHz，f32 有符号峰，客户端自己拼环形缓冲）；单通道，暂不能当链输入，供波形显示用",
        },
    ]}


@app.route("/api/sources")
def api_sources():
    return jsonify(_sources_meta())


# ---- 设备：系统里有哪些音频输入，采集会话当前绑的是哪一个 ----
# 这一层以前只有一个命令行开关 `--device`（手敲索引），前端完全看不见 —— 设备对用户是个魔法数字。
# 现在它是一等角色：可枚举（Devices 目录视图）、可寻址（index）、可热切换（/api/capture）。
# 刻意**不把设备落成文件**：硬件会插拔，落一份就是留一份会过期的快照。
def _devices():
    """列出所有能采音的输入设备（sounddevice）。驱动拿不到就返回 ok:false + 原因，不抛。"""
    try:
        import sounddevice as sd
        apis = sd.query_hostapis()
        raw = sd.query_devices()
        # 默认输入的"真身"：default.device[1] 是裸索引，可能指向没有输入声道的设备
        #（本机就指向 MME #3），那种设备根本进不了下面的输入清单 → default 全 false，
        # 页面的 ● 兜底标记失效。query_devices(kind='input') 给的是真有输入的那台。
        try:
            default_in = int(sd.query_devices(kind="input")["index"])
        except Exception:
            default_in = sd.default.device[1]
    except Exception as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}", "devices": []}
    out = []
    for i, d in enumerate(raw):
        if int(d.get("max_input_channels") or 0) <= 0:
            continue                       # 只列能采音的；输出设备不在这个视图里
        hi = int(d.get("hostapi") or 0)
        api = apis[hi] if 0 <= hi < len(apis) else None
        out.append({
            "index": i,
            "name": str(d.get("name") or f"设备 {i}"),
            "hostapi": str(api.get("name")) if api else "",
            "maxIn": int(d.get("max_input_channels") or 0),
            "defaultRate": float(d.get("default_samplerate") or 0),
            "default": i == default_in,
        })
    cap = globals().get("CAP")
    return {"ok": True, "devices": out, "err": getattr(cap, "err", ""), **_source_state(cap)}


def _source_state(cap):
    """当前源的现状（谁在吐数据、什么采样率、多少增益）。

    刻意**不含**"启用的是哪份配置名"：那属于配置（content/Captures / content/Decoders），
    而同一个源可以由一次性的 /api/capture 请求临时换上来，没有对应的配置名。
    页面若自己猜一个名字当真相，用户会以为配置起了作用，其实只是碰巧设成了同一个值。
    """
    src = getattr(cap, "src", None)
    tone = getattr(cap, "tone", None)
    return {
        # kind 三选一：**服务端判一次**，前端拿它决定高亮/文案，不要自己再判一遍
        # file/tone/current 谁有值 —— 同一个状态的三种写法，两边各判一次迟早不一致。
        "kind": "file" if src is not None else ("tone" if tone is not None else "device"),
        "current": getattr(cap, "device", None),
        "tone": tone,
        "file": getattr(src, "path", None),
        "fileSrcRate": getattr(src, "src_fs", None) or None,
        "gain": getattr(cap, "gain", 1.0),
        "fs": getattr(cap, "fs", None),
    }


def _source_label(st):
    """源的现状 → 一句话（人话）。三选一互斥，与 Capture.apply 的三种源一一对应。"""
    if st.get("tone") is not None:
        return "内置测试音 %g Hz（不经硬件）" % float(st["tone"])
    if st.get("file"):
        return "文件：%s%s" % (os.path.basename(st["file"]),
                              ("（源 %g Hz，已重采样到 %g Hz）" % (st["fileSrcRate"], st["fs"]))
                              if st.get("fileSrcRate") and st.get("fs") and st["fileSrcRate"] != st["fs"] else "")
    if st.get("current") is None:
        return "系统默认输入设备"
    return "设备 #%d" % st["current"]


# ---- 多流：电平监视（LevelsMonitor）----
# 主采集 CAP 一次只绑一个源（见 Capture.apply 的"就地换源"设计）；设备表要"每行一个实时
# 分贝"，就得**并行**开多条输入流。这里的定位是轻量旁路：每台输入设备一条 InputStream，
# 回调里只算 RMS/峰值，不进环形缓冲、不进 FFT —— 不与主链路抢 DSP 的活，一个设备几十
# 次/秒的 dot 也便宜。
#
# 生命周期挂在订阅者上：第一个 SSE 订阅者到来才开流（WASAPI 共享模式下多流并开通常
# 没问题；个别独占/蓝牙设备打不开就记 err，页面上那格显示 —，不影响别的设备）；
# 最后一个订阅者走后再过 IDLE_CLOSE_S 秒自动全收摊 —— 页面刷新别把流打了又开。
# 设备集合在**开流那一刻**枚举定死，运行中插拔要等收摊再订阅才会重新枚举
# （页面「重新枚举」刷新的是设备清单，电平流按现有集合继续跑，这是刻意的保守）。
class LevelsMonitor:
    PUBLISH_HZ = 10          # 广播频率：表格数字 10Hz 刷新足够，再高只是烧 CPU
    IDLE_CLOSE_S = 8.0       # 最后一个订阅者走后，再过这么多秒才收摊

    def __init__(self):
        self.lock = threading.Lock()
        self.subs = []            # queue.Queue 列表（每个 SSE 订阅者一条）
        self.streams = {}         # index → InputStream
        self.acc = {}             # index → [sumsq, frames, peak]（发布后清零）
        self.errs = {}            # index → 打开失败原因（有 err 的设备不出电平）
        self.thread = None
        self.last_sub_t = 0.0
        self.last_snap = {"ok": True, "devices": []}

    def _open_all(self):
        try:
            import sounddevice as sd
            devs = _devices().get("devices", [])
        except Exception as e:
            self.errs[-1] = f"{type(e).__name__}: {e}"   # 连枚举都失败：全局错误记在 -1 号上
            return
        for d in devs:
            idx = d["index"]
            self.errs.pop(idx, None)
            try:
                s = sd.InputStream(
                    samplerate=int(d.get("defaultRate") or 48000), channels=1,
                    dtype="float32", blocksize=1024, device=idx, callback=self._mk_cb(idx))
                s.start()
                self.streams[idx] = s
                self.acc[idx] = [0.0, 0, 0.0]
            except Exception as e:
                self.errs[idx] = f"{type(e).__name__}: {e}"

    def _mk_cb(self, idx):
        def cb(indata, frames, time_info, status):
            x = indata[:, 0]
            try:
                s = float(np.dot(x, x))
                pk = float(np.max(np.abs(x))) if frames else 0.0
            except Exception:
                return                      # 回调里抛错会拖垮整条 PortAudio 线程，宁可丢一帧
            with self.lock:
                a = self.acc.get(idx)
                if a is not None:
                    a[0] += s
                    a[1] += frames
                    if pk > a[2]:
                        a[2] = pk
        return cb

    def _close_all(self):
        with self.lock:
            streams, self.streams = self.streams, {}
            self.acc = {}
        for s in streams.values():
            try:
                s.stop()
                s.close()
            except Exception:
                pass

    def subscribe(self):
        q = queue.Queue(maxsize=4)
        with self.lock:
            self.subs.append(q)
            self.last_sub_t = time.time()
            need_start = (self.thread is None)
        if need_start:
            self._open_all()
            th = threading.Thread(target=self._run, daemon=True, name="levels-monitor")
            with self.lock:
                self.thread = th
            th.start()
        return q

    def unsubscribe(self, q):
        with self.lock:
            if q in self.subs:
                self.subs.remove(q)
            self.last_sub_t = time.time()

    def _run(self):
        interval = 1.0 / self.PUBLISH_HZ
        while True:
            time.sleep(interval)
            with self.lock:
                alive = bool(self.subs)
                idle = (time.time() - self.last_sub_t) > self.IDLE_CLOSE_S
            if not alive:
                if idle:
                    self._close_all()
                    with self.lock:
                        self.thread = None
                    return
                continue
            snap = {"ok": True, "t": round(time.time() * 1000), "devices": []}   # t = 快照出生时刻（LevelBar 显示数据龄）
            with self.lock:
                # 打不开的设备也要在快照里占一行（db=null + err）：缺席 = 页面上那格
                # 永远停在"还没有数据"，用户不知道是没声还是流没起来。
                for idx in sorted(set(self.acc) | set(self.errs)):
                    if idx < 0:
                        continue                  # -1 = 全局枚举失败的哨兵，不当设备号发
                    a = self.acc.get(idx)
                    if a is not None and a[1] > 0:
                        db = float(20.0 * np.log10(np.sqrt(a[0] / a[1]) + 1e-12))
                        pdb = float(20.0 * np.log10(a[2] + 1e-12))
                    else:
                        db = pdb = None
                    snap["devices"].append({
                        "index": idx,
                        "db": None if db is None else round(db, 1),
                        "peakDb": None if pdb is None else round(pdb, 1),
                        "err": self.errs.get(idx, ""),
                    })
                    if a is not None:
                        a[0] = 0.0
                        a[1] = 0
                        a[2] = 0.0
                self.last_snap = snap
                subs = list(self.subs)
            for q in subs:
                try:
                    q.put_nowait(snap)
                except queue.Full:
                    pass            # 订阅端卡住就丢帧：电平是实时量，堆积没有意义


LEVELS = LevelsMonitor()


def _keepalive_sse(queue_get):
    """SSE 生成器骨架：取不到帧就发一行注释当心跳，让代理/浏览器别把空闲连接掐了。"""
    while True:
        try:
            snap = queue_get()
        except queue.Empty:
            yield ": keepalive\n\n"
            continue
        yield f"data: {json.dumps(snap)}\n\n"


# ---- 采集配置（content/Captures/*.cap）：一份可命名、可版本管理的「这样采」 ----
# 里面只放**采信配置**，不放运行时状态：当前绑着哪个设备是进程内唯一对象 CAP 的事，
# 落成文件就等于留一份会过期的快照（插拔一下就骗人了）。所以 config 描述意图，CAP 描述现状。
CAP_DIR = os.path.join(HERE, "content", "Captures")   # 同 SRC_DIRS 的拼法：HERE 在文件头，CONTENT_DIR 还没定义
CAP_PREFIX = "content/Captures/"
DEC_DIR = os.path.join(HERE, "content", "Decoders")
CAP_NAME_RE = re.compile(r"^[A-Za-z0-9_-]+$")
GAIN_MIN, GAIN_MAX = 1e-6, 1e4
# 可启用的源目录白名单。**目录名 = 扩展名**（Captures/.cap、Decoders/.dec），
# 这样一张 EXT_TYPES 表就管住了"认哪种源"，这里只管"允许从哪个目录加载"。
SOURCE_DIRS = {"Captures": (CAP_DIR, ".cap"), "Decoders": (DEC_DIR, ".dec")}


def _cap_source(device):
    """device 字段 → (设备索引或None, 源描述或None, 错误串)。

    注意 tone:<Hz> 落在**src 位**而不是 device 位 —— Capture.apply 就是这么分工的：
    device 位只认"哪块硬件"，测试音和文件源都不是硬件。
    （早先两者混在一处时，.cap 里写 tone 会走到"按名字开设备"的分支上，报一个莫名其妙的错。）
    """
    if device is None or (isinstance(device, str) and device.strip().lower() in ("", "default")):
        return None, None, ""                               # 系统默认输入
    if isinstance(device, bool):
        return None, None, "device 不能是布尔"
    if isinstance(device, int):
        return (device, None, "") if device >= 0 else (None, None, "device 索引不能是负数")
    if isinstance(device, str):
        s = device.strip()
        if s.lower().startswith("tone:"):
            try:
                hz = float(s[5:]) if s[5:].strip() else 440.0
            except ValueError:
                return None, None, f"tone: 后面要跟一个频率数字（收到 {s[5:]!r}）"
            if not (0 < hz < 40000):
                return None, None, "测试音频率要在 0–40000 Hz 之间"
            return None, "tone:%g" % hz, ""
    return None, None, 'device 只能是 整数索引 / "default" / "tone:<Hz>"'


def _dec_file(path, basedir):
    """把 .dec 里的 file 字段认成一个真实可读的 WAV 绝对路径。相对路径按 .dec 自己所在目录解。"""
    if not isinstance(path, str) or not path.strip():
        return None, 'file 要写音频文件路径（相对路径按这份 .dec 所在目录解）'
    full = path.strip() if os.path.isabs(path) else os.path.join(basedir, path.strip())
    full = os.path.realpath(full)
    if not full.lower().endswith(".wav"):
        return None, "暂只支持 .wav（mp3/flac 需要 soundfile/librosa，见 $schema.json）"
    # 路径白名单：必须在工程目录内。与 /api/item 同一口径 —— 别让一份配置把服务端的文件读出去。
    if not full.startswith(os.path.realpath(HERE) + os.sep):
        return None, "音频路径必须在工程目录内"
    if not os.path.isfile(full):
        return None, f"找不到音频文件：{os.path.relpath(full, HERE)}"
    return full, ""


def _source_of(cfg, ext, basedir):
    """一份源配置（.cap / .dec）→ (device, src, gain, 错误串)。

    三种源归约成一次"换源"动作，所以解析也只留一个入口：
      设备源  → device=索引/None，src=None
      测试音源 → src="tone:<Hz>"
      文件源  → src=FileSource（解码器）
    """
    if not isinstance(cfg, dict):
        return None, None, None, "配置必须是一个 JSON 对象"
    gain = cfg.get("gain", 1.0)
    if isinstance(gain, bool) or not isinstance(gain, (int, float)):
        return None, None, None, "gain 必须是数字（线性倍数）"
    gain = float(gain)
    if not (GAIN_MIN <= gain <= GAIN_MAX):
        return None, None, None, f"gain 要在 {GAIN_MIN:g}–{GAIN_MAX:g} 之间（收到 {gain:g}）"

    if ext == ".dec":
        full, err = _dec_file(cfg.get("file"), basedir)
        if err:
            return None, None, None, err
        loop = cfg.get("loop", True)
        if not isinstance(loop, bool):
            return None, None, None, "loop 要么给 true 要么给 false"
        return None, FileSource(full, globals().get("CAP").fs if globals().get("CAP") else 48000, loop), gain, ""
    dev, src, err = _cap_source(cfg.get("device"))
    return dev, src, gain, err


@app.route("/api/source/load", methods=["POST"])
def api_source_load():
    """把一份源配置应用到**正在跑的**采集会话上：body { name, dir? }。

    dir = "Captures"（默认）或 "Decoders"；白名单写死在 SOURCE_DIRS，加新源类型改那一处。
    与 /api/capture 走的是同一条路径（CAP.apply），区别只是参数从哪来：
    一个是这次请求里现给的，一个是落盘那份可命名、可复用的配置。
    应用的是同一个对象 → /stream 上已经在跑的 SSE 下一帧就跟着换源，页面不用刷新。
    """
    cap = globals().get("CAP")
    if cap is None:
        return jsonify({"error": "采集会话还没起来"}), 503
    body = request.get_json(silent=True)
    if not isinstance(body, dict) or not isinstance(body.get("name"), str) or not body["name"].strip():
        return jsonify({"error": '请求体必须是 {"name": "<配置名>", "dir": "Captures"|"Decoders"}'}), 400
    dirname = body.get("dir") or "Captures"
    if dirname not in SOURCE_DIRS:
        return jsonify({"error": f"dir 只能是 {' / '.join(SOURCE_DIRS)}"}), 400
    src_dir, ext = SOURCE_DIRS[dirname]

    name = body["name"].strip().replace("\\", "/")
    name = name[:-len(ext)] if name.lower().endswith(ext) else name
    name = name.rsplit("/", 1)[-1]
    if "/" in name or not CAP_NAME_RE.match(name):
        return jsonify({"error": "名字不合法（只能是字母/数字/下划线/短横线）"}), 400
    p = os.path.join(src_dir, name + ext)
    if os.path.dirname(os.path.abspath(p)) != os.path.abspath(src_dir):
        return jsonify({"error": "路径越界"}), 400
    try:
        with open(p, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    except FileNotFoundError:
        return jsonify({"error": f"{dirname} 下没有 {name}{ext}"}), 404
    except (OSError, json.JSONDecodeError) as e:
        return jsonify({"error": f"读不了 {name}{ext}：{e}"}), 400
    dev, src, gain, err = _source_of(cfg, ext, src_dir)
    if err:
        return jsonify({"error": f"{name}{ext}：{err}"}), 400
    try:
        ok, err = cap.apply(dev, gain, src)
    except Exception as e:
        return jsonify({"error": f"应用失败：{e}"}), 500
    if not ok:
        return jsonify({"error": err or "应用失败"}), 400
    return jsonify({"ok": True, "dir": dirname, "name": name,
                    "label": _source_label(_source_state(cap)), **_source_state(cap)})


@app.route("/api/devices")
def api_devices():
    """系统音频输入设备清单 + 当前采集绑定（目录 content/Devices/ 的 devicelistview 消费它）。"""
    return jsonify(_devices())


@app.route("/api/levels/stream")
def api_levels_stream():
    """多设备实时电平（SSE）：每台输入设备一条监视流，10Hz 广播 {index, db, peakDb, err}。

    第一个订阅者到来才开流，最后一个走后延迟收摊（见 LevelsMonitor）——
    没人看的电平不值得占着 N 条设备流。
    """
    q = LEVELS.subscribe()

    def gen():
        try:
            yield from _keepalive_sse(lambda: q.get(timeout=1.5))
        finally:
            LEVELS.unsubscribe(q)

    return Response(gen(), mimetype="text/event-stream",
                    headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.route("/api/levels")
def api_levels():
    """电平快照（一次性）：最近一次广播的那份。监视器没在跑就只回空表 —— 想要实时请订阅 stream。"""
    return jsonify(LEVELS.last_snap)


@app.route("/api/capture", methods=["POST"])
def api_capture():
    """把采集会话换到另一个设备：body { device: <索引> | null }（null = 系统默认）。

    服务端就地换掉 Capture 底下的流、CAP 对象不变 → /stream 上已经在跑的 SSE 下一帧就跟着换源，
    页面上所有图继续滚，不用刷新。
    """
    cap = globals().get("CAP")
    if cap is None:
        return jsonify({"error": "采集会话还没起来"}), 503
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": '请求体是对象：{"device": …} 或 {"file": …}'}), 400
    # 两条路：要么点一个设备（device / tone），要么点一个音频文件（file）。
    # 口径与 .cap / .dec 完全一致 —— 落盘的配置和这次现给的参数走的是同一套解析。
    src = None
    dev = None
    if "file" in body and body.get("file") is not None:
        full, err = _dec_file(body.get("file"), HERE)
        if err:
            return jsonify({"error": err}), 400
        loop = body.get("loop", True)
        if not isinstance(loop, bool):
            return jsonify({"error": "loop 要么给 true 要么给 false"}), 400
        src = FileSource(full, cap.fs, loop)
    elif "device" in body:
        dev, src, err = _cap_source(body.get("device"))
        if err:
            return jsonify({"error": err}), 400
    else:
        return jsonify({"error": '得给 device 或 file 其中之一（null 表示系统默认）'}), 400
    gain = body.get("gain")
    if gain is not None and (isinstance(gain, bool) or not isinstance(gain, (int, float))
                             or not (GAIN_MIN <= float(gain) <= GAIN_MAX)):
        return jsonify({"error": f"gain 要是 {GAIN_MIN:g}–{GAIN_MAX:g} 之间的数字"}), 400
    try:
        ok, err = cap.apply(dev, float(gain) if gain is not None else None, src)
    except Exception as e:
        return jsonify({"error": f"切换失败：{e}"}), 500
    if not ok:
        return jsonify({"error": err or "切换失败"}), 400
    st = _source_state(cap)
    return jsonify({"ok": True, "label": _source_label(st), **st})


@app.route("/api/viewstate", methods=["GET"])
def api_viewState_get():
    """读视图状态存档。不存在返回 exists:false（前端退回出厂配置），损坏则返回 500 而不是空文档。

    只回 view：内容真相全在 content/My Modules/*.json（见 _viewState_view_only）。
    老存档里的 charts 一并丢掉 —— 页面启动时本来就会用文件覆盖它，留在存档里只是第二份真相。
    """
    try:
        with open(DOC_PATH, "r", encoding="utf-8") as f:
            raw = f.read()
    except FileNotFoundError:
        return jsonify({"exists": False})
    try:
        viewState = json.loads(raw)
    except json.JSONDecodeError as e:
        return jsonify({"error": f"{DOC_PATH} 不是合法 JSON：{e}"}), 500
    if not isinstance(viewState, dict):
        return jsonify({"error": f"{DOC_PATH} 不是合法 JSON 对象"}), 500
    return jsonify({"exists": True, "viewState": _viewState_view_only(viewState), "path": DOC_PATH})


@app.route("/api/viewstate", methods=["POST"])
def api_viewState_post():
    """整份覆盖写回（内容只有视图状态这一块）。前端已做清洗，这里只兜住非法体与超大体积。

    请求体是 {view:{…}}：没有 charts 字段 —— 一条 DSP 的身份与内容由 content/My Modules/<id>.json
    自己负责，这条存档只管"上次看到哪儿了"。
    """
    body = request.get_json(silent=True)
    if not isinstance(body, dict) or not isinstance(body.get("view"), dict):
        return jsonify({"error": "请求体必须是 {view:{...}}"}), 400
    tmp = DOC_PATH + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(_viewState_view_only(body), f, ensure_ascii=False, indent=2)
        os.replace(tmp, DOC_PATH)     # 同目录改名是原子的：读到的要么是旧的完整文档，要么是新的完整文档
    except OSError as e:
        try:
            os.remove(tmp)
        except OSError:
            pass
        return jsonify({"error": f"写入失败：{e}"}), 500
    return jsonify({"ok": True, "path": DOC_PATH})


# ---- 内容根：content/ 下的全部 DSP 文件与视图状态 ----
#   content/Modules/  出厂预设，只读（要改由前端「从模板新建」克隆成自己的图）
#   content/My Modules/    我的模块，可读写（新建 / 改名 / 改链 / 删除）
#   content/Snapshots/  画布快照 PNG（暂停时落盘，恢复播放时删掉）
#   content/ViewState/$$appState.json（页面文档：图表 + 视图状态）
# 前端左栏的树直接扫 content/ 生成（/api/tree），只列 .json；目录结构即磁盘结构。
CONTENT_DIR = os.path.join(HERE, "content")
CONTENT_PREFIX = "content/"
TPL_DIR = os.path.join(CONTENT_DIR, "Modules")
TPL_PREFIX = "content/Modules/"
DSP_DIR = os.path.join(CONTENT_DIR, "My Modules")
DSP_PREFIX = "content/My Modules/"
# 未存盘副本的暂存区（写时复制）：改动先落这里，显式「保存」才提升成 My Modules/ 里的正式文件。
# 与 $appState.json 同一档——都是"状态"不是"内容"，所以 content/.hidden 里整目录藏掉，不进左栏树。
UNSAVED_DIR = os.path.join(CONTENT_DIR, "Unsaved")
UNSAVED_PREFIX = "content/Unsaved/"
SHOT_DIR = os.path.join(CONTENT_DIR, "Snapshots")
SHOT_PREFIX = "content/Snapshots/"
CMPV_DIR = os.path.join(CONTENT_DIR, "Compares")
CMPV_PREFIX = "content/Compares/"
# ---- 扩展名注册表：一张表说清"什么文件进树 / 是什么类型 / 点开用什么视图 / 服务端怎么读它" ----
# 这是 content/ 文件语义的**唯一真相**：树扫描、条目读取、访问闸门、视图派发全查这张表。
# 加一种新资源 = 加一行，不用再去别处补 if / endswith（过去散落在 ITEM_EXTS / _dir_item /
# _content_tree / VIEW_NAMES / Resources.viewFor / viewerOf 等七八处）。
#
#   两层职责必须分清（这里最容易混）：
#   · 本表管**文件**的默认语义，按扩展名认，无状态；
#   · 目录没有扩展名，EXT_TYPES 管不到 —— 它由父目录 .dirlist 里的 "dir: <viewtype>" 声明管。
# 同一个 .json 在 content/Modules/ 是"出厂预设"、在 content/My Modules/ 是"我的链"，
# 纯扩展名表达不了这个差别，所以表里的 kind 只是**默认值**，目录可以覆盖它。
#
#   kind    语义类型：条目分支（targets/stages）、文件索引、前端图标与 isDspFile 判定都按它
#   view    打开单个文件用哪个面板；留空或前端没注册 → 退化成 srcview 文本渲染（打得开，看得见）
#   parse   服务端怎么读：json = 解析成条目进 /api/tree；text = 原样读（.js 与纯文本资源）
#   inTree  是否作为节点出现在 /api/tree（快照 PNG 这类产物不进树，只走 /api/shots）
#   srcDir  是否属于"代码目录"成员（走 SRC_DIRS 静态下发，而不是 /api/item）
#           —— srcDir 与 inTree 是两道**独立**闸门：inTree 管"树里显不显示"，
#              srcDir 管"允许从哪个目录当代码下发"。别合成一个，否则等于对 content/ 开全量下发。
EXT_TYPES = {
    ".json": {"kind": "dsp", "view": "dspview", "parse": "json", "inTree": True, "srcDir": False},
    ".cmpv": {"kind": "cmpv", "view": "dsplistview", "parse": "json", "inTree": True, "srcDir": False},
    ".js": {"kind": "src", "view": "srcview", "parse": "text", "inTree": True, "srcDir": True},
    # ↓ Devices / Captures / Decoders 的位置先占好：链路机制（查表进树 / /api/raw 取字节 /
    #   kind 透给前端）已通，专属视图还没全落地。落地时通常只需把 view 填成
    #   content/Views/ 里已注册的 view 名；留空则自动退化成文本渲染，不会点不开。
    #   注意 kind 用的是采集域自己的词（capture），不是"sampler"—— 音频里 sampler 通常指
    #   MPC/软音源那种**回放**采样乐器，与这里的实时采集会话不是一回事，叫错会误导一大片。
    #   .cap / .dec 的 view 都留空是有意的：caplistview / declistview 是**目录列表**视图
    #   （列的是那个目录下的全部配置），拿它开单个文件是口径错配。
    #   单个配置目前按文本渲染（看得见 JSON）。要单文件视图就在 content/Views/ 加一个。
    ".sad": {"kind": "device", "view": "", "parse": "text", "inTree": True, "srcDir": False},
    ".cap": {"kind": "capture", "view": "", "parse": "json", "inTree": True, "srcDir": False},
    ".dec": {"kind": "decoder", "view": "", "parse": "json", "inTree": True, "srcDir": False},
    ".dec": {"kind": "decoder", "view": "", "parse": "json", "inTree": True, "srcDir": False},
    ".png": {"kind": "shot", "view": "", "parse": "text", "inTree": False, "srcDir": False},
}


def ext_type(name):
    """文件名 → 它的扩展名类型描述（查表，扩展名小写）；不认识 / 无扩展名 → None（= 不认这个文件）。"""
    if not isinstance(name, str):
        return None
    dot = name.rfind(".")
    if dot <= 0:                      # 无扩展名，或点开头（.hidden / .dirlist 这类）→ 不认
        return None
    return EXT_TYPES.get(name[dot:].lower())


def _exts_where(**cond):
    """按字段筛扩展名（升序）。布尔字段比真假，其余字段比字面相等。

    别图省事写成 bool(t.get(k)) == bool(v)：那样 parse="text" 和 parse="json" 会比成
    True == True，.js / .sad 全被当成可解析条目混进 ITEM_EXTS。
    """
    def match(t):
        for k, v in cond.items():
            got = t.get(k)
            if isinstance(got, bool) or isinstance(v, bool):
                if bool(got) is not bool(v):
                    return False
            elif got != v:
                return False
        return True
    return tuple(sorted(e for e, t in EXT_TYPES.items() if match(t)))


# 树 / 列表里认的内容文件：能解析成条目的那批（.json DSP 链、.cmpv 对比视图，预留 .smp/.dec）
ITEM_EXTS = _exts_where(parse="json", inTree=True)
# 代码目录成员：只从 SRC_DIRS 那几条静态路由下发，不混进 /api/item
SRC_EXTS = _exts_where(srcDir=True)
# 进树的全部扩展名（条目 + 源码 + 纯文本资源）
TREE_EXTS = _exts_where(inTree=True)
# 我的模块的文件名 = 图的 id（untitled、untitled-2…，与对比视图同一套命名）：身份稳定，改标题不必改名，也不会撞中文名/空格
DSP_NAME_RE = re.compile(r"^[A-Za-z0-9_-]+$")
# 历史内置 id（input / lab / c1–c8）：旧文档里出现过，不该被当成"我的模块"迁移成文件。
# 新版已废弃这些内置条目（内容真相全在 content/ 下），这里只作迁移时的排除名单。
BUILTIN_IDS = {"input", "lab"} | {f"c{i}" for i in range(1, 9)}


def _dir_item(dirpath, prefix, name, kind=None):
    """读一个内容文件（扩展名在 EXT_TYPES 里、parse=json）→ 前端用的条目；越界名 / 坏文件一律当不存在。

    kind 默认取扩展名注册表里的值（.json→dsp、.cmpv→cmpv…）；调用方可以传别的值来**覆盖**它 ——
    这就是上面说的"目录覆盖层"：同一个 .json 落在 content/Modules/ 还是 content/My Modules/，
    语义不同，靠调用方按目录给不同的 kind，而不是靠扩展名猜。
    """
    t = ext_type(name)
    if not t or t.get("parse") != "json" or not t.get("inTree", True):
        return None
    if "/" in name or "\\" in name or ".." in name or name.startswith("."):
        return None
    p = os.path.abspath(os.path.join(dirpath, name))
    if os.path.dirname(p) != os.path.abspath(dirpath):
        return None
    try:
        with open(p, "r", encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(d, dict):
        return None
    stem = name.rsplit(".", 1)[0]
    item = {
        "file": prefix + name,
        "name": stem,
        "kind": kind or t["kind"],
        "ext": name[name.rfind("."):].lower(),
        "view": t.get("view", ""),
        "title": d.get("title") if isinstance(d.get("title"), str) else stem,
        "desc": d.get("desc") if isinstance(d.get("desc"), str) else "",
    }
    if item["kind"] == "cmpv":
        # 对比视图：只存目标文件路径（其它字段忽略）
        item["targets"] = [t2 for t2 in (d.get("targets") or []) if isinstance(t2, str)]
    elif item["kind"] == "dsp":
        item["stages"] = d.get("stages") if isinstance(d.get("stages"), list) else []
    else:
        # 新 kind：按内容实际形状认（targets / stages 谁有算谁），加新类型不用改这里
        if isinstance(d.get("targets"), list):
            item["targets"] = [t2 for t2 in d["targets"] if isinstance(t2, str)]
        if isinstance(d.get("stages"), list):
            item["stages"] = d["stages"]
    return item


def _dir_list(dirpath, prefix):
    try:
        names = sorted(n for n in os.listdir(dirpath) if n.endswith(ITEM_EXTS))
    except FileNotFoundError:
        names = []
    return [i for i in (_dir_item(dirpath, prefix, n) for n in names) if i]


def _dsp_path(name, dirpath=None):
    """名字带不带 .json 都认（URL 里传的是完整文件名），只认 id 形态的 stem。
    dirpath 可换成 Unsaved 暂存区 —— 同一套命名规则（id = 文件名），换目录不换口径。"""
    stem = name[:-5] if isinstance(name, str) and name.endswith(".json") else name
    if not stem or not DSP_NAME_RE.match(stem):
        return None
    return os.path.join(dirpath or DSP_DIR, stem + ".json")


def _dsp_write(name, body, dirpath=None, prefix=None):
    """原子写：先写 .tmp 再改名。返回写完读回的条目。"""
    dirpath = dirpath or DSP_DIR
    prefix = prefix or DSP_PREFIX
    p = _dsp_path(name, dirpath)
    if not p:
        return None
    stem = os.path.basename(p)[:-5]
    os.makedirs(dirpath, exist_ok=True)
    out = {
        "title": body.get("title") if isinstance(body.get("title"), str) else name,
        "desc": body.get("desc") if isinstance(body.get("desc"), str) else "",
        "stages": body.get("stages") if isinstance(body.get("stages"), list) else [],
    }
    # from 不写：从模板创建出来之后就是独立一条，不记来源，也没有"恢复出厂"可回
    tmp = p + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=2)
        os.replace(tmp, p)
    except OSError:
        try:
            os.remove(tmp)
        except OSError:
            pass
        return None
    return _dir_item(dirpath, prefix, stem + ".json")


def _dsp_migrate_once():
    """升级路径：把老存档 content/$app.json 里的用户图搬成 content/My Modules/*.json。

    只在「我的模块」目录里一个 .json 都没有时跑一次 —— 那说明用户是从"存档里有链"的老版本升上来的，
    链还只存在于存档里，得先搬到文件上。搬完（或目录本来就有文件）就什么都不做：
    此后存档不再存 charts，文件是唯一真相。
    """
    try:
        if any(n.endswith(".json") for n in os.listdir(DSP_DIR)):
            return
    except FileNotFoundError:
        pass
    try:
        with open(DOC_PATH, "r", encoding="utf-8") as f:
            viewState = json.load(f)
    except (OSError, json.JSONDecodeError):
        return
    if not isinstance(viewState, dict):
        return
    charts = viewState.get("charts") or []
    if not any(isinstance(c, dict) for c in charts):
        return
    for c in charts:
        if not isinstance(c, dict):
            continue
        cid = c.get("id")
        if not isinstance(cid, str) or cid in BUILTIN_IDS or not DSP_NAME_RE.match(cid):
            continue
        _dsp_write(cid, c)
    # 搬完立刻把存档瘦身：charts 已经进了文件，留着只是第二份真相。
    # 只在这一步做（一次性），正常读写路径本来就只写 view。
    tmp = DOC_PATH + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(_viewState_view_only(viewState), f, ensure_ascii=False, indent=2)
        os.replace(tmp, DOC_PATH)
    except OSError:
        try:
            os.remove(tmp)
        except OSError:
            pass


# ---- content/ 目录树：前端左栏的树据此渲染（目录结构 = 磁盘结构，认什么文件看 EXT_TYPES） ----
HIDDEN_MARK = ".hidden"   # 目录里的忽略清单（gitignore 语法），命中的条目不进客户端
DIRLIST_MARK = ".dirlist"  # 目录里的声明表：子目录的排序 + "点开用什么视图"

# 目录声明的 viewtype 允许值 —— **从 EXT_TYPES 派生**，不再手抄一份白名单。
# 过去这里是 ("dsplistview","dspview","bufview") 三个，而前端 VIEW_IMPL 早就实现了六个，
# 两边对不上，于是 content/Functions/（写 fnview）与 content/UIControls/（写 uicontrollistview）
# 的视图声明被**静默丢弃**：不是报错，是当这个文件不存在，那两个目录因此点不开。
# 现在拆成两半，各自说得清：
#   · 文件视图：EXT_TYPES 里所有非空 view 天然合法。文件本来就按扩展名认视图了，
#     目录没必要再声明一遍，所以这一半是**派生**的，加扩展名自动跟着涨。
#   · 目录列表视图：没有对应扩展名的，只有目录能声明（dsplistview 同时也是 .cmpv 的文件视图）。
# 至于 fnview / dspeditview：它们的 key 分别是 '路径#算子id' 和条目 id，**不是目录**，
# 所以不放进目录列表视图 —— 给目录声明这两个是口径写错了。
DIR_LIST_VIEWS = ("dsplistview", "bufview", "devicelistview", "caplistview", "declistview")
VIEW_NAMES = tuple(sorted({t["view"] for t in EXT_TYPES.values() if t.get("view")} | set(DIR_LIST_VIEWS)))
# 已提醒过的"目录视图声明不认识"，避免每次 /api/tree 都刷一遍同样的警告
_WARNED_TREENODE = set()


# ---- .hidden：目录级忽略清单（gitignore 语法），落盘改规则，不用改代码 ----
#   一个目录里的 .hidden 管这个目录的条目；子目录可以再放一份，叠加在父目录之后（同 gitignore：越近的目录越优先）。
#   语法照抄 gitignore：# 注释、空行忽略、'!' 反选（把前面藏掉的再放出来）、
#   结尾 '/' 只匹配目录、含 '/' 的模式钉在 .hidden 所在目录、不含 '/' 的模式按文件名匹配（任意层）。
def _hidden_re(pattern):
    """一条 gitignore 模式 → 编译成正则（* 不跨 /，** 跨 /，? 单字符，[...] 字符类）。"""
    out, i, n = [], 0, len(pattern)
    while i < n:
        c = pattern[i]
        if c == "*":
            if pattern[i:i + 3] == "**/":
                out.append("(?:.*/)?")
                i += 3
                continue
            if pattern[i:i + 2] == "**":
                out.append(".*")
                i += 2
                continue
            out.append("[^/]*")
        elif c == "?":
            out.append("[^/]")
        elif c == "[":
            j = i + 1
            if j < n and pattern[j] in "!^":
                j += 1
            if j < n and pattern[j] == "]":
                j += 1
            while j < n and pattern[j] != "]":
                j += 1
            if j >= n:                       # 没闭合的 '[' 当普通字符
                out.append(re.escape("["))
            else:
                body = pattern[i + 1:j]
                if body.startswith("!"):
                    body = "^" + body[1:]
                out.append("[" + body + "]")
                i = j + 1
                continue
        else:
            out.append(re.escape(c))
        i += 1
    return re.compile("^" + "".join(out) + "$")


def _hidden_rules(dirpath):
    """读一个目录的 .hidden → 规则表；没有 / 读不出来 = 这个目录不管忽略。"""
    try:
        with open(os.path.join(dirpath, HIDDEN_MARK), "r", encoding="utf-8") as f:
            lines = f.read().splitlines()
    except (OSError, ValueError):
        return []
    out = []
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        neg = line.startswith("!")
        if neg:
            line = line[1:]
        dironly = line.endswith("/")
        line = line.rstrip("/")
        if line.startswith("/"):            # 前导 / 同样是"钉在 .hidden 所在目录"
            line = line.lstrip("/")
        if not line:
            continue
        anchored = "/" in line              # 不含 / 的按文件名匹配（任意层都算）
        out.append((dirpath, _hidden_re(line), neg, dironly, anchored))
    return out


def _hidden_by(rules, path, isdir):
    """这个条目被 .hidden 命中了吗：规则依次判、后面覆盖前面（末尾命中说了算）。"""
    hit = False
    for base, rx, neg, dironly, anchored in rules:
        if dironly and not isdir:
            continue
        rel = os.path.relpath(path, base).replace(os.sep, "/")
        if rx.match(rel) or (not anchored and rx.match(rel.rsplit("/", 1)[-1])):
            hit = not neg
    return hit


# ---- .dirlist：目录级声明表，一个文件说清子目录的两件事（落盘即生效，不用改代码） ----
#   一个目录里的 .dirlist 管它**子目录**的：
#     ① 顺序：列在前的排前面，没提到的按原序（字母序）往后；
#     ② 视图：`名字  dir: <viewtype>` 给这个目录声明"点开用什么面板"。
#   于是同一件事要看两个地方 —— 顺序看父目录的 .dirlist、视图看自己的 $treeNode.json。
#   改一个目录要动两个文件，还多一种失败方式：文件在、viewtype 写错 → 静默丢弃，
#   那个目录"点不开"，没有任何报错。
#   目录没有扩展名，EXT_TYPES 那张表管不到它，所以这个位置还得留着 —— 但合成一张就够了。
#
#   语法：# 注释、空行忽略、一行一条，支持 * ? 通配（fnmatch，大小写敏感）。
#     名字                    只管顺序
#     名字  dir: bufview      既管顺序，也声明视图
#     "名字" dir: bufview     名字含空格时的显式写法（推荐，比靠正则兜底省心）
#   名字里的空格由正则的惰性匹配兜住（`.+?` + ` dir: `），但**含空格的 glob 很容易读错眼**，
#   想显式就加引号。注释是"第一个 # 起到行尾"（目录名里不会出现 #），
#   行尾也允许写注释 —— 每行右侧写清这条声明干什么的，比把所有解释堆在文件头上更不容易失效。
#   **不支持 ! 反选**：这里表达的是"优先级"，一条规则只提供名次，提供不了"取消名次"。
#   一两句说明 —— 那是说明，不是标题（标签栏放不下）。说明该写在视图自己的页脚里。
#   只管子目录：文件（条目 / .js 源码节点）保持字母序，不参与排序。
_DIRLIST_VIEW_RE = re.compile(r"^(?P<name>\"[^\"]+\"|\S.*?)\s+dir:\s*(?P<view>\S+)$")


def _dirlist(dirpath):
    """读一个目录的 .dirlist → [(模式, viewtype)]（按出现顺序 = 优先级）；没有 = 不干预。"""
    try:
        with open(os.path.join(dirpath, DIRLIST_MARK), "r", encoding="utf-8") as f:
            lines = f.read().splitlines()
    except (OSError, ValueError):
        return []
    out = []
    for raw in lines:
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        m = _DIRLIST_VIEW_RE.match(line)
        if m:
            name = m.group("name").strip('"')
            out.append((name, m.group("view")))
        else:
            out.append((line, ""))      # 整行就是模式 —— 目录名可以带空格（My Modules）
    return out


def _dirlist_view(decl, name):
    """按 .dirlist 查一个子目录声明的视图；没声明 → None。"""
    for pat, view in decl:
        if view and fnmatch.fnmatchcase(name, pat):
            return view
    return None


def _dirlist_sort(dirs, decl):
    """按 .dirlist 给子目录重排；未列出的保持在原有字母序里、排在所有列出的之后。"""
    if not decl:
        return dirs
    return sorted(dirs, key=lambda nd: next((i for i, (pat, _) in enumerate(decl)
                                             if fnmatch.fnmatchcase(nd["name"], pat)), len(decl)))


def _dir_view(decl, name, dirpath):
    """.dirlist 里给子目录 name 声明的视图 → {viewtype}；没声明 / 不认识 → None。

    声明了 = 这个目录可以被"打开"（按 viewtype 渲染）；没有 = 纯文件夹，
    前端只让它展开收起，不进内容面板。
    """
    vt = _dirlist_view(decl, name)
    if not vt:
        return None
    if vt not in VIEW_NAMES:
        # 静默丢弃是最难查的一种坏：不报错、不进树，用户只看到"这个目录点不开"。
        # 同一个目录每次 /api/tree 都会走到这里，所以只提醒一次（按 目录+viewtype 去重）。
        key = (os.path.relpath(dirpath, HERE).replace("\\", "/"), name, vt)
        if key not in _WARNED_TREENODE:
            _WARNED_TREENODE.add(key)
            print(f"[!] {key[0]}/{DIRLIST_MARK}: {name!r} 的 dir: {vt!r} 不认识"
                  f"（可用：{', '.join(VIEW_NAMES)}）→ 该目录只能展开，不能打开。"
                  f"视图若已在 content/Views/ 注册，请把它加进 server.py 的派生来源"
                  f"（EXT_TYPES 某一行的 view，或 DIR_LIST_VIEWS）",
                  flush=True)
        return None
    return {"viewtype": vt}


def _content_tree(dirpath, prefix, rules=()):
    """递归扫一个目录 → 节点表：目录节点（带 children）在前，内容文件在后，各自按名排序。

    只收 .json / .cmpv（快照 PNG、临时文件之类的杂项不进树）：树是"能打开的内容"的导航。
    坏 JSON / 越界名由 _dir_item 兜住 —— 解不出来就当这个文件不存在。
    rules = 祖先目录 .hidden 的规则表（由浅到深），本目录那份接在后面 → 近的目录说了算。
    """
    try:
        names = sorted(os.listdir(dirpath))
    except FileNotFoundError:
        return []
    rules = tuple(rules) + tuple(_hidden_rules(dirpath))
    decl = _dirlist(dirpath)        # 本目录 .dirlist：子目录的排序 + 视图声明（不往下传，子目录管自己的）
    dirs, files = [], []
    for n in names:
        if n.startswith("."):
            continue
        p = os.path.join(dirpath, n)
        isdir = os.path.isdir(p)
        if _hidden_by(rules, p, isdir):
            continue                        # .hidden 命中 → 不进客户端（子目录整棵递归都跳过）
        t = ext_type(n)                      # 扩展名注册表：认不认这个文件、算什么东西，全看这一行
        if isdir:
            child = prefix + n + "/"
            nd = {"kind": "dir", "name": n, "path": child,
                  "children": _content_tree(p, child, rules)}
            tn = _dir_view(decl, n, dirpath)   # .dirlist 声明：有才带 dirView，前端据此决定"能不能打开"
            if tn:
                nd["dirView"] = tn
            dirs.append(nd)
        elif not t or not t.get("inTree", True):
            continue                        # 没注册 / 明确不进树的扩展名（快照 PNG 等）→ 不是内容
        elif t["parse"] == "text":
            # 纯文本资源（.js 代码 / .sad 这类设备描述）：进树（kind=src），不看目录名 ——
            # 新代码目录不必改服务端。元数据视图挂在 .js 下面展开（前端 mergedTree 按注册表里的
            # srcFile 归属把模块当虚拟子节点）。不想让客户端看见的（各目录注册表本体、_ 开头的
            # 自测件、$ 开头的元数据）写在 .hidden 里。ext 一并带上，前端按它挑 view。
            files.append({"kind": "src", "name": n, "path": prefix + n,
                          "ext": n[n.rfind("."):].lower(), "view": t.get("view", "")})
        else:
            item = _dir_item(dirpath, prefix, n)
            if not item:
                continue
            node = {"kind": "file", "name": n, "path": item["file"],
                    "title": item["title"], "desc": item["desc"],
                    "ext": item["ext"], "view": item["view"]}
            if "targets" in item:
                node["targets"] = item["targets"]
            if "stages" in item:
                node["stages"] = item["stages"]
            files.append(node)
    # 子目录按 .dirlist 重排（没提到的保持字母序、排在后面）；文件维持字母序。
    return _dirlist_sort(dirs, decl) + files


def _flatten_files(nodes, out):
    """把树里的文件节点摊平成条目（前端 itemOf / itemsOf 用的索引）：字段按类型带过去。

    只递归目录；src（算子源码）叶子不进索引 —— 它们不是内容条目，没有 title/stages，
    前端的虚拟树自己从注册表现查归属（mergedTree 按 srcFile 挂算子叶子）。
    """
    for nd in nodes:
        if nd["kind"] == "file":
            entry = {"file": nd["path"], "name": nd["name"].rsplit(".", 1)[0],
                     "title": nd["title"], "desc": nd["desc"],
                     "ext": nd.get("ext", ""), "view": nd.get("view", "")}
            # targets / stages 按"文件里实际有哪一块"带过去，不假设二者必有其一：
            # 新 kind（.smp/.dec/…）可能两块都没有，硬取 nd["stages"] 会直接 KeyError。
            if "targets" in nd:
                entry["targets"] = nd["targets"]
            if "stages" in nd:
                entry["stages"] = nd["stages"]
            out.append(entry)
        elif "children" in nd:
            _flatten_files(nd["children"], out)
    return out


@app.route("/api/tree")
def api_tree():
    """整棵 content/ 树：目录结构 + 每个 .json 的条目（带 title/desc/stages）。

    前端一次拉回即可渲染左栏树并建索引，不必再按目录逐个拉清单。
    """
    tree = _content_tree(CONTENT_DIR, CONTENT_PREFIX)
    return jsonify({"root": CONTENT_PREFIX, "tree": tree, "files": _flatten_files(tree, [])})


@app.route("/api/item")
def api_item():
    """按完整相对路径（content/ 下）取单个文件条目：树清单之外新加的文件也能直接打开。"""
    rel = request.args.get("path", "")
    if not isinstance(rel, str):
        return jsonify({"error": "路径不合法"}), 400
    rel = rel.replace("\\", "/")
    if ".." in rel or not rel.startswith(CONTENT_PREFIX) or not rel.endswith(ITEM_EXTS):
        return jsonify({"error": "路径不合法"}), 400
    base = os.path.abspath(CONTENT_DIR)
    full = os.path.abspath(os.path.join(HERE, *[s for s in rel.split("/") if s]))
    if not full.startswith(base + os.sep):
        return jsonify({"error": "路径越界"}), 400
    dirpath, fname = os.path.split(full)
    sub = os.path.relpath(dirpath, base).replace("\\", "/")
    prefix = CONTENT_PREFIX + ("" if sub == "." else sub + "/")
    item = _dir_item(dirpath, prefix, fname)
    if not item:
        return jsonify({"error": "这一条不存在或不是合法 JSON"}), 404
    return jsonify({"item": item})


@app.route("/api/exts")
def api_exts():
    """扩展名注册表（EXT_TYPES）的镜像：前端启动时拉一次，据此把扩展名翻成 kind / viewtype。

    服务端是这张表的唯一真相，前端不另抄一份 —— 这样"加一种新资源"只在 server.py 落一行，
    前端不用改代码就能把新扩展名认成该有的视图（/api/tree 里每个节点也已带上 ext / view）。
    """
    return jsonify({
        "exts": EXT_TYPES,
        "itemExts": list(ITEM_EXTS),
        "srcExts": list(SRC_EXTS),
        "treeExts": list(TREE_EXTS),
        "fileViews": sorted(t["view"] for t in EXT_TYPES.values() if t.get("view")),
        "dirViews": list(VIEW_NAMES),
    })


@app.route("/api/raw")
def api_raw():
    """取 content/ 下某个文件**原样字节**（纯文本类资源：.sad 设备描述等）。

    与 /api/item 的分工：item 返回**解析后**的条目（要 JSON），raw 返回**原样文本**（不解析）。
    两道闸门，和 /api/item 同口径：
      ① 扩展名必须在 EXT_TYPES 里 —— 只认注册过的类型，不做通配下发；
      ② 绝对路径必须落在 CONTENT_DIR 之内 —— 防 ../ 穿越。
    """
    rel = (request.args.get("path") or "").replace("\\", "/")
    if not rel.startswith(CONTENT_PREFIX) or ".." in rel:
        return jsonify({"error": "路径不合法"}), 400
    t = ext_type(rel.rsplit("/", 1)[-1])
    if not t:
        return jsonify({"error": "这个扩展名不在注册表里，取不到"}), 400
    base = os.path.abspath(CONTENT_DIR)
    full = os.path.abspath(os.path.join(HERE, *[s for s in rel.split("/") if s]))
    if not full.startswith(base + os.sep) or not os.path.isfile(full):
        return jsonify({"error": "文件不存在或路径越界"}), 404
    try:
        with open(full, "r", encoding="utf-8") as f:
            return Response(f.read(), mimetype="text/plain; charset=utf-8")
    except OSError as e:
        return jsonify({"error": f"读取失败：{e}"}), 500


# ---- 对比视图（.cmpv）：content/Compares/<name>.cmpv = { title, desc, targets:[DSP 文件路径] } ----
# 一份 .cmpv 只记"要比哪几条"，不复制内容；打开它时前端用卡片列表渲染这些目标。
CMPV_NAME_RE = re.compile(r"^[A-Za-z0-9 _-]+$")


def _cmpv_write(name, body):
    """原子写一份 .cmpv。targets 只收 content/ 下的 .json 路径（去重、保持顺序）；没有有效目标就拒写。"""
    targets, seen = [], set()
    for t in (body.get("targets") or []):
        if not isinstance(t, str) or not t.endswith(".json"):
            continue
        if not t.startswith(CONTENT_PREFIX) or ".." in t or t in seen:
            continue
        seen.add(t)
        targets.append(t)
    if not targets:
        return None
    os.makedirs(CMPV_DIR, exist_ok=True)
    out = {
        "title": body.get("title") if isinstance(body.get("title"), str) else "未命名对比",
        "desc": body.get("desc") if isinstance(body.get("desc"), str) else "",
        "targets": targets,
    }
    p = os.path.join(CMPV_DIR, name + ".cmpv")
    tmp = p + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=2)
        os.replace(tmp, p)
    except OSError:
        try:
            os.remove(tmp)
        except OSError:
            pass
        return None
    return _dir_item(CMPV_DIR, CMPV_PREFIX, name + ".cmpv")


@app.route("/api/cmpv", methods=["POST"])
def api_cmpv_create():
    """新建一份对比视图：body { name, title?, desc?, targets:[...] }；同名已存在返回 409。"""
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": "请求体必须是对象"}), 400
    name = body.get("name")
    if not isinstance(name, str) or not CMPV_NAME_RE.match(name):
        return jsonify({"error": "name 只能是字母/数字/空格/下划线/短横线"}), 400
    if os.path.exists(os.path.join(CMPV_DIR, name + ".cmpv")):
        return jsonify({"error": f"{name}.cmpv 已存在"}), 409
    item = _cmpv_write(name, body)
    if not item:
        return jsonify({"error": "没有有效目标（targets 需为 content/ 下的 .json 路径）"}), 400
    return jsonify({"item": item})


@app.route("/api/cmpv/<path:name>", methods=["DELETE"])
def api_cmpv_delete(name):
    """删掉一份对比视图（只删 .cmpv 本身，不动被引用的 DSP 文件）。"""
    stem = name[:-5] if isinstance(name, str) and name.endswith(".cmpv") else name
    if not isinstance(stem, str) or not CMPV_NAME_RE.match(stem):
        return jsonify({"error": "文件名不合法"}), 400
    try:
        os.remove(os.path.join(CMPV_DIR, stem + ".cmpv"))
    except FileNotFoundError:
        return jsonify({"error": "这份对比已经不在了"}), 404
    except OSError as e:
        return jsonify({"error": f"删除失败：{e}"}), 500
    return jsonify({"ok": True, "name": stem})


# ---- 就地重命名：同目录改文件名（只允许 content/ 下的 .json / .cmpv） ----
NAME_STEM_RE = re.compile(r"^[A-Za-z0-9 _+.-]+$")      # 文件名主体（不含扩展名）


def _retarget_cmpv(old_rel, new_rel):
    """某个 DSP 改名后，把所有 .cmpv 里对它的引用一并改掉（否则对比视图立刻变成"缺失"）。"""
    try:
        names = [n for n in os.listdir(CMPV_DIR) if n.endswith(".cmpv")]
    except FileNotFoundError:
        return
    for n in names:
        p = os.path.join(CMPV_DIR, n)
        try:
            with open(p, "r", encoding="utf-8") as f:
                d = json.load(f)
        except (OSError, json.JSONDecodeError):
            continue
        targets = d.get("targets")
        if not isinstance(targets, list) or old_rel not in targets:
            continue
        d["targets"] = [new_rel if t == old_rel else t for t in targets]
        tmp = p + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(d, f, ensure_ascii=False, indent=2)
            os.replace(tmp, p)
        except OSError:
            try:
                os.remove(tmp)
            except OSError:
                pass


@app.route("/api/rename", methods=["POST"])
def api_rename():
    """就地重命名：body { path, name }（name 带扩展名，同目录改名）。

    - 只认 content/ 下的 .json / .cmpv；目标已存在 → 409
    - 改 .json 时顺带把所有 .cmpv 里对它的引用改成新路径
    """
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": "请求体必须是对象"}), 400
    old, name = body.get("path"), body.get("name")
    if not isinstance(old, str) or not isinstance(name, str):
        return jsonify({"error": "需要 path 与 name"}), 400
    old = old.replace("\\", "/")
    if ".." in old or "/" in name or "\\" in name or ".." in name:
        return jsonify({"error": "名字里不能有路径分隔符"}), 400
    if not old.startswith(CONTENT_PREFIX) or not old.endswith(ITEM_EXTS):
        return jsonify({"error": "只能改 content/ 下的 .json / .cmpv"}), 400
    if not name.endswith(ITEM_EXTS):
        return jsonify({"error": "扩展名必须是 .json 或 .cmpv"}), 400
    stem = name.rsplit(".", 1)[0]
    if not stem or stem.startswith(".") or not NAME_STEM_RE.match(stem):
        return jsonify({"error": "文件名只能用字母/数字/空格/下划线/短横线/点"}), 400
    base = os.path.abspath(CONTENT_DIR)
    src = os.path.abspath(os.path.join(HERE, *[s for s in old.split("/") if s]))
    if not src.startswith(base + os.sep):
        return jsonify({"error": "路径越界"}), 400
    if not os.path.isfile(src):
        return jsonify({"error": "源文件不存在"}), 404
    dst = os.path.join(os.path.dirname(src), name)
    if os.path.abspath(dst) != src and os.path.exists(dst):
        return jsonify({"error": f"{name} 已存在"}), 409
    try:
        os.replace(src, dst)
    except OSError as e:
        return jsonify({"error": f"重命名失败：{e}"}), 500
    dirpath, fname = os.path.split(dst)
    sub = os.path.relpath(dirpath, base).replace("\\", "/")
    prefix = CONTENT_PREFIX + ("" if sub == "." else sub + "/")
    new_rel = prefix + fname
    if old.endswith(".json") and new_rel != old:
        _retarget_cmpv(old, new_rel)                       # 修对比视图里的引用
    item = _dir_item(dirpath, prefix, fname)
    if not item:
        return jsonify({"error": "重命名后读取失败"}), 500
    return jsonify({"item": item, "old": old})


# ---- 画布快照：暂停时前端把画布 toDataURL 出的 PNG 交给后端落盘，恢复播放时删掉 ----
SHOT_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+\.(?:png|json)$")   # .json = 与 PNG 配对的旁挂数据
MAX_SHOT_BYTES = 4 * 1024 * 1024     # 单张快照上限；超了拒绝写入（画布导出通常只有几十 KB）
MAX_SHOT_META_BYTES = 2 * 1024 * 1024  # 旁挂 JSON 上限（12×250 个浮点 ≈ 30KB，留足余量）


@app.route("/api/shots/<path:name>", methods=["GET", "POST", "DELETE"])
def api_shot(name):
    """content/Snapshots/<name> 的读 / 写 / 删；GET 直接返回 PNG 本体（前端 <img> 直接加载）。

    POST 体 = { data: 'data:image/png;base64,...', meta: {...} }：
      data 是 canvas.toDataURL 的原样输出；meta 可选 —— 给了就顺带写一份同名的
      <name>.json（画这张图用的数据 + 链 + 窗口参数），PNG 与它永远成对。
    落盘同样先写 .tmp 再改名：任何时候读到的都是完整的文件。
    """
    if not SHOT_NAME_RE.match(name or ""):
        return jsonify({"error": "快照文件名不合法"}), 400
    p = os.path.join(SHOT_DIR, name)
    side = os.path.join(SHOT_DIR, name[:-4] + ".json") if name.endswith(".png") else None
    if request.method == "GET":
        if not os.path.isfile(p):
            return jsonify({"error": "没有这张快照"}), 404
        mt = "image/png" if name.endswith(".png") else "application/json"
        return send_from_directory(SHOT_DIR, name, mimetype=mt)
    if request.method == "DELETE":
        # 删 PNG 时连旁挂 JSON 一起删（两半要成对）。JSON 删失败只记警告不报 500：
        # Windows 上刚 GET 完同一份文件，句柄可能还没释放（0x20 共享冲突），
        # 这时把 PNG 的删除结果一起判失败反而更糟 —— 孤儿 JSON 会在下次快照时被覆盖。
        def _rm(q):
            try:
                os.remove(q)
                return None
            except FileNotFoundError:
                return None
            except OSError as e:
                return str(e)

        err = _rm(p)
        if err:
            return jsonify({"error": f"删除失败：{err}"}), 500
        warn = _rm(side) if side else None
        return jsonify({"ok": True, "name": name, "metaRemoved": not warn, "warning": warn or ""})
    if not name.endswith(".png"):
        return jsonify({"error": "POST 只能写 .png"}), 400
    body = request.get_json(silent=True)
    data = body.get("data") if isinstance(body, dict) else None
    if not isinstance(data, str) or not data.startswith("data:image/png;base64,"):
        return jsonify({"error": "请求体必须是 {data:'data:image/png;base64,...'}"}), 400
    try:
        raw = base64.b64decode(data.split(",", 1)[1])
    except (ValueError, binascii.Error):
        return jsonify({"error": "PNG base64 解码失败"}), 400
    if len(raw) > MAX_SHOT_BYTES:
        return jsonify({"error": "快照过大，拒绝写入"}), 413
    os.makedirs(SHOT_DIR, exist_ok=True)
    tmp = p + ".tmp"
    try:
        with open(tmp, "wb") as f:
            f.write(raw)
        os.replace(tmp, p)
    except OSError as e:
        try:
            os.remove(tmp)
        except OSError:
            pass
        return jsonify({"error": f"写入失败：{e}"}), 500
    # 旁挂数据：PNG 是"看到的那张图"，这份 JSON 是"画出它的数据"（12 音级 × 250 列的 ring）
    meta = body.get("meta") if isinstance(body, dict) else None
    meta_name = None
    if isinstance(meta, dict):
        try:
            txt = json.dumps({"png": name, **meta}, ensure_ascii=False, separators=(",", ":"))
        except (TypeError, ValueError):
            txt = None
        if txt is not None and len(txt.encode("utf-8")) <= MAX_SHOT_META_BYTES:
            mtmp = side + ".tmp"
            try:
                with open(mtmp, "w", encoding="utf-8") as f:
                    f.write(txt)
                os.replace(mtmp, side)
                meta_name = name[:-4] + ".json"
            except OSError:
                try:
                    os.remove(mtmp)
                except OSError:
                    pass
    return jsonify({"ok": True, "file": SHOT_PREFIX + name, "url": "/api/shots/" + name,
                    "meta": (SHOT_PREFIX + meta_name) if meta_name else None})


@app.route("/api/templates")
def api_templates():
    """列出 content/Modules/ 下全部 .json（带 title/desc/stages，列表视图不必再逐个取）。"""
    return jsonify({"dir": TPL_PREFIX, "items": _dir_list(TPL_DIR, TPL_PREFIX)})


@app.route("/api/templates/<path:name>")
def api_template_one(name):
    """取单个模板文件（列表之外的新文件、或前端直接按路径打开时用）。"""
    item = _dir_item(TPL_DIR, TPL_PREFIX, name)
    if not item:
        return jsonify({"error": "模板不存在或不是合法 JSON"}), 404
    return jsonify({"item": item})


@app.route("/api/dsps")
def api_dsps():
    """列出 content/My Modules/ 下全部 .json（= 我的模块）。首次调用会顺带做一次迁移。"""
    _dsp_migrate_once()
    return jsonify({"dir": DSP_PREFIX, "items": _dir_list(DSP_DIR, DSP_PREFIX)})


@app.route("/api/dsps/<path:name>")
def api_dsp_one(name):
    item = _dir_item(DSP_DIR, DSP_PREFIX, name)
    if not item:
        return jsonify({"error": "这一条不存在或不是合法 JSON"}), 404
    return jsonify({"item": item})


@app.route("/api/dsps", methods=["POST"])
def api_dsp_create():
    """新建一条我的模块：name 即图的 id（untitled、untitled-2…），已存在返回 409。"""
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": "请求体必须是对象"}), 400
    name = body.get("name")
    if not isinstance(name, str) or not DSP_NAME_RE.match(name):
        return jsonify({"error": "name 只能是字母/数字/下划线/短横线（= 图的 id）"}), 400
    if os.path.exists(os.path.join(DSP_DIR, name + ".json")):
        return jsonify({"error": f"{name}.json 已存在"}), 409
    item = _dsp_write(name, body)
    if not item:
        return jsonify({"error": "写入失败"}), 500
    return jsonify({"item": item})


@app.route("/api/dsps/<path:name>", methods=["POST"])
def api_dsp_save(name):
    """覆盖写回某一条（标题 / 说明 / 级联）。"""
    if not _dsp_path(name):
        return jsonify({"error": "文件名不合法"}), 400
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": "请求体必须是对象"}), 400
    item = _dsp_write(name, body)
    if not item:
        return jsonify({"error": "写入失败"}), 500
    return jsonify({"item": item})


@app.route("/api/dsps/<path:name>", methods=["DELETE"])
def api_dsp_delete(name):
    p = _dsp_path(name)
    if not p:
        return jsonify({"error": "文件名不合法"}), 400
    try:
        os.remove(p)
    except FileNotFoundError:
        return jsonify({"error": "这一条已经不在了"}), 404
    except OSError as e:
        return jsonify({"error": f"删除失败：{e}"}), 500
    return jsonify({"ok": True, "name": name})


# ---- 未存盘副本（content/Unsaved/）：写时复制的落点 ----
# 与 /api/dsps 同一套文件格式与命名规则，只换目录。三个动作对应前端的三种时机：
#   变化时（防抖）→ POST 写一份暂存；显式保存成功 → DELETE 掉；
#   还原 / 改动回到与正式文件一致 → 也 DELETE（暂存区不允许留着与正式文件相同的副本）。
# 目录整棵藏在 content/.hidden 里（不进树、不进 /api/tree），所以这里没有"列清单给用户看"的UI，
# GET 只服务前端启动时认领自己那份暂存。
@app.route("/api/unsaved")
def api_unsaved_list():
    return jsonify({"dir": UNSAVED_PREFIX, "items": _dir_list(UNSAVED_DIR, UNSAVED_PREFIX)})


@app.route("/api/unsaved/<path:name>", methods=["POST"])
def api_unsaved_save(name):
    """写 / 覆盖一份未存盘副本（标题 / 说明 / 级联，与正式文件同格式）。"""
    if not _dsp_path(name, UNSAVED_DIR):
        return jsonify({"error": "文件名不合法"}), 400
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": "请求体必须是对象"}), 400
    item = _dsp_write(name, body, UNSAVED_DIR, UNSAVED_PREFIX)
    if not item:
        return jsonify({"error": "写入失败"}), 500
    return jsonify({"item": item})


@app.route("/api/unsaved/<path:name>", methods=["DELETE"])
def api_unsaved_delete(name):
    p = _dsp_path(name, UNSAVED_DIR)
    if not p:
        return jsonify({"error": "文件名不合法"}), 400
    try:
        os.remove(p)
    except FileNotFoundError:
        return jsonify({"error": "这一条已经没有未存盘副本"}), 404
    except OSError as e:
        return jsonify({"error": f"删除失败：{e}"}), 500
    return jsonify({"ok": True, "name": name})


@app.route("/set_smoothing")
def set_smoothing():
    try:
        SM["alpha"] = min(0.95, max(0.0, float(request.args.get("v", 0.6))))
    except ValueError:
        pass
    return jsonify({"alpha": SM["alpha"]})


@app.route("/set_a4")
def set_a4():
    """实时切音准参考 A4（页面瓦片调用，440/432）。

    CQT 栅格随 a4 缩放重建（FFT 栅格与调音无关，跳过）。
    [deprecated] 原 OnsetGate 的 bin→音 映射也按 a4 重建（门控链路已弃用，无前端消费）；
    包络状态按格索引保留，无需清零。不带参数 = 返回当前值。
    """
    v = request.args.get("v")
    if v is not None:
        try:
            a4 = float(v)
        except ValueError:
            a4 = 440.0
        if 400.0 <= a4 <= 480.0:
            GATE_HOLDER["a4"] = a4
            # CQT：整条栅格随 a4 缩放重建（FFT 栅格与调音无关，跳过）
            if SPEC is not None and getattr(SPEC, "kind", "") == "cqt" and hasattr(SPEC, "set_a4"):
                SPEC.set_a4(a4)
            if GATE_HOLDER["obj"] is not None:  # [deprecated] 门控映射重建（门控链路已弃用）
                # 用 SPEC 重建后的新频率表重排门控映射（已弃用，无前端对齐需求）
                GATE_HOLDER["obj"].set_a4(a4, SPEC.bin_freqs if SPEC is not None else None)
    return jsonify({"a4": GATE_HOLDER["a4"]})


@app.route("/set_aweight")
def set_aweight():
    """实时开关 A 计权（页面复选框调用），等效 --no-aweight 的运行时版。

    a_weight 曲线在 Spectrum/CQTSpectrum 构造时按 bin 频率预算，
    切换时在现有 SPEC 对象上重建即可，无需重开音频流。
    不带参数 = 返回当前状态（前端加载时同步复选框）。
    """
    global A_WEIGHTING
    v = request.args.get("v")
    if v is not None:
        A_WEIGHTING = v not in ("0", "false", "False")
        if SPEC is not None:
            SPEC.a_weight = a_weight_db(SPEC.bin_freqs) if A_WEIGHTING else None
    return jsonify({"aweight": A_WEIGHTING})


@app.route("/set_gate_params")
def set_gate_params():
    """[deprecated] 实时改 OnsetGate 参数（页面滑块调用）。

    门控整条链路已弃用（前端 gate.grid 已移除），本接口保留仅向后兼容。

    支持 min_rise_db / thresh_mult / thresh_floor / min_abs_db / prev_ema /
    attack / decay / sustain / note_off_db / release_tau /
    hold(逗号分隔 9 个音区秒数)。
    不带参数 = 返回当前值（前端加载时同步滑块）。越界/非法的值忽略。
    """
    def _set(key, val, lo, hi):
        try:
            f = float(val)
        except (TypeError, ValueError):
            return
        if lo <= f <= hi:
            GATE_P[key] = f

    for key, lo, hi in (
        ("min_rise_db", 0.0, 20.0),
        ("thresh_mult", 1.0, 8.0),
        ("thresh_floor", 0.0, 20.0),
        ("release_tau", 0.05, 5.0),
        ("min_abs_db", -120.0, 0.0),
        ("prev_ema", 0.0, 0.95),
        ("attack", 0.0, 1.0),
        ("decay", 0.0, 10.0),
        ("sustain", 0.0, 1.0),
        ("note_off_db", -120.0, 0.0),
    ):
        v = request.args.get(key)
        if v is not None:
            _set(key, v, lo, hi)

    hold = request.args.get("hold")
    if hold:
        try:
            vals = [float(x) for x in hold.split(",")]
        except ValueError:
            vals = []
        if len(vals) == GATE_HOLD_N:
            GATE_P["hold"] = [min(30.0, max(0.0, v)) for v in vals]

    return jsonify(GATE_P)

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--device", type=int, default=None, help="sounddevice 输入设备索引")
    ap.add_argument("--fs", type=int, default=DEFAULT_FS)
    ap.add_argument("--tone", type=float, default=None,
                    help="内置恒幅正弦频率(Hz)，代替麦克风做纯算法对照")
    ap.add_argument("--mode", choices=["fft", "cqt"], default="cqt",
                    help="fft=线性均匀 bin（原 Web Audio 对照）；cqt=每八度 12 bin 对数等距，解决低频 bin 分辨率不足")
    ap.add_argument("--fmin", type=float, default=CQT_FMIN, help="CQT 最低 bin 中心频率(Hz)")
    ap.add_argument("--fmax", type=float, default=CQT_FMAX, help="CQT 目标最高 bin 中心频率(Hz)")
    ap.add_argument("--bpo", type=int, default=CQT_BINS_PER_OCTAVE, help="CQT 每八度 bin 数")
    ap.add_argument("--no-aweight", action="store_true",
                    help="关闭 A 计权（等响度修正），显示回到物理 dB 电平")
    ap.add_argument("--no-gate", action="store_true",
                help="关闭逐格 onset 门控（保留全部成分）")                    
    args = ap.parse_args()

    if args.no_aweight:
        A_WEIGHTING = False
    if args.no_gate:  # [deprecated] 门控特性开关（已弃用）
        GATE_ENABLED = False
    FLAGS["gate"] = not args.no_gate  # [deprecated]
    CAP = Capture(args.fs, args.device, args.tone)
    if args.mode == "cqt":
        SPEC = CQTSpectrum(args.fs, args.fmin, args.fmax, args.bpo)
    else:
        SPEC = Spectrum(args.fs)
    if not CAP.ok:
        print(f"[警告] 麦克风打开失败: {CAP.err}")
        print("       可改用测试音模式: python beat_follow_py.py --tone 440")
    else:
        src = f"测试音 {args.tone}Hz" if args.tone else f"麦克风 fs={args.fs}"
        if SPEC.kind == "cqt":
            spec_info = (f"CQT {len(SPEC.bin_freqs)}bin · "
                         f"{SPEC.bin_freqs[0]:.1f}–{SPEC.bin_freqs[-1]:.0f}Hz · "
                         f"{args.bpo}/oct · 最长窗 {SPEC.window}样本")
            if SPEC.window_clamped:
                print(f"[注意] 最低频理想窗长超过 1 秒环形缓冲，已截断为 {SPEC.window} 样本"
                      f"（A0–G1 有效 Q 下降，相邻半音略有相混）")
        else:
            spec_info = f"FFT={FFT_SIZE} · binHz={(args.fs / 2) / (FFT_SIZE // 2):.2f}"
        spec_info += " · A计权" + ("开" if A_WEIGHTING else "关")
        print(f"[OK] 音源: {src}, {spec_info}")
    print(f"[OK] http://127.0.0.1:{args.port}/")
    app.run(host="127.0.0.1", port=args.port, threaded=True, use_reloader=False)
