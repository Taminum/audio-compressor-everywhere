"""Сборка из единого ядра (ТЗ §2): dist/chrome (MV3), dist/firefox (MV2),
dist/userscript. Версия — единственный источник истины src/version.json,
проверяется согласованность во всех артефактах."""
import json
import pathlib
import shutil

ROOT = pathlib.Path(__file__).parent
VERSION = json.loads((ROOT / 'src' / 'version.json').read_text(encoding='utf-8'))['version']

CORE = ['src/core/settings.js', 'src/core/i18n.js', 'src/core/engine.js']

OPEN = "(() => {\n'use strict';\n"
CLOSE = "\n})();"

GUARD_CHROME = "if (window.__acEngine) return;\nwindow.__acEngine = true;\n\n"
GUARD_USERSCRIPT = (
    "const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;\n"
    "if (W.__acEverywhere) return;\nW.__acEverywhere = true;\n\n"
)


def read(p):
    return (ROOT / p).read_text(encoding='utf-8')


def engine_bundle(guard, adapter):
    b = OPEN + guard + '\n'.join(read(p) for p in CORE) + '\n' + read(adapter) + CLOSE
    return b.replace('__AC_VERSION__', VERSION)


def userscript_bundle():
    header = read('src/userscript/header.js').replace('__AC_VERSION__', VERSION)
    b = (
        header
        + '\n'
        + OPEN
        + GUARD_USERSCRIPT
        + '\n'.join(read(p) for p in CORE)
        + '\n'
        + read('src/userscript/adapter.js')
        + CLOSE
    )
    return b.replace('__AC_VERSION__', VERSION)


def write_manifest(dst, src_name):
    mf = json.loads(read(f'manifests/{src_name}'))
    mf['version'] = VERSION
    (dst / 'manifest.json').write_text(
        json.dumps(mf, ensure_ascii=False, indent=2) + '\n', encoding='utf-8'
    )


def main():
    for dist, mf_name in (('dist/chrome', 'manifest.chrome.json'),
                          ('dist/firefox', 'manifest.firefox.json')):
        d = ROOT / dist
        if d.exists():
            shutil.rmtree(d)
        shutil.copytree(ROOT / 'src' / 'popup', d / 'popup')
        # i18n-словарь для попапа — тот же фрагмент ядра
        (d / 'popup' / 'i18n.js').write_text(read('src/core/i18n.js'), encoding='utf-8')
        shutil.copytree(ROOT / 'icons', d / 'icons')
        shutil.copy(ROOT / 'src' / 'relay.js', d / 'relay.js')
        shutil.copy(ROOT / 'src' / 'background.js', d / 'background.js')
        (d / 'engine.js').write_text(engine_bundle(GUARD_CHROME, 'src/engine.js'), encoding='utf-8')
        write_manifest(d, mf_name)
        print('built', d, VERSION)

    d = ROOT / 'dist' / 'userscript'
    if d.exists():
        shutil.rmtree(d)
    d.mkdir(parents=True)
    (d / 'audio-compressor.user.js').write_text(userscript_bundle(), encoding='utf-8')
    print('built', d, VERSION)

    # согласованность версий во всех артефактах (ТЗ §5, CI-проверка)
    us = (d / 'audio-compressor.user.js').read_text(encoding='utf-8')
    assert f'@version      {VERSION}' in us, 'версия userscript не подставилась'
    for dist in ('dist/chrome', 'dist/firefox'):
        mf = json.loads((ROOT / dist / 'manifest.json').read_text(encoding='utf-8'))
        assert mf['version'] == VERSION, f'версия не совпала в {dist}'
    print('versions consistent:', VERSION)


if __name__ == '__main__':
    main()
