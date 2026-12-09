'use strict';
// The demo world of the documentation screenshots: a small invented Node project (shop-cart) and what the fake models do in it.
// Everything here is made up. Nothing is read from this PC's own records.
const fs = require('fs'), path = require('path');

const CART_V1 = `// 장바구니 합계 계산
function subtotal(items) {
  return items.reduce((sum, item) => sum + item.price, 0);
}

function applyCoupon(total, coupon) {
  if (!coupon) return total;
  if (coupon.type === 'percent') return total - total * coupon.value / 100;
  return total - coupon.value;
}

function total(items, coupon) {
  return applyCoupon(subtotal(items), coupon);
}

module.exports = { subtotal, applyCoupon, total };
`;

const TEST_V1 = `const test = require('node:test');
const assert = require('node:assert');
const { subtotal, total } = require('../src/cart');

const items = [
  { name: '머그컵', price: 8000, qty: 2 },
  { name: '원두 200g', price: 12500, qty: 1 }
];

test('수량을 곱해 소계를 낸다', () => {
  assert.strictEqual(subtotal(items), 28500);
});

test('정률 쿠폰 10%', () => {
  assert.strictEqual(total(items, { type: 'percent', value: 10 }), 25650);
});
`;

const FILES = {
  'package.json': JSON.stringify({ name: 'shop-cart', version: '1.2.0', private: true, scripts: { test: 'node --test', coverage: 'node --test --experimental-test-coverage', 'deploy:staging': 'node scripts/deploy.js staging' }, dependencies: { 'payment-sdk': '^3.1.0', dayjs: '^1.11.10' } }, null, 2) + '\n',
  'src/cart.js': CART_V1,
  'src/payment.js': `const sdk = require('payment-sdk');\n\nasync function pay(order) {\n  return sdk.charge({ amount: order.total, currency: 'KRW' });\n}\n\nmodule.exports = { pay };\n`,
  'test/cart.test.js': TEST_V1,
  'README.md': '# shop-cart\n\n작은 쇼핑몰의 장바구니 계산 모듈입니다.\n',
  'scripts/deploy.js': `const target = process.argv[2];\nif (!process.env.STAGING_TOKEN) { console.error('STAGING_TOKEN 이 없습니다'); process.exit(1); }\nconsole.log('deploy to', target);\n`
};

const FIX_OLD = 'return items.reduce((sum, item) => sum + item.price, 0);';
const FIX_NEW = 'return items.reduce((sum, item) => sum + item.price * (item.qty ?? 1), 0);';

const TEST_FAIL = `▶ 수량을 곱해 소계를 낸다
  ✖ 수량을 곱해 소계를 낸다 (1.2ms)
    AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

    20500 !== 28500

▶ 정률 쿠폰 10%
  ✖ 정률 쿠폰 10% (0.4ms)
    AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

    18450 !== 25650

ℹ tests 2
ℹ pass 0
ℹ fail 2`;
const TEST_PASS = `✔ 수량을 곱해 소계를 낸다 (0.9ms)
✔ 정률 쿠폰 10% (0.3ms)
ℹ tests 2
ℹ pass 2
ℹ fail 0
ℹ duration_ms 48.1`;
const TEST_PASS5 = `✔ 수량을 곱해 소계를 낸다 (0.8ms)
✔ 정률 쿠폰 10% (0.3ms)
✔ 정액 쿠폰은 합계에서 뺀다 (0.2ms)
✔ 쿠폰이 합계보다 크면 0원 (0.2ms)
✔ 쿠폰이 없으면 그대로 (0.1ms)
ℹ tests 5
ℹ pass 5
ℹ fail 0
ℹ duration_ms 52.7`;

const COUPON_TEST = `const test = require('node:test');
const assert = require('node:assert');
const { applyCoupon } = require('../src/cart');

test('정액 쿠폰은 합계에서 뺀다', () => {
  assert.strictEqual(applyCoupon(30000, { type: 'amount', value: 5000 }), 25000);
});

test('쿠폰이 합계보다 크면 0원', () => {
  assert.strictEqual(applyCoupon(3000, { type: 'amount', value: 5000 }), 0);
});

test('쿠폰이 없으면 그대로', () => {
  assert.strictEqual(applyCoupon(30000, null), 30000);
});
`;

