'use strict';
// The actual Work history page and history route, isolated in a browser context.
// No production profile, shared logs, listening ports or model calls.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { chromium } = require('playwright-core');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../..'));
const { createHistoryRoutes } = require(path.join(root, 'src/server/history-routes'));
const web = name => fs.readFileSync(path.join(root, 'web', name), 'utf8');
const english = JSON.parse(web('i18n/en.json'));
const start = '2026-12-20T03:00:00.000Z', at = n => new Date(Date.parse(start) + n).toISOString();
const session = { root:'demo', name:'Cart review', agents:['claude', 'codex'], last_ts:at(90000) };
const other = { ...session, root:'other', name:'Other session' };
const pair = { kind:'question', number:1007, at:at(3000), answeredAt:at(3100),
  from:'Codex', to:'Claude', text:'Can a coupon make the price negative?', answer:'No. Clamp it to zero.' };
const base = { session_id:session.root, started:start, ts:at(60000), ok:true, request:'Review the price calculation.' };
const records = [
  { ...base, agent:'claude', jobId:'review', promptSource:{kind:'user'}, command:{mode:'auto'}, messages:[{ ...pair, incoming:true }], steps:[
    { kind:'think', detail:'Check the rounding rule.', at:10 },
    { kind:'tool', label:'UNRELATED TOOL', detail:'DO NOT INCLUDE' },
    { kind:'sum', label:'Reviewed totals.', at:30 },
    { kind:'say', detail:'<img src=x onerror=alert(1)> ' + 'sample '.repeat(400), at:50 },
    ...Array.from({length:501}, (_, i) => ({kind:'tool', label:'Tool ' + i})),
    ...Array.from({length:45}, (_, i) => ({kind:'say', detail:'Progress item ' + i, at:100+i})),
  ] },
  { ...base, agent:'codex', jobId:'worker', promptSource:{kind:'delegate', agent:'claude', number:44}, worker:{model:'demo-model', lead:'review', number:44,
    role:'Coupon review <img src=x onerror=alert(1)>', reason:'DO NOT INCLUDE'},
    messages:[{ ...pair, incoming:false }], steps:[] },
];
const deps = {
  json: (_res, status, data) => ({status, data}), workRemoteOk: () => true,
  conversations: { rootOf: x => x, membersOf: x => new Set([x]) },
  log: { isDeleted: () => false, getUsageLog: () => [], refresh() {}, cache:{entries:[
    { session_id:'demo', summary:'One note', role:'note', ts:at(2000), agent:'claude' },
  ]} },
  steps: { turnStepStore:{read:() => records, toolPage:()=>[]},
    turnStepsFor: ids => ids.has('demo') ? records.map(r => ({...r})) : [] },
  versions: { active:new Set(), conversationRuns: () => [] },
  jobs:new Map(), children:{},
};
const routes = createHistoryRoutes(deps);
const errors = [];
const version = '00000000-0000-4000-8000-000000000001';
async function check(browser, lang, width) {
  const page = await browser.newPage({ viewport:{width, height:780} });
  page.setDefaultTimeout(6000);
  page.on('pageerror', e => errors.push(e.message));
  let requests = 0, failOnce = false, detached = false, deleted = false, boundary;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()), p = url.pathname;
    const json = data => route.fulfill({ json:data });
    if (p === '/api/sessions') return json({sessions:[session,other]});
    if (p === '/api/work-versions/summary') return json({projects:[],bySession:{}});
    if (p === '/api/work-versions') return json([]);
    if (p === '/api/work-versions/' + version) return json({
      id:version, folder:'cart', events:[], started:start, status:'성공', detached,
      initial:{job:'review',root:'demo',agent:'claude',request:'[위임] '+base.request,materials:[],workflow:{promptSource:{kind:'user'}}},
      final:{session:'demo',ok:true,agent:'claude',answer:'Checked.',at:base.ts},
    });
    if (p === '/api/deleted') return json({deleted});
    if (p === '/api/entries') return json({entries:[]});
    if (p === '/api/files') return json({records:[]});
    if (p === '/api/steps') {
      if (url.searchParams.get('view') === 'highlights') {
        requests++;
        if (url.searchParams.get('offset') === '40') boundary = url.searchParams.get('through');
        if (failOnce) { failOnce = false; return route.fulfill({status:503, json:{error:'Retry'}}); }
        if (url.searchParams.get('q') === 'slow') await new Promise(r=>setTimeout(r,750));
      }
      const { status, data } = routes.matchRecords(url)({method:'GET'}, {}, url);
      return route.fulfill({status, json:data});
    }
    if (p === '/versions') return route.fulfill({contentType:'text/html; charset=utf-8', body:web('versions.html')});
    if (p === '/i18n.js') return route.fulfill({contentType:'application/javascript',
      body:'window.__I18N_BOOT=' + JSON.stringify({lang,dict:english}) + ';\n' + web('i18n.js')});
    if (/^\/(?:chat-ui|versions\/code-diff)\.(css|js)$/.test(p)) return route.fulfill({
      contentType:p.endsWith('.css')?'text/css':'application/javascript', body:web(path.basename(p))});
    return route.abort();
  });
  await page.goto('http://history.test/versions#c=demo');
  const collect = page.locator('#turnFilterBar .collect'), panel = page.locator('#highlightPanel');
  await collect.waitFor();
  assert.equal(await collect.innerText(), lang === 'ko' ? '질문·발언 모아보기' : 'Questions & updates');
  assert.equal(requests,0);
  // Identical task text must keep the two distinct authors across the real route and page.
  const direct = page.locator('#activityFeed [data-turn="review"][data-origin="user"] .activity-text > .who');
  const assigned = page.locator('#activityFeed [data-turn="worker"][data-origin="delegate"] .activity-text > .who');
  assert.equal(await direct.innerText(), (lang === 'ko' ? '사용자' : 'User') + ' → Claude');
  assert.equal(await assigned.innerText(), (lang === 'ko' ? 'AI 위임' : 'AI assignment') + ' · Claude #44 → Codex');
  const inline = page.locator('[data-turn="review"] .turn-highlights');
  await inline.locator('summary').click();
  await inline.locator('li[data-kind=think]').waitFor();
  assert.equal(await inline.locator('li').count(),40);
  await inline.locator('button[data-kind=qa]').click();
  await inline.locator('.response').waitFor();
  assert.equal(await inline.locator('li').count(),1);
  async function checkPeople(container) {
    const question = container.locator('li[data-kind=question]');
    assert.equal(await question.locator('.sender .tag.codex').innerText(),'Codex');
    assert.equal(await question.locator('.response .recipient .tag.claude').innerText(),'Claude');
    assert.match(await question.locator('.sender').innerText(),lang==='ko' ? /질문자/ : /Asked by/);
    assert.match(await question.locator('.sender').innerText(),lang==='ko' ? /하위 작업 #44/ : /Worker #44/);
    assert.match(await question.locator('.sender').innerText(),/Coupon review/);
    assert.match(await question.locator('.sender').innerText(),/demo-model/);
    assert.match(await question.locator('.recipient').innerText(),lang==='ko' ? /답변자/ : /Answered by/);
    assert.match(await question.locator('.recipient').innerText(),lang==='ko' ? /지휘 모델/ : /Lead model/);
    assert.equal(await question.locator('img, .sender .tag.claude').count(),0);
  }
  await checkPeople(inline);
  await collect.click();
  await panel.locator('.response').waitFor();
  assert.equal(await panel.locator('li').count(),40);
  assert.equal(await panel.locator('[data-kind=qa] .count').innerText(),'1');
  assert.equal(await panel.locator('[data-kind=worker] .count').innerText(),'2');
  assert.equal(await panel.locator('[data-kind=note] .count').innerText(),'1');
  assert.equal(await panel.locator('[data-kind=say] .count').innerText(),'46');
  assert.doesNotMatch(await panel.innerText(),/UNRELATED TOOL|DO NOT INCLUDE/);
  await panel.locator('.highlights > button').click();
  await panel.locator('.excerpt').waitFor();
  assert.ok(Number(boundary)>0);
  assert.equal(await panel.locator('li').count(),52);
  assert.equal(await panel.locator('img').count(),0);
  await panel.locator('.showall').click();
  assert.equal(await panel.locator('.excerpt').count(),0);
  const input = panel.locator('input');
  await input.fill('slow');
  await page.waitForRequest(r=>r.url().includes('q=slow'));
  await input.fill('#1007');
  await panel.locator('.response').waitFor();
  await page.waitForTimeout(900);
  assert.equal(await panel.locator('li').count(),1);
  assert.match(await panel.innerText(),/Clamp it to zero/);
  await checkPeople(panel);
  assert.ok(await page.evaluate(() => document.getElementById('scroll').scrollWidth <= document.getElementById('scroll').clientWidth + 1));
  if (lang === 'en') assert.doesNotMatch(await panel.innerText(),/[가-힣]/);
  await panel.locator('li button').first().click();
  assert.equal(await page.locator('#activityFeed .card').count(),1);
  assert.equal(await page.locator('#activityFeed .card').getAttribute('data-turn'),'review');
  await collect.click();
  assert.equal(await input.inputValue(),'#1007');
  await input.fill('coupon review');
  await page.waitForRequest(r=>r.url().includes('q=coupon+review'));
  await panel.locator('.response').waitFor();
  await checkPeople(panel);
  await input.fill('unmatched');
  await panel.locator('.empty').waitFor();
  await input.fill('');
  await panel.locator('.response').waitFor();
  failOnce = true;
  await panel.locator('button[data-kind=think]').click();
  await panel.locator('[role=status] button').click();
  await panel.locator('li[data-kind=think]').waitFor();
  assert.equal(await panel.locator('li').count(),1);
  await page.locator('#refresh').click();
  await panel.locator('li[data-kind=think]').waitFor();
  assert.equal(await panel.locator('button[data-kind=think]').getAttribute('aria-pressed'),'true');
  await page.reload();
  await panel.locator('.response').waitFor();
  if (width < 900) await page.locator('#sideToggle').click();
  await page.locator('#runAgent').selectOption('codex');
  if (width < 900) await page.locator('#sideClose').click();
  await panel.locator('li .sender .tag.codex').waitFor();
  // Selecting the worker excludes the lead's other activity, but the
  // worker's own question still identifies who answered it.
  await checkPeople(panel);
  assert.equal(await panel.locator('li:not([data-kind=question]) .tag.claude').count(),0);
  await page.evaluate(() => { location.hash='c=other'; });
  await panel.locator('.empty').waitFor();
  assert.doesNotMatch(await page.locator('#item').innerText(),/coupon|Clamp|Progress item/);
  await page.goto('http://history.test/versions?view=versions#'+version);
  assert.equal(await page.locator('#item .card.user[data-origin="user"] .who').innerText(),
    (lang === 'ko' ? '사용자' : 'User') + ' → Claude');
  await page.locator('.turn-highlights summary').click();
  await page.locator('.turn-highlights li[data-kind=think]').waitFor();
  await page.locator('.turn-highlights button[data-kind=qa]').click();
  await page.locator('.turn-highlights .response').waitFor();
  assert.match(await page.locator('.turn-highlights').innerText(),/Clamp it to zero/);
  await checkPeople(page.locator('.turn-highlights'));
  deleted = true;
  await page.reload();
  // The mobile banner hides the caption. Wait for the deletion check to
  // replace the link, then assert there is no disclosure even in the DOM.
  await page.locator('#item .banner > span.bs').waitFor({state:'attached'});
  assert.equal(await page.locator('#item .banner a[href*="#c="]').count(),0);
  assert.equal(await page.locator('.turn-highlights').count(),0);
  detached = true;
  await page.reload();
  await page.locator('.correction').waitFor();
  assert.equal(await page.locator('.turn-highlights').count(),0);
  assert.deepEqual(errors,[]);
  console.log('PASS',lang,width,'inline, collection, paging, search, retry, source, refresh, scope, project, deleted and detached');
  await page.close();
}
(async () => {
  const browser = await chromium.launch({ executablePath:process.env.CHROME_BIN, channel:process.env.CHROME_BIN?undefined:'chrome', headless:true });
  try { for (const lang of ['ko','en']) for (const width of [1366,390]) await check(browser,lang,width); }
  finally { await browser.close(); }
})().catch(e=>{console.error(e,errors);process.exitCode=1;});
