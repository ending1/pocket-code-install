#!/data/data/com.termux/files/usr/bin/bash
# Pocket Code installer for Termux.
#
#   curl -fsSL https://raw.githubusercontent.com/ending1/pocket-code-install/main/install.sh | bash
#
# Installs proot Ubuntu, Node, git, ripgrep, Claude Code, the chosen developer tools and
# the Pocket Code bridge, then offers the app APK and the Claude login.
# Safe to run again: finished steps are skipped or redone harmlessly.
#
# Settings (environment variables, all optional):
#   POCKET_TOOLS    tools to add without asking, comma list: java21,java25,python,javals
#                   ("none" for none; javals = Java code completion in the editor, needs
#                   Java 21 or newer and adds java21 when no such JDK is chosen).
#                   Also accepted, for older apps and legacy projects (not in the menu):
#                   java8, and java6 = JDK 8 compiling for Java 6 (see java_setup).
#   POCKET_JDK_DEFAULT  JDK to make the default, e.g. 21. Without it a rerun keeps the
#                   current default, and a first install takes the newest JDK chosen.
#   POCKET_LSP=0    skip the Python/JavaScript language servers (editor code completion)
#   POCKET_YES=1    take the default answer for every question (no prompts)
#   POCKET_BASE     where the bridge files and APK are downloaded from
#   CLAUDE_VERSION  Claude Code version (the bridge is tested with the default)