// Requests the seeding sends (the scenarios below match them by these texts).
const REQ = {
  fix: '장바구니 합계가 수량을 반영하지 않는 것 같아요. 원인을 찾아서 고쳐 주세요.',
  coupon: '할인 쿠폰 계산에도 테스트를 추가해 주세요. 쿠폰이 합계보다 크면 0원이 되게 해 주세요.',
  review: 'Codex에게 이번 변경을 검토받고 결과를 정리해 주세요.',
  rounding: '금액 반올림을 어디에서 하는 게 좋을지 각자 의견을 주세요. 코드는 고치지 마세요.',
  rounding2: '그럼 결제 직전에 정수 원 단위로 한 번만 반올림하는 쪽으로 정리해 주세요.',
  readme: 'README에 설치 방법과 테스트 실행 방법을 정리해 주세요.',
  readme2: '설치 절에 Node 24 이상이 필요하다고 덧붙여 주세요.',
  outdated: '결제 모듈 의존성 중에 오래된 것이 있는지 확인해 주세요.',
  deploy: '스테이징 서버에 배포 스크립트를 실행해 주세요.',
  csv: '주문 내역을 CSV로 내보내는 기능 초안을 만들어 주세요.',
  old: '예전 실험용 메모를 정리해 주세요.',
  coverage: '전체 테스트를 돌리고 커버리지 리포트를 만들어 주세요.',
  setting: '새 세션 기준을 40만 토큰으로 바꿔 주세요.',
  merge: '분기에서 고친 쿠폰 계산을 프로젝트 폴더에 합쳐 주세요.',
  running: '결제 실패 시 재시도 로직을 검토해 주세요.',
  changelog: '문서 폴더에 변경 기록(CHANGELOG.md)을 만들어 주세요. 최근 커밋을 참고해 주세요.',
  changelog2: 'README를 고치는 대화에 변경 기록을 만들었다고 알려 주세요.'
};

// a long command output (more than 3,000 characters), so the work record shows only its head and tail
const AREAS = ['장바구니', '쿠폰', '결제', '배송비', '주문 내역', '문서', '테스트', '빌드'];
const VERBS = ['합계 계산 정리', '경계값 테스트 추가', '오류 문구 다듬기', '설정 값 분리', '중복 코드 정리', '입력 검사 추가'];
const LONG_LOG = Array.from({ length: 120 }, (_, i) => {
  const h = (0x9f3a1c7 + i * 0x2b4d1).toString(16).slice(-7);
  return `${h} ${AREAS[i % AREAS.length]}: ${VERBS[(i * 5) % VERBS.length]} (#${210 - i})`;
}).join('\n');

