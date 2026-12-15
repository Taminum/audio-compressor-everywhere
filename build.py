"""Сборка Audio Compressor Everywhere (Firefox-расширение и ACE Lite Userscript).

    python build.py               # dist/firefox
    python build.py --zip         # + ZIP и SHA-256 Firefox в dist-release/
    python build.py --userscript  # + dist/userscript (обратимый captureStream) и release .user.js/.sha256
"""
import hashlib
import json
import pathlib
import shutil
import sys
import zipfile

ROOT = pathlib.Path(__file__).parent
VERSION = json.loads((ROOT / 'src' / 'version.json').read_text(encoding='utf-8'))['version']
US_VERSION = json.loads((ROOT / 'src' / 'userscript' / 'version.json').read_text(encoding='utf-8'))['version']

CORE_FF = ['src/core/presets.js', 'src/core/settings.js', 'src/core/dsp.js', 'src/core/capture.js']
CORE_US = [
    'src/sites.js',
    'src/core/presets.js',
    'src/core/settings.js',
    'src/core/i18n.js',
    'src/core/dsp.js',
    'src/core/capture_lite.js',
    'src/userscript/storage.js',
]

OPEN = "(() => {\n'use strict';\n"
OPEN_US = "(() => {\n'use strict';\nconst module = undefined;\n"
CLOSE = "\n})();"


def read(p):
    return (ROOT / p).read_text(encoding='utf-8')


def firefox_bundle():
    b = OPEN + '\n'.join(read(p) for p in CORE_FF) + '\n' + read('src/adapter_firefox.js') + CLOSE
    return b.replace('__AC_VERSION__', VERSION)


def userscript_bundle():
    header = read('src/userscript/header.js').replace('__AC_US_VERSION__', US_VERSION)
    b = (
        header
        + '\n'
        + OPEN_US
        + '\n'.join(read(p) for p in CORE_US)
        + '\n'
        + read('src/userscript/adapter.js')
        + CLOSE
    )
    return b.replace('__AC_US_VERSION__', US_VERSION).replace('__AC_VERSION__', US_VERSION)


def write_manifest(dst, src_name, version):
    mf = json.loads(read(f'manifests/{src_name}'))
    mf['version'] = version
    (dst / 'manifest.json').write_text(
        json.dumps(mf, ensure_ascii=False, indent=2) + '\n', encoding='utf-8'
    )


def build_firefox():
    d = ROOT / 'dist' / 'firefox'
    if d.exists():
        shutil.rmtree(d)
    shutil.copytree(ROOT / 'src' / 'popup', d / 'popup')
    shutil.copytree(ROOT / 'src' / 'options', d / 'options')
    # i18n-словарь для попапа и настроек — тот же фрагмент ядра
    for sub in ('popup', 'options'):
        (d / sub / 'i18n.js').write_text(read('src/core/i18n.js'), encoding='utf-8')
    shutil.copytree(ROOT / 'icons', d / 'icons')
    shutil.copy(ROOT / 'src' / 'relay.js', d / 'relay.js')
    shutil.copy(ROOT / 'src' / 'sites.js', d / 'sites.js')
    shutil.copy(ROOT / 'src' / 'core' / 'presets.js', d / 'core_presets.js')
    shutil.copy(ROOT / 'src' / 'core' / 'settings.js', d / 'core_settings.js')
    shutil.copy(ROOT / 'src' / 'core' / 'dsp.js', d / 'core_dsp.js')
    shutil.copy(ROOT / 'src' / 'core' / 'mp4_audio_demux.js', d / 'mp4_audio_demux.js')
    shutil.copy(ROOT / 'src' / 'iso_audio_bg.js', d / 'iso_audio_bg.js')
    shutil.copy(ROOT / 'src' / 'iso_audio_worklet.js', d / 'iso_audio_worklet.js')
    shutil.copy(ROOT / 'src' / 'background.js', d / 'background.js')
    (d / 'engine.js').write_text(firefox_bundle(), encoding='utf-8')
    write_manifest(d, 'manifest.firefox.json', VERSION)
    print('built', d, VERSION)
    return d


