"""Генерирует test/ace2/media/tone.wav и tone.mp4 — испытательный сигнал
стенда приёмки ACE 2.0: 9 с, чередование громкого (−6 dBFS) и тихого (−26 dBFS)
участков по 1,5 с со сглаживанием на стыках. Только для тестов; в продукте
стенда нет. На акустику ничто не выводится — см. tools/ace2_lib.mjs (изоляция).

    python tools/ace2_media.py
"""
import math
import pathlib
import struct
import subprocess
import wave

SR = 44100
SEG = 1.5
REPEATS = 3
FADE = 0.01
OUT = pathlib.Path(__file__).resolve().parent.parent / 'test' / 'ace2' / 'media'


def sample(t):
    i = int(t / SEG) % 2
    amp = 0.5 if i == 0 else 0.05
    # сглаживание на стыках участков — без щелчков
    local = t % SEG
    if local < FADE:
        amp *= 0.5 - 0.5 * math.cos(math.pi * local / FADE)
    elif local > SEG - FADE:
        amp *= 0.5 - 0.5 * math.cos(math.pi * (SEG - local) / FADE)
    return amp * math.sin(2 * math.pi * 440 * t)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    n = int(SR * SEG * REPEATS * 2)
    frames = bytearray()
    for k in range(n):
        t = k / SR
        s = int(max(-1.0, min(1.0, sample(t))) * 32767)
        frames += struct.pack('<hh', s, s)
    # беззвучный файл (одни нули): на нём предполёт проверяет звуковой путь
    # тестового браузера — он тихий даже без всякой изоляции
    silent = OUT / 'silence.wav'
    with wave.open(str(silent), 'wb') as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(bytes(4 * SR * 3))
    print('ok', silent, '3.0s (zeros)')

    wav = OUT / 'tone.wav'
    with wave.open(str(wav), 'wb') as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(bytes(frames))
    print('ok', wav, f'{n / SR:.1f}s')
    mp4 = OUT / 'tone.mp4'
    subprocess.run(
        ['ffmpeg', '-y', '-loglevel', 'error', '-i', str(wav), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', str(mp4)],
        check=True,
    )
    print('ok', mp4, mp4.stat().st_size, 'bytes')


if __name__ == '__main__':
    main()