function scenarios(project) {
  const P = rel => path.join(project, rel);
  return [
    { match: REQ.fix, agent: 'claude', steps: [
      { think: '합계 계산은 src/cart.js의 subtotal에서 하고 있을 것이다. 먼저 테스트를 돌려 실제로 틀리는지 확인한다.' },
      { grep: 'subtotal', path: 'src', out: 'src/cart.js:2:function subtotal(items) {\nsrc/cart.js:13:  return applyCoupon(subtotal(items), coupon);' },
      { read: 'src/cart.js' },
      { exec: 'npm test', desc: '테스트 실행', out: TEST_FAIL, code: 1, ms: 900 },
      { say: '원인을 찾았습니다. subtotal이 가격만 더하고 수량(qty)을 곱하지 않습니다. 고친 뒤 다시 테스트하겠습니다.' },
      { edit: 'src/cart.js', old: FIX_OLD, new: FIX_NEW },
      { exec: 'npm test', desc: '테스트 다시 실행', out: TEST_PASS, ms: 700 }
    ], answer: '원인은 `src/cart.js`의 `subtotal`이 **가격만 더하고 수량을 곱하지 않은 것**이었습니다.\n\n- 고친 곳: `sum + item.price` → `sum + item.price * (item.qty ?? 1)`\n- 수량이 없는 상품은 1개로 계산합니다.\n- `npm test` 2개 모두 통과했습니다.', usage: { input: 2400, output: 1300, cache: 38000 } },

    { match: REQ.coupon, agent: 'claude', steps: [
      { read: 'src/cart.js' },
      { edit: 'src/cart.js', old: '  return total - coupon.value;', new: '  return Math.max(0, total - coupon.value);' },
      { write: 'test/coupon.test.js', text: COUPON_TEST },
      { exec: 'npm test', desc: '테스트 실행', out: TEST_PASS5, ms: 800 }
    ], answer: '쿠폰 테스트 3개를 `test/coupon.test.js`에 추가했습니다.\n\n1. 정액 쿠폰은 합계에서 뺍니다.\n2. 쿠폰 금액이 합계보다 크면 **0원**이 됩니다(`Math.max(0, …)`로 고침).\n3. 쿠폰이 없으면 합계를 그대로 돌려줍니다.\n\n전체 5개 테스트가 통과했습니다.' },

    { match: REQ.review, agent: 'claude', steps: [
      { think: '변경 검토는 다른 모델이 보는 편이 낫다. Codex에게 읽기 전용으로 맡긴다.' },
      { delegate: 'codex', instruction: 'src/cart.js의 subtotal·applyCoupon 변경을 검토하고, 문제가 될 만한 점만 짧게 알려 줘.', permission: 'readonly' }
    ], answer: 'Codex의 검토 결과를 정리했습니다.\n\n- 수량 계산과 0원 하한은 문제없다고 봤습니다.\n- **정률 쿠폰은 소수점 원 단위가 생길 수 있어** 반올림 위치를 정해야 한다는 지적이 있었습니다.\n\n반올림 정책은 따로 정해 주시면 반영하겠습니다.' },
    { match: 'subtotal·applyCoupon 변경을 검토', agent: 'codex', steps: [
      { think: '두 함수의 경계값을 본다: 수량 없음, 쿠폰이 합계보다 큼, 정률 쿠폰의 소수점.' },
      { read: 'src/cart.js' },
      { exec: 'npm test', out: TEST_PASS5, ms: 600 }
    ], answer: '검토 결과\n- subtotal: qty가 없으면 1로 보는 처리 적절함\n- applyCoupon: 정액 쿠폰 0원 하한 적절함\n- 주의: 정률 쿠폰은 25650.5원처럼 소수가 나올 수 있음. 반올림 위치를 정할 것' },

    { match: REQ.rounding, agent: 'claude', steps: [{ think: '표시용 금액과 결제 금액이 달라지면 안 된다.' }], answer: '**결제 직전 한 번만** 반올림하는 것을 권합니다.\n\n- 상품별로 반올림하면 합계가 1~2원씩 어긋납니다.\n- `total()`이 마지막에 `Math.round`를 하고, 화면 표시는 그 값을 그대로 씁니다.' },
    { match: REQ.rounding2, agent: 'claude', steps: [{ wait: 2500 }, { think: 'Codex가 남긴 알림(SDK는 정수만 받음)을 반영한다.' }], answer: '정리하면 `total()` 끝에서 `Math.round`로 한 번만 반올림하고, 결제에는 그 정수를 넘깁니다. 상품별 금액은 반올림하지 않습니다.' },
    { match: REQ.rounding2, agent: 'codex', steps: [
      { note: '참고: payment-sdk는 정수 원 단위만 받습니다(소수를 넘기면 오류).' },
      { note: '테스트에 25650.5원 같은 경계값을 넣어 두면 좋겠습니다.' },
      { wait: 3500 }
    ], answer: '동의합니다. 반올림 규칙(사사오입)은 `ROUNDING` 상수로 두고 테스트에 경계값을 추가하는 것을 권합니다.' },
    { match: REQ.rounding, agent: 'codex', steps: [], answer: '- 결제 SDK가 정수만 받으므로 `total()`에서 반올림해 정수로 넘기는 게 안전합니다.\n- 반올림 방식(사사오입/내림)은 정책으로 정해 상수로 두세요.' },
    { match: REQ.rounding, agent: 'antigravity', steps: [{ think: '세금 계산이 붙을 경우까지 고려한다.' }], answer: '부가세를 따로 계산할 계획이 있다면 **세금 계산 뒤에** 반올림해야 합니다. 지금 구조라면 `total()` 끝에서 한 번 반올림하는 안에 동의합니다.' },

    { match: REQ.readme, agent: 'codex', steps: [
      { read: 'README.md' },
      { edit: 'README.md', old: '작은 쇼핑몰의 장바구니 계산 모듈입니다.\n', new: '작은 쇼핑몰의 장바구니 계산 모듈입니다.\n\n## 설치\n\n```\nnpm install\n```\n\n## 테스트\n\n```\nnpm test          # 단위 테스트\nnpm run coverage  # 커버리지 리포트\n```\n' },
      { exec: 'npm test', out: TEST_PASS5, ms: 600 }
    ], answer: 'README.md에 「설치」와 「테스트」 절을 추가했습니다. `npm test`로 확인했고 5개 모두 통과합니다.' },
    { match: REQ.readme2, agent: 'codex', steps: [
      { edit: 'README.md', old: '## 설치\n\n', new: '## 설치\n\nNode 24 이상이 필요합니다.\n\n' }
    ], answer: '「설치」 절 첫 줄에 Node 24 이상이 필요하다고 적었습니다.' },

    { match: REQ.outdated, agent: 'antigravity', steps: [
      { think: 'package.json의 dependencies를 보고 npm outdated로 최신 버전과 비교한다.' },
      { read: 'package.json' },
      { exec: 'npm outdated', out: 'Package      Current  Wanted  Latest  Location\npayment-sdk    3.1.0   3.4.2   4.0.1  node_modules/payment-sdk\ndayjs        1.11.10 1.11.13 1.11.13  node_modules/dayjs', code: 1, ms: 900 }
    ], answer: '오래된 의존성이 2개 있습니다.\n\n| 패키지 | 현재 | 범위 안 최신 | 최신 |\n|---|---|---|---|\n| payment-sdk | 3.1.0 | 3.4.2 | 4.0.1 |\n| dayjs | 1.11.10 | 1.11.13 | 1.11.13 |\n\n`payment-sdk` 4.x는 주 버전이 바뀌어 결제 호출 방식이 달라질 수 있으니 3.4.2까지만 올리는 것을 권합니다.' },

    { match: REQ.deploy, agent: 'codex', steps: [
      { exec: 'npm run deploy:staging', out: '> shop-cart@1.2.0 deploy:staging\n> node scripts/deploy.js staging\n\nSTAGING_TOKEN 이 없습니다', code: 1, ms: 700 }
    ], fail: 'stream disconnected before completion: 응답이 끊겼습니다 (재시도 5회 실패)' },

    { match: REQ.csv, agent: 'claude', steps: [
      { write: 'src/export.js', text: "// 주문 내역을 CSV 문자열로 바꾼다\nfunction toCsv(orders) {\n  const head = '주문번호,날짜,합계';\n  const rows = orders.map(o => [o.id, o.date, o.total].join(','));\n  return [head, ...rows].join('\\n');\n}\n\nmodule.exports = { toCsv };\n" }
    ], answer: '`src/export.js`에 `toCsv(orders)` 초안을 만들었습니다. 쉼표가 들어간 값의 따옴표 처리는 아직 없습니다.' },

    { match: REQ.old, agent: 'claude', steps: [], answer: '메모를 정리했습니다. 더 쓰지 않는 실험이라 대화는 숨겨 두셔도 됩니다.' },

    { match: REQ.coverage, agent: 'claude', steps: [
      { think: '커버리지 명령은 package.json의 coverage 스크립트를 쓴다.' },
      { ask: 'Bash', input: { command: 'npm run coverage', description: '테스트 커버리지 리포트 생성' }, then: 'ℹ start of coverage report\nℹ file        | line % | branch % | funcs %\nℹ src/cart.js |  100.00 |   100.00 |  100.00\nℹ end of coverage report' }
    ], answer: '커버리지 리포트를 만들었습니다. `src/cart.js`는 줄·분기·함수 모두 100%입니다.' },

    { match: REQ.setting, agent: 'claude', steps: [
      { settings: 'contextResetTokens', value: 400000 }
    ], answer: '새 세션 기준을 40만 토큰으로 바꿨습니다. 다음 턴부터 적용됩니다.' },

    { match: REQ.merge, agent: 'claude', steps: [
      { ask: '분기 합치기', input: { description: `Codex 분기 '쿠폰 하한 처리'을 이 폴더에 합칩니다: ${project}\n바뀌는 파일 2개: src/cart.js, test/coupon.test.js\n시험·보안·설정 파일 포함: test/coupon.test.js\n허용하면 구문·보안 검사와 (있으면) 시험을 거친 뒤 파일을 씁니다.`, branch: '5c1e9a40-2f7b-4d1a-9b8e-3a6f0c2d7e11', folder: project, files: ['src/cart.js', 'test/coupon.test.js'] } }
    ], answer: '분기를 합쳤습니다.' },

    { match: REQ.running, agent: 'claude', steps: [
      { think: '결제 재시도는 src/payment.js에 있다. 네트워크 오류와 카드 거절을 구분하는지 본다.' },
      { read: 'src/payment.js' },
      { grep: 'retry', path: 'src', out: '(일치 없음)' },
      { say: '재시도 로직이 아직 없습니다. 오류 종류별로 재시도 여부를 나누는 안을 정리하고 있습니다.' },
      { hold: 'running' }
    ], answer: '재시도 로직 검토를 마쳤습니다.' },

    { match: REQ.changelog, agent: 'claude', steps: [
      { exec: 'git -C ..\\shop-cart log --oneline -120', desc: '최근 커밋 목록', out: LONG_LOG, ms: 400 },
      { write: 'CHANGELOG.md', text: '# 변경 기록\n\n## 1.2.0\n\n- 장바구니 합계가 수량을 반영하도록 고침\n- 정액 쿠폰이 합계보다 크면 0원\n- README에 설치·테스트 방법 추가\n' }
    ], answer: '`CHANGELOG.md`를 만들었습니다. 최근 커밋 120개 가운데 사용자에게 보이는 변경 세 가지를 1.2.0 항목에 적었습니다.' },
    { match: REQ.changelog2, agent: 'claude', steps: [
      { note: 'shop-docs 폴더에 CHANGELOG.md를 만들었습니다. README의 설치 절 아래에서 이 파일로 링크해 주시면 좋겠습니다.', conversation: 'README 설치 안내' }
    ], answer: '「README 설치 안내」 대화에 알림을 남겼습니다. 그 대화의 다음 턴이 이 알림을 읽습니다.' },

    { match: '[자동 검토]', agent: 'claude', steps: [{ read: 'README.md' }], answer: '검토했습니다. 설치·테스트 절 모두 실제 스크립트와 맞습니다. 고칠 점 없습니다.' }
  ];
}

// a tiny picture to attach in the composer shot (a 2×2 PNG)
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNk+M/AwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');

function writeProject(project) {
  for (const [rel, text] of Object.entries(FILES)) {
    const f = path.join(project, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  const att = path.join(path.dirname(project), 'attach');
  fs.mkdirSync(att, { recursive: true });
  fs.writeFileSync(path.join(att, '장바구니-오류화면.png'), PNG);
  fs.writeFileSync(path.join(att, '주문-샘플.csv'), '주문번호,날짜,합계\nA-1001,2026-12-01,28500\n');
}

module.exports = { REQ, scenarios, writeProject };