# Script run inside Ubuntu (as root) after the JDK packages are installed.
# - `jdk` lists the JDKs and switches the default java/javac (mvn and ant follow it).
# - Java 6: no JDK 6 is built for ARM, so `javac6` compiles with JDK 8 for Java 6
#   (-source/-target 1.6) against the Java 6 class library (rt.jar etc. taken from
#   Azul Zulu 6, which only exists for x64; jar files are the same on every CPU).
# - Writes /root/.claude/pocket-tools.md, merged into CLAUDE.md, so Claude knows the setup.
java_setup() { cat <<'JAVA_SETUP'
set -e
arch=$(dpkg --print-architecture)
cat >/usr/local/bin/jdk <<'EOF'
#!/bin/sh
# jdk           list the installed JDKs
# jdk 21|25     make that JDK the default java/javac (mvn and ant use it too)
arch=$(dpkg --print-architecture)
if [ -z "$1" ]; then
  for d in /usr/lib/jvm/java-*-openjdk-$arch; do  # skip Ubuntu's java-1.8.0-... aliases
    [ -L "$d" ] || [ ! -x "$d/bin/javac" ] || echo "  $(basename "$d" | cut -d- -f2)   $d"
  done
  [ -f /opt/jdk6-api/bootclasspath ] && echo "  6   javac6 (JDK 8로 Java 6용 컴파일)"
  echo "현재 기본: $(readlink -f "$(command -v javac)" 2>/dev/null)"
  exit 0
fi
d=/usr/lib/jvm/java-$1-openjdk-$arch
[ -x "$d/bin/javac" ] || { echo "JDK $1 이(가) 설치되어 있지 않습니다. 설치 명령을 다시 실행해 추가하세요."; exit 1; }
for t in java javac jar javap javadoc; do
  p=$(update-alternatives --list "$t" 2>/dev/null | grep "^$d/" | head -1)
  [ -n "$p" ] && update-alternatives --set "$t" "$p" >/dev/null
done
echo "기본 JDK: $1 ($d)"
EOF
chmod 755 /usr/local/bin/jdk

if [ -n "$WANT_JDK6" ] && [ ! -f /opt/jdk6-api/bootclasspath ]; then
  url=https://cdn.azul.com/zulu/bin/zulu6.22.0.3-jdk6.0.119-linux_x64.tar.gz
  sum=dd4765b45d9f1fc319a6e5be0bbc79371582daa8fd77872d51072f16deca2625
  curl -fsSL --retry 3 -o /tmp/zulu6.tgz "$url"
  echo "$sum  /tmp/zulu6.tgz" | sha256sum -c -
  mkdir -p /opt/jdk6-api
  tar -xzf /tmp/zulu6.tgz -C /opt/jdk6-api --strip-components=3 --wildcards \
    '*/jre/lib/rt.jar' '*/jre/lib/jce.jar' '*/jre/lib/jsse.jar' '*/jre/lib/charsets.jar'
  rm -f /tmp/zulu6.tgz
  echo /opt/jdk6-api/rt.jar:/opt/jdk6-api/jce.jar:/opt/jdk6-api/jsse.jar:/opt/jdk6-api/charsets.jar >/opt/jdk6-api/bootclasspath
fi
if [ -f /opt/jdk6-api/bootclasspath ]; then
  cat >/usr/local/bin/javac6 <<'EOF'
#!/bin/sh
# javac for Java 6: JDK 8 compiler, Java 6 class files, checked against the Java 6 API.
j8=$(ls -d /usr/lib/jvm/java-8-openjdk-* 2>/dev/null | head -1)
[ -n "$j8" ] || { echo "JDK 8 이 필요합니다"; exit 1; }
exec "$j8/bin/javac" -source 1.6 -target 1.6 -bootclasspath "$(cat /opt/jdk6-api/bootclasspath)" "$@"
EOF
  chmod 755 /usr/local/bin/javac6
fi
if [ -n "$JDK_DEFAULT" ]; then
  /usr/local/bin/jdk "$JDK_DEFAULT" || { [ -n "$JDK_FALLBACK" ] && /usr/local/bin/jdk "$JDK_FALLBACK"; } || echo "warning: default JDK left as it is"
fi

jdks=$(for d in /usr/lib/jvm/java-*-openjdk-$arch; do [ -L "$d" ] || [ ! -x "$d/bin/javac" ] || basename "$d" | cut -d- -f2; done | sort -n | paste -sd, -)
cur=$(readlink -f "$(command -v javac)" 2>/dev/null | sed -n 's|.*/java-\([0-9]*\)-openjdk.*|\1|p')
mkdir -p /root/.claude
{
  echo '<!-- pocket-tools:begin -->'
  echo '## Java on this phone (written by the installer)'
  echo "- Installed JDKs: ${jdks:-none}; default now: ${cur:-none}. \`jdk\` lists them, \`jdk <version>\` (e.g. \`jdk 21\`) switches java/javac, which mvn and ant follow."
  command -v mvn >/dev/null && echo '- Maven is installed (`mvn`).'
  command -v ant >/dev/null && echo '- Ant is installed (`ant`).'
  if [ -f /opt/jdk6-api/bootclasspath ]; then
    echo '- Java 6 targets: no JDK 6 runs on this CPU. Compile with JDK 8 for Java 6 instead: `javac6` = JDK 8 javac with `-source 1.6 -target 1.6 -bootclasspath $(cat /opt/jdk6-api/bootclasspath)` (the Java 6 class library). In Ant, set source="1.6" target="1.6" and that bootclasspath on <javac>; in Maven, set source/target 1.6 and pass -bootclasspath through maven-compiler-plugin <compilerArgs>. Use JDK 8 (`jdk 8`) for the build. Check a class with `javap -v X.class | grep major` (50 = Java 6, 52 = Java 8). Tell the user that the final release build should still be done on the real JDK 6 build machine.'
  fi
  echo '<!-- pocket-tools:end -->'
} >/root/.claude/pocket-tools.md
JAVA_SETUP
}

