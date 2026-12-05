# Pocket Code 설치

안드로이드 휴대폰에서 Claude Code를 앱으로 쓰기 위한 설치 파일입니다.
(Termux 안의 Ubuntu에서 Claude Code가 돌고, Pocket Code 앱이 화면을 보여 줍니다.)
Anthropic과 관계없는 비공식 개인 프로젝트입니다.

## 가장 쉬운 방법: 앱부터 설치

1. 휴대폰 브라우저로 이 페이지를 열고 [`PocketCode.apk`](PocketCode.apk) → Download 를 눌러 설치합니다.
2. Pocket Code 앱을 열면 **설치 도우미**가 나옵니다.
   - [Termux 내려받아 설치] → 앱이 Termux를 받아 검사한 뒤 설치합니다.
   - [설치 명령 복사하고 Termux 열기] → Termux 화면을 길게 눌러 붙여넣기, Enter.
3. 설치가 끝나면 앱이 자동으로 연결됩니다. Java/Python은 나중에 앱의 **세션 → 개발 도구 관리**에서 추가할 수 있습니다.

## 직접 설치 (3단계)

**1. Termux 설치**
Play 스토어 버전은 오래되어 동작하지 않습니다. 아래에서 받으세요.
- GitHub: https://github.com/termux/termux-app/releases/latest → `termux-app_..._arm64-v8a.apk` (대부분의 휴대폰)
- 또는 F-Droid: https://f-droid.org/packages/com.termux/

**2. Termux를 열고 아래 한 줄을 붙여넣은 뒤 Enter**
(이 페이지를 휴대폰 브라우저로 열고 오른쪽 복사 버튼을 누르면 편합니다. Termux 화면을 길게 누르면 붙여넣기가 나옵니다.)

```
curl -fsSL https://raw.githubusercontent.com/jeyunoh/pocket-code-install/main/install.sh | bash
```

설치 중에 묻는 것:
- 추가 개발 도구 (여러 개는 `1,4`처럼 쉼표로)
  - `1` Java 8 + Maven + Ant
  - `2` Java 6 빌드 지원 (Java 8 포함, 아래 설명 참고)
  - `3` Java 21 + Maven
  - `4` Python 3
  - `0` 없음
- 휴대폰 저장공간 사용 허용 → 권한 창에서 [허용]
- Pocket Code 앱 설치 → 설치 화면에서 [설치]

**3. Pocket Code 앱 열기**
처음 열 때 "Termux 명령 실행" 권한을 묻습니다. [허용]을 누르세요.
로그인되어 있지 않으면 "Claude 계정" 화면이 바로 나옵니다. [Claude 구독으로 로그인] → [브라우저 열기]로 로그인하고, 브라우저에 나온 코드를 복사해 앱에 붙여 넣으면 끝입니다. 나중에는 왼쪽 메뉴 아래 "Claude 계정"에서 확인하거나 다시 로그인할 수 있습니다.

## 자주 묻는 것

- **중간에 멈췄어요** → 같은 명령을 다시 실행하면 이어서 설치됩니다. 기록은 Termux의 `~/pocket-install.log`에 있습니다.
- **도구를 나중에 추가하고 싶어요** → 같은 명령을 다시 실행하고 원하는 번호를 고르세요.
- **사진이나 파일을 보내고 싶어요** → 입력창 왼쪽 **＋** → 카메라 / 사진 / 파일. 사진은 줄여서 메시지와 함께 보내고(한 번에 8장까지), 다른 파일은 `~/pocket-inbox`에 올린 뒤 경로를 붙입니다.
- **앱과 브리지만 업데이트하고 싶어요** → 앱 왼쪽 메뉴 > **업데이트**(브리지 먼저, 그다음 앱). 또는 Termux에서 `pocket-bridge update`. apt나 개발 도구 설치는 다시 하지 않습니다. 이 메뉴는 앱 0.5.0·브리지 0.14.0부터 있습니다(그 전 버전이면 설치 명령을 한 번 더 실행하세요).
- **코드 자동완성** → 파일을 열고 **편집**을 누르면 Python·JavaScript/TypeScript는 자동완성, 설명(입력 중 목록 옆, 또는 편집 막대의 **ⓘ**), 오류 밑줄이 나옵니다(VS Code와 같은 언어 서버). Java는 설치 때 **5) Java 코드 자동완성**을 고르거나 앱 왼쪽 메뉴 > 개발 도구 관리에서 추가합니다(약 50MB, Java 21 포함, 첫 준비에 1~3분). 끄기: 편집기 ⋯ > 언어 서버.
- **음성 입력** → 입력창의 🎤를 누르고 말하면 글자로 채워집니다(휴대폰의 음성 인식 사용, 처음 한 번 마이크 권한을 묻습니다). 바로 보내지 않으니 확인하고 고친 뒤 보내세요. 인터넷이 없는 곳에서는 휴대폰 설정에서 한국어 오프라인 음성 인식을 받아 두면 됩니다.
- **브리지를 끄고 켜고 싶어요** → Termux에서 `pocket-bridge stop` / `pocket-bridge start` / `pocket-bridge status`
- **필요한 공간** → 기본 약 1.5GB, Java를 추가하면 약 0.5GB 더 필요합니다.
- **JDK 바꾸기** → Ubuntu 안에서 `jdk`(목록), `jdk 8` / `jdk 21`(전환). `mvn`, `ant`도 바뀐 JDK로 실행됩니다.
- **Java 6으로 빌드해야 해요** → 휴대폰(ARM)용 JDK 6은 존재하지 않습니다. 대신 JDK 8 컴파일러로 Java 6용 클래스(버전 50)를 만들고, JDK 6의 클래스 라이브러리(rt.jar)로 검사해 Java 7 이상의 API나 문법을 쓰면 오류가 나게 합니다. `javac6 Foo.java` 처럼 쓰고, Ant/Maven은 Claude에게 "Java 6용으로 빌드해 줘"라고 하면 설정해 줍니다. 최종 배포용 빌드는 기존 JDK 6 빌드 서버에서 하세요.
- **질문 없이 설치** → `curl -fsSL .../install.sh | POCKET_TOOLS=java21,python POCKET_YES=1 bash`

## 들어 있는 것

| 파일 | 내용 |
|---|---|
| `install.sh` | 설치 스크립트 |
| `bridge/` | 휴대폰 안에서 Claude Code와 앱을 이어 주는 서버(Node.js)와 화면 |
| `PocketCode.apk` | 안드로이드 앱 |

## 라이선스

[MIT](LICENSE). 이 저장소의 스크립트, 브리지, 앱은 자유롭게 쓰고 고치고 다시 배포할 수 있습니다.

Claude와 Claude Code는 Anthropic의 상표입니다. 이 프로젝트는 Anthropic과 관계없는 개인 프로젝트이며, Claude Code는 설치할 때 Anthropic이 배포하는 공식 CLI를 그대로 받아 씁니다.
