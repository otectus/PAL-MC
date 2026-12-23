#!/usr/bin/env python3
"""Install a built PAL for Minecraft under ~/.local, or stage it with --prefix."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--prefix', type=Path, default=Path.home() / '.local')
args = parser.parse_args()
repo = Path(__file__).resolve().parent.parent
prefix = args.prefix.resolve()
if any(character in str(prefix) for character in '\r\n'):
    parser.error('the installation path cannot contain a newline')
local = repo / '.local-deps/usr'
env = os.environ.copy()
cmake = shutil.which('cmake')
if not cmake:
    cmake = str(local / 'bin/cmake')
    env['LD_LIBRARY_PATH'] = str(local / 'lib') + ':' + env.get('LD_LIBRARY_PATH', '')
subprocess.run([cmake, '--install', str(repo / 'build'), '--prefix', str(prefix)], env=env, check=True)


def install_library(source, destination):
    with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as staged:
        temporary = Path(staged.name)
    try:
        shutil.copy2(source, temporary)
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)


if (local / 'lib/libLayerShellQtInterface.so.6').exists():
    (prefix / 'lib/pal-mc').mkdir(parents=True, exist_ok=True)
    install_library(local / 'lib/libLayerShellQtInterface.so.6', prefix / 'lib/pal-mc/libLayerShellQtInterface.so.6')
    plugins = prefix / 'lib/pal-mc/plugins/wayland-shell-integration'
    plugins.mkdir(parents=True, exist_ok=True)
    install_library(local / 'lib/qt6/plugins/wayland-shell-integration/liblayer-shell.so', plugins / 'liblayer-shell.so')


def desktop_quote(value):
    token = str(value).replace('\\', '\\\\').replace('"', '\\"').replace('`', '\\`').replace('$', '\\$').replace('%', '%%')
    return '"' + token.replace('\\', '\\\\') + '"'


launcher = prefix / 'bin/pal-mc'
command = desktop_quote(launcher)
if '%' in str(launcher) or '=' in str(launcher):
    command = '/usr/bin/bash ' + command
desktop = (repo / 'packaging/io.github.otectus.PALForMC.desktop').read_text().replace('Exec=pal-mc --show', 'Exec=' + command + ' --show')
(prefix / 'share/applications/io.github.otectus.PALForMC.desktop').write_text(desktop)
service_menu = prefix / 'share/kio/servicemenus/pal-mc-dolphin.desktop'
service_menu.write_text((repo / 'packaging/pal-mc-dolphin.desktop').read_text().replace(
    'Exec=pal-mc --new-conversation', 'Exec=' + command + ' --new-conversation'))
service_menu.chmod(0o755)

units = prefix / 'share/systemd/user'
units.mkdir(parents=True, exist_ok=True)
unit = (repo / 'packaging/pal-mc-broker.service').read_text()
broker = str(prefix / 'share/pal-mc/broker/main.ts').replace('$', '$$').replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%')
unit = unit.replace('/usr/share/pal-mc/broker/main.ts', '"' + broker + '"')
(units / 'pal-mc-broker.service').write_text(unit)
(prefix / 'lib/systemd/user/pal-mc-broker.service').write_text(unit)

if prefix == Path.home() / '.local':
    autostart = Path(os.environ.get('XDG_CONFIG_HOME', str(Path.home() / '.config'))) / 'autostart/io.github.otectus.PALForMC.desktop'
    if autostart.is_file():
        lines = autostart.read_text().splitlines()
        for index, line in enumerate(lines):
            key = line.partition('=')[0]
            if key in ('Exec', 'TryExec', 'Icon', 'Name'):
                lines[index] = {'Exec': 'Exec=' + command, 'TryExec': 'TryExec=' + str(launcher),
                                'Icon': 'Icon=pal-mc', 'Name': 'Name=PAL for Minecraft'}[key]
        autostart.write_text('\n'.join(lines) + '\n')
    subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
    for cmd in (['update-desktop-database', str(prefix / 'share/applications')],
                ['gtk-update-icon-cache', '-f', '-t', str(prefix / 'share/icons/hicolor')]):
        if shutil.which(cmd[0]):
            subprocess.run(cmd, check=True)
print(f'Installed PAL for Minecraft: {launcher}')