# Script run inside Ubuntu (as root): language servers for the editor (code completion,
# explanations, error marks), in /root/.pocket-lsp where the bridge looks for them.
# Python and JavaScript/TypeScript always (npm, about 65MB); Java (Eclipse JDT LS, about
# 50MB, runs on Java 21) when WANT_JAVA_LS=1. Versions are pinned; a rerun skips what is there.
lsp_setup() { cat <<'LSP_SETUP'
set -e
L=/root/.pocket-lsp
mkdir -p "$L/node_modules"
cd "$L"
# Plain downloads from the npm registry, checked against the registry's sha512: npm
# itself trips over proot now and then (cache renames fail). None of these packages
# has dependencies; the bridge runs their files with node directly.
fetch_pkg() {  # name version sha512(base64)
  local n=$1 v=$2 sum=$3 tgz=/tmp/pocket-lsp-$1.tgz got
  curl -fsSL --retry 3 -o "$tgz" "https://registry.npmjs.org/$n/-/$n-$v.tgz"
  got=$(node -e 'process.stdout.write(require("crypto").createHash("sha512").update(require("fs").readFileSync(process.argv[1])).digest("base64"))' "$tgz")
  if [ "$got" != "$sum" ]; then echo "$n $v: checksum mismatch"; rm -f "$tgz"; return 1; fi
  rm -rf "node_modules/$n.new" && mkdir -p "node_modules/$n.new"
  tar xzf "$tgz" -C "node_modules/$n.new" --strip-components=1 --no-same-owner
  rm -rf "node_modules/$n" && mv "node_modules/$n.new" "node_modules/$n" && rm -f "$tgz"
}
# typescript-language-server 5 needs Node 20 or newer; older Node gets 4.x.
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [ "$NODE_MAJOR" -ge 20 ]; then TSLS="5.1.3 r+pAcYtWdN8tKlYZPwiiHNA2QPjXnI02NrW5Sf2cVM3TRtuQ3V9EKKwOxqwaQ0krsaEXk/CbN90I5erBuf84Vg=="
else TSLS="4.3.4 0pQ4ffAarsf10VwFhyyyqNJhuDd4r6f4dSsQN38WdbQ3WVxqi08p/bI//v1VnOV5CSVd4AeOUY/jfJYheHTQPQ=="; fi
WANT="pyright@1.1.414 typescript@5.9.3 typescript-language-server@${TSLS%% *}"
if [ "$(cat versions 2>/dev/null)" != "$WANT" ]; then
  rm -f versions
  fetch_pkg pyright 1.1.414 'FPZZb51jepDX4eP7TEYDeNFtmE3WgwkkEcJpvH3/QmUSsj0EAy3LXu+xB4T/FWDejtsXlCfFr/rbWFjwuwuXww=='
  fetch_pkg typescript 5.9.3 'jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw=='
  fetch_pkg typescript-language-server ${TSLS%% *} "${TSLS#* }"
  echo "$WANT" > versions
fi
echo "python/js language servers: $WANT"
if [ "${WANT_JAVA_LS:-}" = 1 ]; then
  # 1.61 is the last JDT LS that runs on Java 21 (1.62 and later need Java 25).
  JV=1.61.0-202609031315
  SHA=338e7e73d61836651ba2453919a0d34fa763eb4e7c03342092309bffb8934c64
  if [ "$(cat jdtls/pocket-version 2>/dev/null)" != "$JV" ]; then
    curl -fsSL --retry 3 -o /tmp/jdtls.tgz "https://download.eclipse.org/jdtls/milestones/${JV%%-*}/jdt-language-server-$JV.tar.gz"
    echo "$SHA  /tmp/jdtls.tgz" | sha256sum -c -
    rm -rf jdtls.new && mkdir jdtls.new && tar xzf /tmp/jdtls.tgz -C jdtls.new
    echo "$JV" > jdtls.new/pocket-version
    rm -rf jdtls && mv jdtls.new jdtls && rm -f /tmp/jdtls.tgz
  fi
  ls /usr/lib/jvm 2>/dev/null | grep -Eq '^java-(2[1-9]|[3-9][0-9])' || echo "warning: no Java 21 or newer in /usr/lib/jvm; the Java language server needs it"
  echo "java language server: $JV"
fi
LSP_SETUP
}

