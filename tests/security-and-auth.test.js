const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
const root = path.resolve(__dirname, '..');
const renderSource = fs.readFileSync(path.join(root, 'assets', 'js', 'app-render.js'), 'utf8');
const accessSource = fs.readFileSync(path.join(root, 'assets', 'js', 'admin-access.js'), 'utf8');
function rpcBlock(name) {
  const sql = fs.readFileSync(path.join(root, 'supabase', 'sql', 'supabase_arena_setup.sql'), 'utf8');
  const at = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}`);
  assert.ok(at >= 0, `thiếu RPC ${name}`);
  const next = sql.indexOf('CREATE OR REPLACE FUNCTION public.', at + 10);
  return sql.slice(at, next < 0 ? undefined : next);
}

test('attrArg escape an toàn dữ liệu HTML/JS đặc biệt', () => {
  const window = {};
  runInNewContext(renderSource, { window });
  const { attrArg } = window.AppRender;
  const output = attrArg(`<script>alert('x')<\\/script> ' " \\ &`);
  assert.match(output, /^&#39;/);
  assert.equal(output.includes('<script'), false);
  assert.equal(output.includes('</script>'), false);
  assert.match(output, /&lt;|&gt;|&amp;|&quot;|&#39;/);
  assert.match(output, /\\\\/);
  assert.equal(attrArg(12), '12');
});

test('removeAdminIp dùng itemIndex/deviceCode và bảo vệ Master cùng IP', () => {
  assert.match(accessSource, /const targetIdx = itemIndex === -1 \? list\.findIndex\(matchesIdentifier\) : itemIndex/);
  assert.match(accessSource, /!matchesIdentifier\(list\[targetIdx\]\)/);
  assert.match(accessSource, /if \(isEntryMaster\(item\)\)/);
  assert.match(accessSource, /currentList\?\.\[targetIdx\] !== item/);
  const entries = [{ ip: '14.164.221.205', deviceCode: 'MASTER-1', isMaster: true }, { ip: '14.164.221.205', deviceCode: 'STUDENT-2' }];
  assert.equal(entries[1].ip, entries[0].ip); assert.notEqual(entries[1].deviceCode, entries[0].deviceCode);
});

test('admin.html bỏ nút Khóa Master và app.js chỉ nhận diện Admin theo mã máy', () => {
  const adminHtml = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
  const appSource = fs.readFileSync(path.join(root, 'assets', 'js', 'app.js'), 'utf8');
  assert.equal(adminHtml.includes('id="save-master-ip"'), false);

  const methodStart = appSource.indexOf('    hasAdminIpAccess() {');
  const methodEnd = appSource.indexOf('    async syncAdminIpsConfig()', methodStart);
  assert.ok(methodStart >= 0 && methodEnd > methodStart, 'thiếu hasAdminIpAccess trong app.js');
  const fnBody = appSource.slice(methodStart, methodEnd);
  const ctx = {
    localStorage: { getItem: () => '' },
    hasTokenRole: () => false,
    getOrCreateDeviceMachineCode: () => 'QM-OTHER9',
    deviceMachineCode: 'QM-OTHER9',
    clientIp: '14.164.221.205',
    masterAdminIp: '14.164.221.205',
    allowedAdminIps: ['14.164.221.205'],
    adminConfigAllowed: [{ ip: '14.164.221.205', deviceCode: 'QM-ADMIN1', token: '14.164.221.205-QM-ADMIN1' }]
  };
  const hasAdminIpAccess = new Function('localStorage', `return function ${fnBody.trim()}`)(ctx.localStorage).bind(ctx);
  assert.equal(hasAdminIpAccess(), false);
  ctx.getOrCreateDeviceMachineCode = () => 'QM-ADMIN1';
  ctx.deviceMachineCode = 'QM-ADMIN1';
  assert.equal(hasAdminIpAccess(), true);

  const supaSource = fs.readFileSync(path.join(root, 'assets', 'js', 'supabase.js'), 'utf8');
  const chkStart = supaSource.indexOf('    async checkIsAdminIp(ip, deviceCode = "") {');
  const chkEnd = supaSource.indexOf('// PHẦN 8:', chkStart);
  assert.ok(chkStart >= 0 && chkEnd > chkStart, 'thiếu checkIsAdminIp trong supabase.js');
  const chkBody = supaSource.slice(chkStart, chkEnd).replace(/^\s*async\s+/, 'async function ');
  assert.equal(chkBody.includes('config.masterIp'), false);
  assert.equal(chkBody.includes('config.ips.includes(cleanIp)'), false);
});

