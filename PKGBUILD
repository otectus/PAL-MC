pkgname=pal-mc
pkgver=0.1.0
pkgrel=1
pkgdesc='PAL for Minecraft, a native Linux Minecraft modding and modpack engineering workspace'
arch=('x86_64' 'aarch64')
license=('custom' 'MIT' 'GPL-3.0-or-later' 'CC-BY-SA-4.0')
depends=('qt6-base' 'qt6-declarative' 'layer-shell-qt' 'nodejs>=24.22.0' 'hyprland' 'gtk3' 'xdg-utils' 'libnotify' 'grim' 'satty' 'systemd' 'openssl' 'python>=3.12')
makedepends=('cmake' 'ninja' 'npm')
optdepends=('codex: Codex sessions' 'claude-code: Claude Code sessions' 'antigravity: AntiGravity sessions'
            'bubblewrap: Workbench Code Lab and commands in isolation' 'ripgrep: Workbench regular-expression search'
            'python-numpy: Workbench Code Lab charts' 'python-matplotlib: Workbench Code Lab charts')
build() {
  npm ci --ignore-scripts --prefix "$startdir"
  cmake -S "$startdir" -B "$srcdir/build" -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr -DBUILD_TESTING=OFF
  cmake --build "$srcdir/build"
}
package() {
  DESTDIR="$pkgdir" cmake --install "$srcdir/build"
}
