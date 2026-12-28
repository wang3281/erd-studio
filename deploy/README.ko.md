# 인터넷 배포

[English](README.md) | **한국어**

ERD Studio가 알파 단계에서 지원하는 배포 구성은 HTTPS reverse proxy 뒤에 정적 Vite 빌드와 Fastify/SQLite 프로세스 1개를 두는 방식입니다.

1. `client/`를 빌드하고 `client/dist/`를 nginx document root로 배포합니다.
2. `server/`를 빌드하고 loopback에서 비특권 서비스로 실행합니다. 프록시를 같은 컴퓨터에 둘 수 없다면 `TRUST_PROXY`에 그 주소를 적습니다. [리버스 프록시 뒤에서 실행하기](../server/README.ko.md#리버스-프록시-뒤에서-실행하기)를 참고하세요.
3. SQLite 데이터베이스는 소스 트리 밖에 저장하고 서비스 계정만 접근할 수 있도록 권한을 설정합니다. systemd unit은 `/var/lib/erd`에만 쓸 수 있으므로 함께 쓸 때는 `DB_PATH=/var/lib/erd/erd.db`를 지정합니다.
4. `NODE_ENV=production`, HTTPS `APP_BASE_URL`, `COOKIE_SECURE=true`를 설정합니다.
5. 저장된 모든 스키마를 의도적으로 공개하는 경우가 아니라면 `PROJECT_READ_ACCESS=private`을 유지합니다.
6. `nginx/erd.conf`의 모든 placeholder를 교체하고 신뢰할 수 있는 인증서를 설치한 뒤 `nginx -t`를 실행하세요. 검사가 성공한 경우에만 nginx를 reload합니다.

nginx 템플릿은 HSTS, 제한적인 CSP, frame 차단, content-type 보호 및 referrer/permissions 정책을 추가합니다. 외부 asset이나 analytics를 추가하기 전에 CSP를 검토하세요.

템플릿은 앱의 HTML, JavaScript, CSS, SVG 파일도 압축해서 보냅니다. `/api/`의 `gzip off`는 그대로 두세요. 압축된 응답의 크기로 그 안의 비밀정보를 알아낼 수 있기 때문입니다(BREACH).

저장소에는 실제 인프라 인증정보나 배포 증거가 포함되지 않습니다. 비공개 저장소를 공개하기 전에는 검증된 깨끗한 소스 트리를 새로운 공개 저장소에 squash commit으로 가져오세요. 비공개 저장소의 이력을 공개하면 안 됩니다. 공개 전에 archive에 로컬 데이터베이스, `.env` 파일, artifacts, 개인 하네스 파일 및 비밀정보가 없는지 검사하세요.