test('các RPC Arena yêu cầu token phiên và dùng IS DISTINCT FROM', () => {
  for (const name of ['arena_submit_answer', 'arena_log_violation', 'arena_finish_attempt']) {
    const block = rpcBlock(name);
    assert.match(block, /SESSION_TOKEN_REQUIRED/);
    assert.match(block, /IS DISTINCT FROM/);
  }
});

test('public_get_leaderboard_entries ẩn IP/session_id/__DETAIL__ và không còn fallback Vercel cũ', () => {
  const secSql = fs.readFileSync(path.join(root, 'supabase', 'sql', 'supabase_security_migration.sql'), 'utf8');
  const start = secSql.indexOf('CREATE OR REPLACE FUNCTION public.public_get_leaderboard_entries');
  assert.ok(start >= 0, 'thiếu RPC public_get_leaderboard_entries');
  const end = secSql.indexOf('$$;', start);
  const fnSql = secSql.slice(start, end);
  assert.match(fnSql, /SPLIT_PART\(COALESCE\(l\.score_summary,\s*''\),\s*E'\\n__DETAIL__:',\s*1\)/);
  assert.equal(/\bsession_id\b/i.test(fnSql), false);
  const selectPart = fnSql.slice(fnSql.indexOf('SELECT'), fnSql.indexOf('FROM public.quiz_logins'));
  assert.equal(/\bip_address\b/i.test(selectPart), false);

  const supaSource = fs.readFileSync(path.join(root, 'assets', 'js', 'supabase.js'), 'utf8');
  assert.match(supaSource, /public_get_leaderboard_entries/);
  assert.match(supaSource, /clearVerifyTokenCache\(\)/);
  assert.match(supaSource, /if \(cleanInputToken && this\.isSupabaseActive && this\.client\)/);

  for (const jsFile of ['admin.js', 'admin-access.js', 'app.js', 'supabase.js']) {
    const src = fs.readFileSync(path.join(root, 'assets', 'js', jsFile), 'utf8');
    assert.equal(src.includes('quiz-web-app-rosy.vercel.app'), false, `${jsFile} vẫn còn link Vercel cũ`);
  }
});

test('bootstrapAdmin tự lưu mã máy mới khi đã có cấu hình cũ (không gọi .catch trên PostgrestBuilder) và renderAdminAiMarkdown dựng bảng HTML an toàn', () => {
  const latestAccess = fs.readFileSync(path.join(root, 'assets', 'js', 'admin-access.js'), 'utf8');
  assert.match(latestAccess, /Thiết bị Admin \(Master\)/);
  assert.match(latestAccess, /ensureMasterDeviceSaved/);
  assert.equal(/\.rpc\([\s\S]{0,400}?\)\.catch\(/.test(latestAccess), false, 'PostgrestBuilder từ state.client.rpc() không có .catch()');

  const adminSrc = fs.readFileSync(path.join(root, 'assets', 'js', 'admin.js'), 'utf8');
  const fnStart = adminSrc.indexOf('    function renderAdminAiMarkdown(text) {');
  const fnEnd = adminSrc.indexOf('    async function aiSetRequireRename', fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart, 'thiếu renderAdminAiMarkdown');
  const esc = (v) => String(v ?? '').replace(/&(?!(?:amp|lt|gt|quot|#39|#x27);)|[<>'"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[ch]));
  const renderAdminAiMarkdown = new Function('esc', `return (${adminSrc.slice(fnStart, fnEnd).trim()})`)(esc);
  const html = renderAdminAiMarkdown('| Học sinh | Điểm |\n|---|---|\n| **Khôi** `<img onerror=1>` | 9.0 |');
  assert.match(html, /<table[\s>]/);
  assert.match(html, /<th[^>]*>Học sinh<\/th>/);
  assert.match(html, /<strong>Khôi<\/strong>/);
  assert.equal(html.includes('<img'), false);
});

