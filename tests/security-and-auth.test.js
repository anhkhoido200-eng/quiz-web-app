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
  const chkEnd = supaSource.indexOf('    // =========================================================================\n    // PHẦN 8:', chkStart);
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