# Everything is inside main(), so a download cut short by the network runs nothing.
main() {
set -e
BASE=${POCKET_BASE:-https://raw.githubusercontent.com/ending1/pocket-code-install/main}
CLAUDE_VERSION=${CLAUDE_VERSION:-2.1.334}
TERMUX=/data/data/com.termux/files
export PREFIX=${PREFIX:-$TERMUX/usr}
export HOME=${HOME:-$TERMUX/home}
export PATH=$PREFIX/bin:$PATH
export TMPDIR=${TMPDIR:-$PREFIX/tmp}
export LANG=${LANG:-en_US.UTF-8}
LOG=$HOME/pocket-install.log
WORK=$TMPDIR/pocket-install

c_step=$'\e[1;36m'; c_ok=$'\e[1;32m'; c_err=$'\e[1;31m'; c_off=$'\e[0m'
step() { printf '\n%s[%s] %s%s\n' "$c_step" "$1" "$2" "$c_off"; echo "=== [$1] $2 $(date +%T)" >>"$LOG"; }
ok() { printf '%s  ✓ %s%s\n' "$c_ok" "$1" "$c_off"; }
fail() {
  printf '\n%s설치가 중간에 멈췄습니다: %s%s\n' "$c_err" "$1" "$c_off"
  echo "--- 로그 끝부분 ($LOG) ---"; tail -15 "$LOG" 2>/dev/null
  echo; echo "인터넷 연결을 확인한 뒤 같은 명령을 다시 실행하면 이어서 설치됩니다."
  exit 1
}
# Pause without external programs: during `pkg upgrade` the libraries of tools such as
# `sleep` are replaced mid-way, and running them then fails ("CANNOT LINK EXECUTABLE").
pause() { read -rt "$1" <> <(:) || :; }
# run "description" command...  (output goes to the log; shows a dot every few seconds)
run() {
  local what=$1; shift
  printf '  %s ' "$what"
  "$@" >>"$LOG" 2>&1 &
  local pid=$! n=0
  while kill -0 $pid 2>/dev/null; do pause 1; n=$((n + 1)); if [ $((n % 5)) -eq 0 ]; then printf '.'; fi; done
  if wait $pid; then printf ' %s완료%s\n' "$c_ok" "$c_off"; else printf '\n'; fail "$what"; fi
}
# Like run, but a failure only warns: for optional parts (the install goes on).
try_run() {
  local what=$1; shift
  printf '  %s ' "$what"
  "$@" >>"$LOG" 2>&1 &
  local pid=$! n=0
  while kill -0 $pid 2>/dev/null; do pause 1; n=$((n + 1)); if [ $((n % 5)) -eq 0 ]; then printf '.'; fi; done
  if wait $pid; then printf ' %s완료%s\n' "$c_ok" "$c_off"; else printf ' 건너뜀 (나중에 같은 명령으로 다시 시도, 기록: %s)\n' "$LOG"; fi
}
have_tty() { [ -r /dev/tty ] && [ -w /dev/tty ] && (exec </dev/tty) 2>/dev/null; }
ask() {  # ask "question" default(y/n) -> returns 0 for yes
  local q=$1 def=$2 a
  if [ "${POCKET_YES:-}" = 1 ]; then [ "$def" = y ]; return; fi  # take the default
  if ! have_tty; then [ "$def" = y ]; return; fi
  if [ "$def" = y ]; then printf '%s [Y/n] ' "$q" >/dev/tty; else printf '%s [y/N] ' "$q" >/dev/tty; fi
  read -r a </dev/tty || a=
  a=${a:-$def}
  case "$a" in [Yy]*|[Ee]*|네|예|응) return 0 ;; *) return 1 ;; esac
}
ub() { proot-distro login ubuntu -- "$@"; }
npm_claude_retry() { npm_claude || { echo "npm failed; retrying with a clean cache"; ub npm cache clean --force; npm_claude; }; }

if [ ! -d "$TERMUX/usr" ] || [ "$(id -u)" = 0 ]; then
  echo "이 스크립트는 Android의 Termux 앱 안에서 실행해야 합니다."; exit 1
