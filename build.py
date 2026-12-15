"""Сборка Audio Compressor Everywhere для Firefox.

Собирает Firefox-расширение (обратимый captureStream-движок + опциональный
Isolated MP4 AudioWorklet/WebCodecs-конвейер) в dist/firefox и архив с
контрольной суммой в dist-release/. Userscript с историческим
element-hook-движком собирается только с --legacy и остаётся на 1.2.2;
сборка Chromium в ветке 2.x не поддерживается.

Версия — единственный источник истины src/version.json, проверяется
согласованность во всех артефактах.

    python build.py            # dist/firefox
    python build.py --zip      # + ZIP и SHA-256 в dist-release/
    python build.py --legacy   # + dist/userscript (1.2.2, исторический)
"""
import hashlib
import json
import pathlib
import shutil
import sys
import zipfile

ROOT = pathlib.Path(__file__).parent
VERSION = json.loads((ROOT / 'src' / 'version.json').read_text(encoding='utf-8'))['version']
LEGACY_VERSION = '1.2.2'  # userscript: старый движок, старая версия
CR_VERSION = json.loads((ROOT / 'src' / 'chromium' / 'version.json').read_text(encoding='utf-8'))['version']

CORE_FF = ['src/core/presets.js', 'src/core/settings.js', 'src/core/dsp.js', 'src/core/capture.js']
CORE_LEGACY = ['src/core/presets.js', 'src/core/settings.js', 'src/core/i18n.js', 'src/core/dsp.js', 'src/core/engine.js']

OPEN = "(() => {\n'use strict';\n"
CLOSE = "\n})();"

GUARD_USERSCRIPT = (
    "const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;\n"
    "if (W.__acEverywhere) return;\nW.__acEverywhere = true;\n\n"
)


def read(p):
    return (ROOT / p).read_text(encoding='utf-8')


def firefox_bundle():
    b = OPEN + '\n'.join(read(p) for p in CORE_FF) + '\n' + read('src/adapter_firefox.js') + CLOSE
    return b.replace('__AC_VERSION__', VERSION)


def userscript_bundle():
    header = read('src/userscript/header.js').replace('__AC_VERSION__', LEGACY_VERSION)
    b = (
        header
        + '\n'
        + OPEN
        + GUARD_USERSCRIPT
        + '\n'.join(read(p) for p in CORE_LEGACY)
        + '\n'
        + read('src/userscript/adapter.js')
        + CLOSE
    )
    return b.replace('__AC_VERSION__', LEGACY_VERSION)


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


def build_chromium():
    d = ROOT / 'dist' / 'chromium'
    if d.exists():
        shutil.rmtree(d)
    d.mkdir(parents=True)
    shutil.copytree(ROOT / 'icons', d / 'icons')
    shutil.copy(ROOT / 'src' / 'sites.js', d / 'sites.js')
    shutil.copy(ROOT / 'src' / 'core' / 'presets.js', d / 'core_presets.js')
    shutil.copy(ROOT / 'src' / 'core' / 'settings.js', d / 'core_settings.js')
    shutil.copy(ROOT / 'src' / 'core' / 'dsp.js', d / 'core_dsp.js')
    shutil.copy(ROOT / 'src' / 'chromium' / 'policy.js', d / 'chromium_policy.js')
    shutil.copy(ROOT / 'src' / 'chromium' / 'background.js', d / 'background.js')
    shutil.copy(ROOT / 'src' / 'chromium' / 'offscreen.html', d / 'offscreen.html')
    shutil.copy(ROOT / 'src' / 'chromium' / 'offscreen.js', d / 'offscreen.js')

    shutil.copytree(ROOT / 'src' / 'chromium' / 'popup', d / 'popup')
    (d / 'popup' / 'base.css').write_text(read('src/popup/popup.css'), encoding='utf-8')
    (d / 'popup' / 'i18n.js').write_text(read('src/core/i18n.js'), encoding='utf-8')

    shutil.copytree(ROOT / 'src' / 'chromium' / 'options', d / 'options')
    (d / 'options' / 'base_opt.css').write_text(read('src/options/options.css'), encoding='utf-8')
    (d / 'options' / 'i18n.js').write_text(read('src/core/i18n.js'), encoding='utf-8')

    write_manifest(d, 'manifest.chrome.json', CR_VERSION)
    print('built', d, CR_VERSION, '(chromium-mv3)')
    return d


def build_userscript():
    d = ROOT / 'dist' / 'userscript'
    if d.exists():
        shutil.rmtree(d)
    d.mkdir(parents=True)
    (d / 'audio-compressor.user.js').write_text(userscript_bundle(), encoding='utf-8')
    print('built', d, LEGACY_VERSION, '(legacy)')
    return d


def make_zip(d, zip_name=None):
    out_dir = ROOT / 'dist-release'
    out_dir.mkdir(exist_ok=True)
    zp = out_dir / (zip_name or f'audio-compressor-everywhere-{VERSION}-firefox.zip')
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
    dc = None
    if '--chromium' in sys.argv:
        dc = build_chromium()
        cmf = json.loads((dc / 'manifest.json').read_text(encoding='utf-8'))
        assert cmf['version'] == CR_VERSION, 'версия не совпала в dist/chromium'
        assert cmf['manifest_version'] == 3
        assert 'host_permissions' not in cmf
        assert 'content_scripts' not in cmf
        perms = set(cmf.get('permissions', []))
        assert perms == {'tabCapture', 'activeTab', 'offscreen', 'storage'}, perms
        for jsf in dc.rglob('*.js'):
            txt = jsf.read_text(encoding='utf-8')
            assert 'createMediaElementSource' not in txt, f'запрещённый хук в {jsf}'
            assert 'MediaElementAudioSourceNode' not in txt, f'запрещённый хук в {jsf}'
    if '--legacy' in sys.argv:
        u = build_userscript()
        us = (u / 'audio-compressor.user.js').read_text(encoding='utf-8')
        assert f'@version      {LEGACY_VERSION}' in us, 'версия userscript не подставилась'
    if '--zip' in sys.argv:
        make_zip(d)
        if dc is not None:
            make_zip(dc, f'audio-compressor-everywhere-{CR_VERSION}-chromium-mv3.zip')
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