def build_userscript():
    d = ROOT / 'dist' / 'userscript'
    if d.exists():
        shutil.rmtree(d)
    d.mkdir(parents=True)
    content = userscript_bundle()
    out_file = d / 'audio-compressor-lite.user.js'
    out_file.write_bytes(content.encode('utf-8'))
    sha = hashlib.sha256(out_file.read_bytes()).hexdigest()
    (d / 'audio-compressor-lite.user.js.sha256').write_text(
        f'{sha}  audio-compressor-lite.user.js\n', encoding='utf-8'
    )

    rel_dir = ROOT / 'dist-release'
    rel_dir.mkdir(exist_ok=True)
    rel_name = f'audio-compressor-lite-{US_VERSION}.user.js'
    rel_file = rel_dir / rel_name
    rel_file.write_bytes(out_file.read_bytes())
    (rel_dir / (rel_name + '.sha256')).write_text(f'{sha}  {rel_name}\n', encoding='utf-8')
    print('built', d, US_VERSION, 'sha256', sha)
    return d, out_file, sha


def make_zip(d):
    out_dir = ROOT / 'dist-release'
    out_dir.mkdir(exist_ok=True)
    zp = out_dir / f'audio-compressor-everywhere-{VERSION}-firefox.zip'
    files = sorted(p for p in d.rglob('*') if p.is_file())
    with zipfile.ZipFile(zp, 'w', zipfile.ZIP_DEFLATED) as z:
        for p in files:
            z.write(p, p.relative_to(d).as_posix())
    sha = hashlib.sha256(zp.read_bytes()).hexdigest()
    (out_dir / (zp.name + '.sha256')).write_text(f'{sha}  {zp.name}\n', encoding='utf-8')
    print('zip', zp, len(files), 'files')
    print('sha256', sha)
    return zp, sha


def main():
    d = build_firefox()
    if '--userscript' in sys.argv:
        _u, out_file, _sha = build_userscript()
        us = out_file.read_text(encoding='utf-8')
        assert f'@version      {US_VERSION}' in us, 'версия userscript не подставилась'
        assert '__AC_VERSION__' not in us and '__AC_US_VERSION__' not in us, 'остался плейсхолдер версии'
        for forbidden in (
            'createMediaElementSource',
            'MediaElementAudioSourceNode',
            'mozCaptureStream',
            'mozCaptureStreamUntilEnded',
            'GM_xmlhttpRequest',
            '@require',
            'browser.webRequest',
            'chrome.webRequest',
            'AudioWorkletNode',
            'AudioDecoder',
        ):
            assert forbidden not in us, f'запрещённый API в userscript: {forbidden}'
        for required in ('@inject-into  auto', '@match        *://*/*', '@grant        GM_getValue'):
            assert required in us, f'отсутствует заголовок {required}'
    if '--zip' in sys.argv:
        make_zip(d)
    # согласованность версий в артефактах
    mf = json.loads((d / 'manifest.json').read_text(encoding='utf-8'))
    assert mf['version'] == VERSION, 'версия не совпала в dist/firefox'
    eng = (d / 'engine.js').read_text(encoding='utf-8')
    assert f"const AC_VERSION = '{VERSION}'" in eng, 'версия движка не подставилась'
    assert 'createMediaElementSource' not in eng, 'в Firefox-движке не должно быть element-hook'
    assert 'MediaElementAudioSourceNode' not in eng, 'в Firefox-движке не должно быть element-hook'
    assert 'content_scripts' not in mf, 'статических content scripts быть не должно'
    assert '<all_urls>' not in json.loads((d / 'manifest.json').read_text(encoding='utf-8')).get('permissions', [])
    print('versions consistent:', VERSION)


if __name__ == '__main__':
    main()