fi
mkdir -p "$WORK"
echo "==== pocket-code install $(date)" >>"$LOG"
# Keep the CPU and network awake so the install goes on with the screen off. The lock is
# Termux-wide and the bridge keeps it while it runs, so release it at the end only if
# no bridge is running.
if command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock >/dev/null 2>&1; then
  trap 'pocket-bridge status >/dev/null 2>&1 || termux-wake-unlock >/dev/null 2>&1' EXIT
fi

cat <<'EOF'

  ==== Pocket Code 설치 ====
  Termux + Ubuntu + Claude Code
  10~20분 걸립니다. Wi-Fi 연결과 충전기를 권장합니다.
  화면을 꺼도 설치는 계속됩니다.
  ('백그라운드에서 항상 실행' 허용 창이 뜨면 [허용]을 누르세요)
EOF

# ---- 1. developer tools to add
TOOLS=${POCKET_TOOLS:-}
if [ -z "$TOOLS" ] && have_tty && [ "${POCKET_YES:-}" != 1 ]; then
  cat >/dev/tty <<'EOF'

기본으로 Node.js, git, ripgrep, Claude Code 가 설치됩니다.
추가로 설치할 개발 도구를 고르세요 (여러 개는 쉼표로, 예: 1,3)
  1) Java 21 (JDK, LTS) + Maven
  2) Java 25 (JDK, LTS) + Maven
  3) Python 3 (pip, venv)
  4) Java 코드 자동완성 (편집기용 언어 서버 약 50MB, Java가 없으면 1번 포함)
  0) 추가 없음
(JavaScript·TypeScript는 Node.js로 기본 설치되고, Python·JS·TS 코드 자동완성도 기본으로 들어갑니다)
EOF
  printf '번호 [0]: ' >/dev/tty
  read -r pick </dev/tty || pick=
  TOOLS=
  for n in $(echo "${pick:-0}" | tr ', ' '  '); do
    case "$n" in 1) TOOLS="$TOOLS,java21" ;; 2) TOOLS="$TOOLS,java25" ;;
      3) TOOLS="$TOOLS,python" ;; 4) TOOLS="$TOOLS,javals" ;; esac
  done
fi
case ",$TOOLS," in *,java6,*) TOOLS="$TOOLS,java8" ;; esac
# The Java language server runs on Java 21 or newer: add 21 unless one is chosen or installed.
# (A full JDK, not the Java 21 JRE that maven pulls in: the debugger needs javac.)
has_new_jdk() { ub sh -c 'for d in /usr/lib/jvm/java-*-openjdk-*; do v=${d#/usr/lib/jvm/java-}; v=${v%%-*}; [ -x "$d/bin/javac" ] && [ "$v" -ge 21 ] 2>/dev/null && exit 0; done; exit 1' >/dev/null 2>&1; }
case ",$TOOLS," in *,javals,*) case ",$TOOLS," in *,java21,*|*,java25,*) ;; *) has_new_jdk || TOOLS="$TOOLS,java21" ;; esac ;; esac
PKGS="nodejs npm git ripgrep curl ca-certificates"
case ",$TOOLS," in *,java8,*) PKGS="$PKGS openjdk-8-jdk-headless maven ant" ;; esac
case ",$TOOLS," in *,java21,*) PKGS="$PKGS openjdk-21-jdk-headless maven" ;; esac
case ",$TOOLS," in *,java25,*) PKGS="$PKGS openjdk-25-jdk-headless maven" ;; esac
case ",$TOOLS," in *,python,*) PKGS="$PKGS python3 python3-pip python3-venv" ;; esac
# Newest JDK chosen in this run; the default is settled after Ubuntu is there (step 3).
NEW_JDK=
for v in 8 21 25; do case ",$TOOLS," in *,java$v,*) NEW_JDK=$v ;; esac; done
case "${POCKET_JDK_DEFAULT:-}" in ''|*[!0-9]*) POCKET_JDK_DEFAULT= ;; esac
echo "  추가 도구: ${TOOLS#,}" | sed 's/: $/: 없음/'

