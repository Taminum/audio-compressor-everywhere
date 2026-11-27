"""Сборка dist/chrome (MV3) и dist/firefox (MV2) из общих исходников."""
import shutil
import pathlib

ROOT = pathlib.Path(__file__).parent

BUILDS = [
    ('dist/chrome', 'manifest.chrome.json'),
    ('dist/firefox', 'manifest.firefox.json'),
]


def main():
    for dist, manifest in BUILDS:
        d = ROOT / dist
        if d.exists():
            shutil.rmtree(d)
        shutil.copytree(ROOT / 'src', d)
        shutil.copytree(ROOT / 'icons', d / 'icons')
        shutil.copy(ROOT / 'manifests' / manifest, d / 'manifest.json')
        print('built', d)


if __name__ == '__main__':
    main()
