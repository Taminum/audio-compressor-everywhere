"""Генерирует test/test.wav — 4 с чередующихся тихих и громких синусов.
Громкие куски заметно «сжимаются» компрессором, тихие поднимаются makeup-громкостью."""
import math
import struct
import wave
import pathlib

SR = 44100
DUR = 4.0
OUT = pathlib.Path(__file__).parent.parent / 'test' / 'test.wav'


def main():
    n = int(SR * DUR)
    frames = bytearray()
    for i in range(n):
        t = i / SR
        # 0.5 с громко (0.9), 0.5 с тихо (0.08) — чередуемся
        amp = 0.9 if int(t / 0.5) % 2 == 0 else 0.08
        v = amp * math.sin(2 * math.pi * 440 * t)
        s = int(max(-1.0, min(1.0, v)) * 32767)
        frames += struct.pack('<hh', s, s)
    with wave.open(str(OUT), 'wb') as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(bytes(frames))
    print('ok', OUT)


if __name__ == '__main__':
    main()