# ---- 2. Termux
step 1/6 "Termux 설정과 패키지"
mkdir -p "$HOME/.termux"; touch "$HOME/.termux/termux.properties"
if ! grep -q '^allow-external-apps *= *true' "$HOME/.termux/termux.properties"; then
  sed -i '/^allow-external-apps/d' "$HOME/.termux/termux.properties"
  echo 'allow-external-apps = true' >>"$HOME/.termux/termux.properties"
fi
command -v termux-reload-settings >/dev/null && termux-reload-settings >/dev/null 2>&1 || true
ok "Pocket Code 앱이 Termux에 명령을 보낼 수 있게 허용"
export DEBIAN_FRONTEND=noninteractive
# A run cut off in the middle of an upgrade leaves packages half-configured; finish them first.
run "이전 설치 정리" dpkg --configure -a --force-confnew
run "패키지 목록 갱신" pkg update -y -o Dpkg::Options::=--force-confnew
run "Termux 업데이트" bash -c 'yes | pkg upgrade -y -o Dpkg::Options::=--force-confnew'
run "proot-distro 설치" pkg install -y proot-distro curl

# ---- 3. Ubuntu
step 2/6 "Ubuntu 설치"
if ub true >/dev/null 2>&1; then ok "이미 설치되어 있음"
else run "Ubuntu 내려받기 (약 100MB)" proot-distro install ubuntu; fi
# DNS: some mobile networks drop one of the two answers when IPv4 and IPv6 addresses are
# asked for at once, and every lookup then waits the 5 s timeout. single-request-reopen
# lets glibc notice the lost answer and ask again at once (the bridge launcher does the
# same on start, for phones installed before this).
ub sh -c '[ -f /etc/resolv.conf ] && [ ! -L /etc/resolv.conf ] && ! grep -q single-request /etc/resolv.conf && echo "options single-request-reopen" >>/etc/resolv.conf' >>"$LOG" 2>&1 || :

# ---- 4. tools inside Ubuntu
step 3/6 "개발 도구 설치 (Ubuntu 안)"
run "apt 목록 갱신" ub env DEBIAN_FRONTEND=noninteractive apt-get update -q
# Default JDK after this run: the one asked for, else the current default (a rerun, or the
# app adding a tool, must not switch it; installing a JDK can move java/javac in auto mode),
# else the newest JDK chosen now.
PREV_JDK=$(ub sh -c 'readlink -f "$(command -v javac)"' 2>/dev/null | sed -n 's|.*/java-\([0-9]*\)-openjdk.*|\1|p')
JDK_DEFAULT=${POCKET_JDK_DEFAULT:-${PREV_JDK:-$NEW_JDK}}
echo "  설치 목록: $PKGS" >>"$LOG"
run "Node, git$(case ",$TOOLS," in *java*) printf ', Java';; esac)$(case ",$TOOLS," in *python*) printf ', Python';; esac) 설치 (5~15분)" ub env DEBIAN_FRONTEND=noninteractive apt-get install -y -q $PKGS
if [ "$(ub claude --version 2>/dev/null | cut -d' ' -f1)" = "$CLAUDE_VERSION" ]; then ok "Claude Code $CLAUDE_VERSION 이미 설치됨"
else
  # npm's cache rename sometimes fails under proot (ENOENT); one retry with a clean cache fixes it.
  npm_claude() { ub npm install -g --no-fund --no-audit "@anthropic-ai/claude-code@$CLAUDE_VERSION"; }
  run "Claude Code $CLAUDE_VERSION 설치" npm_claude_retry
fi
if [ -n "$JDK_DEFAULT" ] || ub test -d /usr/lib/jvm; then
  java_setup >"$WORK/java-setup.sh"
  run "Java 설정 (jdk 전환 명령$(case ",$TOOLS," in *,java6,*) printf ', Java 6 API 약 65MB';; esac))" \
    proot-distro login ubuntu --bind "$WORK:/mnt/pw" -- env JDK_DEFAULT="$JDK_DEFAULT" JDK_FALLBACK="${PREV_JDK:-$NEW_JDK}" \
      WANT_JDK6="$(case ",$TOOLS," in *,java6,*) echo 1;; esac)" bash /mnt/pw/java-setup.sh
