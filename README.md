# Pocket Claude 설치

안드로이드 휴대폰에서 Claude Code를 앱으로 쓰기 위한 설치 파일입니다.
(Termux 안의 Ubuntu에서 Claude Code가 돌고, Pocket Claude 앱이 화면을 보여 줍니다.)

## 설치 (3단계)

**1. Termux 설치**
Play 스토어 버전은 오래되어 동작하지 않습니다. 아래에서 받으세요.
- GitHub: https://github.com/termux/termux-app/releases/latest → `termux-app_..._arm64-v8a.apk` (대부분의 휴대폰)
- 또는 F-Droid: https://f-droid.org/packages/com.termux/

**2. Termux를 열고 아래 한 줄을 붙여넣은 뒤 Enter**
(이 페이지를 휴대폰 브라우저로 열고 오른쪽 복사 버튼을 누르면 편합니다. Termux 화면을 길게 누르면 붙여넣기가 나옵니다.)

```
curl -fsSL https://raw.githubusercontent.com/jeyunoh/pocket-claude-install/main/install.sh | bash
```

설치 중에 묻는 것:
- 추가 개발 도구: `1` Java 21 + Maven, `2` Java 17 + Maven, `3` Python, `0` 없음 (여러 개는 `1,3`처럼)
- 휴대폰 저장공간 사용 허용 → 권한 창에서 [허용]
- Pocket Claude 앱 설치 → 설치 화면에서 [설치]
- Claude 로그인 → 나온 주소를 브라우저로 열어 로그인하고, 받은 코드를 Termux에 붙여넣기

**3. Pocket Claude 앱 열기**
처음 열 때 "Termux 명령 실행" 권한을 묻습니다. [허용]을 누르세요.

## 자주 묻는 것

- **중간에 멈췄어요** → 같은 명령을 다시 실행하면 이어서 설치됩니다. 기록은 Termux의 `~/pocket-install.log`에 있습니다.
- **도구를 나중에 추가하고 싶어요** → 같은 명령을 다시 실행하고 원하는 번호를 고르세요.
- **브리지를 끄고 켜고 싶어요** → Termux에서 `pocket-bridge stop` / `pocket-bridge start` / `pocket-bridge status`
- **필요한 공간** → 기본 약 1.5GB, Java를 추가하면 약 0.5GB 더 필요합니다.
- **질문 없이 설치** → `curl -fsSL .../install.sh | POCKET_TOOLS=java21,python POCKET_YES=1 bash`

## 들어 있는 것

| 파일 | 내용 |
|---|---|
| `install.sh` | 설치 스크립트 |
| `bridge/` | 휴대폰 안에서 Claude Code와 앱을 이어 주는 서버(Node.js)와 화면 |
| `PocketClaude.apk` | 안드로이드 앱 |
