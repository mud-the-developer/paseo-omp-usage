# paseo-omp-usage

[English](README.md)

[Oh My Pi](https://github.com/can1357/oh-my-pi)(`omp`) 사용량을 위한 [Paseo](https://paseo.sh) 플러그인이다. Paseo 0.20은 OMP 로그인을 하나씩 보여 준다. 이 플러그인은 거기에 없는 부분을 더한다.

| 더하는 것 | 보이는 것 |
| --- | --- |
| 합친 카드 | 로그인이 둘 이상이면 `Codex (OMP)`와 `Claude (OMP)`에 `All N logins` 카드가 나온다. 로그인들의 평균 사용률과 가장 빠른 초기화 시각이다. |
| Antigravity 카드 | `Antigravity (OMP)`는 쿼터마다 한 줄만 보인다. Paseo의 카드는 함께 쓰는 쿼터를 모델마다 반복한다. |
| Codex 리셋권 | 설정 화면이 Codex 로그인마다 리셋권 개수와 다음 만료 시각을 만료가 가까운 순서로 보이고, 확인을 받은 뒤 하나를 쓴다. |

## 설치

플러그인은 격리 없이 도는 신뢰 코드다. 설치하기 전에 소스를 읽는다.

```sh
paseo plugin install git:mud-the-developer/paseo-omp-usage
paseo plugin ls
```

필요한 것:

- Paseo 0.20.1 이상, 데몬에서 플러그인을 켠 상태.
- 데몬의 명령 경로에 있는 `omp`, 보려는 공급자에 로그인한 상태. 플러그인은 셸 없이 `omp`를 띄우므로 Windows에서는 `omp.cmd`만으로는 안 되고 `omp.exe`가 있어야 한다.

## 사용

- **사용량 목록과 사이드바.** 카드는 Paseo의 사용량 목록에 나온다. 합친 창은 거기서 사이드바에 고정한다.
- **겹치는 Antigravity 카드 숨기기.** Paseo의 `Oh My Pi` 수집기도 Antigravity 카드를 계속 보인다. 앱의 사용량 메뉴에서 그 카드를 숨긴다.
- **리셋권.** 명령 센터에서 "Use a Codex saved reset"을 고르거나 Settings > Plugins에서 `OMP usage`의 설정을 연다. 쓴 리셋권은 되돌릴 수 없다.

## 합친 카드의 계산

길이가 같은 창은 한 창으로 묶는다. Claude의 Fable 주간 한도처럼 따로 세는 쿼터는 따로 둔다. 로그인마다 그 창에서 가장 많이 쓴 값을 하나씩 센다. 카드는 그 창을 보고한 로그인들의 평균을 보인다. Paseo가 반올림하므로 100%로 보여도 쿼터가 조금 남은 로그인이 있을 수 있다. 보고한 로그인이 더 적은 창은 카드의 `How it adds up` 값에 적힌다.

## 데이터

데몬은 `omp usage --json`을 실행하고 그 결과를 1분까지 다시 쓰며, 리셋권에는 `omp usage reset`을 실행한다. Paseo도 받은 보고를 몇 분 더 갖고 있는다. 플러그인은 자격 증명 파일을 읽지 않고 공급자에 직접 연결하지 않는다. 읽은 내용은 계정 이름까지 데몬에 연결된 Paseo 앱으로 간다.

## 개발

개발 도구에는 Node.js 22.13 또는 지원되는 상위 버전을 사용하세요(24.3 이상 권장).

```sh
npm install
npm run typecheck
npm test
paseo plugin install "$PWD" --id omp-usage
paseo plugin reload omp-usage
```

## 라이선스

MIT. `icons/`의 아이콘은 Paseo가 배포하는 것을 복사했다. [icons/LICENSE.paseo.txt](icons/LICENSE.paseo.txt)를 본다.