fi

if [ "${POCKET_LSP:-1}" != 0 ]; then
  WANT_JAVA_LS=
  case ",$TOOLS," in *,javals,*) WANT_JAVA_LS=1 ;; esac
  ub test -d /root/.pocket-lsp/jdtls && WANT_JAVA_LS=1  # keep an installed one up to date
  lsp_setup >"$WORK/lsp-setup.sh"
  try_run "코드 자동완성 언어 서버 (Python·JS$([ -n "$WANT_JAVA_LS" ] && printf ', Java'), 약 $([ -n "$WANT_JAVA_LS" ] && echo 115 || echo 65)MB)" \
    proot-distro login ubuntu --bind "$WORK:/mnt/pw" -- env WANT_JAVA_LS="$WANT_JAVA_LS" bash /mnt/pw/lsp-setup.sh
fi

# ---- 5. bridge
step 4/6 "Pocket 브리지 설치"
rm -rf "$WORK/pb"; mkdir -p "$WORK/pb"
# SHA256SUMS lists every bridge file with its hash; download each one and check them all.
curl -fsSL --retry 3 -o "$WORK/pb/SHA256SUMS" "$BASE/pocket-bridge/SHA256SUMS" >>"$LOG" 2>&1 || fail "브리지 파일 목록 내려받기"
for f in $(awk '{ sub(/^[*]/, "", $2); print $2 }' "$WORK/pb/SHA256SUMS"); do
  case "$f" in /*|*..*) fail "브리지 파일 목록이 이상합니다 ($f)" ;; esac
  mkdir -p "$(dirname "$WORK/pb/$f")"
  curl -fsSL --retry 3 -o "$WORK/pb/$f" "$BASE/pocket-bridge/$f" >>"$LOG" 2>&1 || fail "브리지 파일 내려받기 ($f)"
done
(cd "$WORK/pb" && sha256sum -c --quiet SHA256SUMS) >>"$LOG" 2>&1 || fail "브리지 파일 확인 (내려받은 파일이 손상됨, 다시 실행해 주세요)"
ok "브리지 파일 내려받음"
proot-distro login ubuntu --bind "$WORK/pb:/mnt/pb" -- env PB_BASE="$BASE" bash -c '
set -e
mkdir -p /root/pocket-bridge/ui /root/.claude /root/pocket-inbox
mkdir -p -m 700 /root/.pocket-bridge
# The update menu downloads from the same place this install came from.
if [ "$PB_BASE" = "https://raw.githubusercontent.com/ending1/pocket-code-install/main" ]; then rm -f /root/.pocket-bridge/update-base
else echo "$PB_BASE" > /root/.pocket-bridge/update-base; fi
cp /mnt/pb/server.js /mnt/pb/ctl.js /root/pocket-bridge/
cp -r /mnt/pb/ui /root/pocket-bridge/
if [ -d /mnt/pb/lib ]; then cp -r /mnt/pb/lib /root/pocket-bridge/; fi
[ -f /root/.claude/CLAUDE.md ] || cp /mnt/pb/claude-env/CLAUDE.md /root/.claude/CLAUDE.md
# Replace the generated tools section (written by the Java step) at the end of CLAUDE.md.
if [ -f /root/.claude/pocket-tools.md ]; then
  awk "/<!-- pocket-tools:begin -->/{s=1} !s{print} /<!-- pocket-tools:end -->/{s=0}" /root/.claude/CLAUDE.md >/tmp/claude-md
  cat /tmp/claude-md /root/.claude/pocket-tools.md >/root/.claude/CLAUDE.md
fi
' >>"$LOG" 2>&1 || fail "브리지 파일 복사"
cp "$WORK/pb/pocket-bridge.sh" "$PREFIX/bin/pocket-bridge"; chmod 755 "$PREFIX/bin/pocket-bridge"
run "브리지 시작" pocket-bridge restart

# ---- 6. phone storage, app, login (questions)
step 5/6 "휴대폰 연결"
if [ -d "$HOME/storage" ]; then ok "저장공간 권한 있음"
elif ask "휴대폰 저장공간(사진, 다운로드 폴더 등)을 Claude가 읽고 쓰게 할까요?" y; then
  echo "  잠시 후 뜨는 권한 창에서 [허용]을 눌러 주세요."
  termux-setup-storage >>"$LOG" 2>&1 || true
  # The bridge adds /sdcard as a root only if it can see it at start, so wait for the answer.
  n=0; while [ ! -d "$HOME/storage/shared" ] && [ $n -lt 60 ]; do pause 1; n=$((n + 1)); done
  if [ -d "$HOME/storage/shared" ]; then ok "저장공간 권한 허용됨"; else echo "  권한이 허용되지 않았습니다. 나중에 Termux에서 termux-setup-storage 를 실행하면 됩니다."; fi
  run "브리지 다시 시작" pocket-bridge restart
fi
has_app() { pm list packages 2>/dev/null | grep -qx 'package:com.pocketclaude.app'; }
if has_app && ! ask "Pocket Code 앱이 이미 있습니다. 최신 버전으로 다시 설치할까요?" n; then ok "Pocket Code 앱 설치되어 있음"
elif has_app || ask "Pocket Code 앱(APK)을 내려받아 설치할까요?" y; then
  if curl -fsSL --retry 3 -o "$HOME/PocketCode.apk" "$BASE/PocketCode.apk" >>"$LOG" 2>&1; then
    cat <<'EOF'
  - '출처를 알 수 없는 앱' 창이 뜨면 [설정] → 'Termux 허용'을 켜고 뒤로 오세요.
  - 설치 화면에서 [설치](이미 있으면 [업데이트])를 누르세요.
  - '다음으로 열기' 창이 뜨면 [패키지 설치 프로그램]을 고르세요.
EOF
    # Open the system installer directly: termux-open shows an 'Open with' chooser that lists
    # Termux itself, which is easy to pick by mistake. Fall back to termux-open.
    installer=$(pm list packages 2>/dev/null | grep -o 'com\.[a-z.]*\.packageinstaller$' | head -1)
    for try in 1 2 3; do
      if [ -z "$installer" ] || ! am start -a android.intent.action.VIEW -t application/vnd.android.package-archive \
          -d "content://com.termux.files$HOME/PocketCode.apk" -p "$installer" --grant-read-uri-permission >>"$LOG" 2>&1; then
        termux-open "$HOME/PocketCode.apk" >>"$LOG" 2>&1 || true
      fi
      # The installer screen is often closed after the 'unknown apps' setting is changed.
      ask "  앱 설치를 마쳤나요? (n 이면 설치 화면을 다시 엽니다)" y && break
    done
  else echo "  APK 내려받기 실패. 브라우저로 $BASE/PocketCode.apk 를 받아 설치하세요."; fi
fi

step 6/6 "Claude 로그인"
# The app has its own sign-in screen (bridge 0.8): no need to paste codes into Termux.
if ub test -s /root/.claude/.credentials.json; then ok "이미 로그인되어 있음"
else
  echo "  Pocket Code 앱을 열면 로그인 화면이 나옵니다. 앱에서 로그인하세요."
  echo "  (Termux에서 하려면:  proot-distro login ubuntu -- claude auth login)"
fi

printf '\n%s설치 완료!%s Pocket Code 앱을 열어 사용하세요.\n' "$c_ok" "$c_off"
echo "  - 브리지 관리: pocket-bridge start | stop | status"
echo "  - 도구 추가/업데이트: 같은 설치 명령을 다시 실행"
echo "  - 설치 기록: $LOG"
}
main "$@"
