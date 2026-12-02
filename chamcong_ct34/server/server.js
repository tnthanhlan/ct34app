const path = require('path');
const fs = require('fs');

/* Doc file options.json cua Home Assistant Add-on (neu co) va gan vao bien moi truong,
   de nguoi dung chi can dien trong tab Configuration cua add-on, khong can SSH/exec vao container. */
(function loadHaOptions(){
  const optPath = '/data/options.json';
  if (!fs.existsSync(optPath)) return;
  try{
    const opts = JSON.parse(fs.readFileSync(optPath, 'utf8'));
    if (opts.jwt_secret && !process.env.JWT_SECRET) process.env.JWT_SECRET = opts.jwt_secret;
    if (opts.export_dir && !process.env.EXPORT_DIR) process.env.EXPORT_DIR = opts.export_dir;
    if (opts.admin_password) process.env.SEED_ADMIN_PASSWORD = opts.admin_password;
    if (opts.user_password) process.env.SEED_USER_PASSWORD = opts.user_password;
    if (opts.port) process.env.PORT = String(opts.port);
    if (opts.onedrive_backup_enabled) process.env.ONEDRIVE_BACKUP_ENABLED = 'true';
    if (opts.onedrive_token) process.env.ONEDRIVE_TOKEN = opts.onedrive_token;
    if (opts.onedrive_remote_path) process.env.ONEDRIVE_REMOTE_PATH = opts.onedrive_remote_path;
    if (opts.onedrive_drive_id) process.env.ONEDRIVE_DRIVE_ID = opts.onedrive_drive_id;
    if (opts.onedrive_drive_type) process.env.ONEDRIVE_DRIVE_TYPE = opts.onedrive_drive_type;
    if (opts.ha_notify_service) process.env.HA_NOTIFY_SERVICE = opts.ha_notify_service;
  }catch(e){
    console.error('Không đọc được /data/options.json:', e.message);
  }
})();

const express = require('express');
const cookieParser = require('cookie-parser');
const cron = require('node-cron');
const ExcelJS = require('exceljs');
const http = require('http');

const { getDb, persist, listSnapshots, readSnapshot, defaultState, migrateEmployeeFields } = require('./db');
const {
  hashPassword, verifyPassword, issueToken, setSessionCookie, clearSessionCookie,
  requireAuth, requireAdmin
} = require('./auth');

const ADMIN_EMAIL = 'tnthanhlan@gmail.com';
const USER_EMAIL = 'doisuachuact34@gmail.com';

/* Tu dong tao 2 tai khoan Admin/User luc khoi dong lan dau, neu chua co ai trong DB
   va da nhap mat khau trong tab Configuration cua add-on (SEED_ADMIN_PASSWORD/SEED_USER_PASSWORD). */
(function autoSeedUsers(){
  const db = getDb();
  if (db.users.length > 0) return;
  const adminPass = process.env.SEED_ADMIN_PASSWORD;
  const userPass = process.env.SEED_USER_PASSWORD;
  if (!adminPass || !userPass) {
    console.warn('CHƯA CÓ TÀI KHOẢN NÀO và chưa cấu hình admin_password/user_password — vào tab Configuration của add-on để đặt mật khẩu, rồi khởi động lại add-on. Hoặc chạy "node seed.js" thủ công.');
    return;
  }
  db.users.push({ email: ADMIN_EMAIL, passwordHash: hashPassword(adminPass), role: 'admin' });
  db.users.push({ email: USER_EMAIL, passwordHash: hashPassword(userPass), role: 'user' });
  persist();
  console.log('✓ Đã tự tạo 2 tài khoản Admin/User từ cấu hình add-on.');
})();

const PORT = process.env.PORT || 8099;
const EXPORT_DIR = process.env.EXPORT_DIR || path.join(__dirname, '..', 'exports');
// Thu muc tren o NASDATA (mount qua "media:rw" trong config.yaml) - hoan toan tach biet voi /share va /data,
// them 1 lop bao ve nua phong khi rieng /share cung gap su co (vi du /share va /data cung nam chung 1 o dia goc).
const NASDATA_DIR = process.env.NASDATA_DIR || '/media/NASDATA/ct34_backups';

/* ---------------- Tu dong day file xuat len OneDrive (dung rclone) ----------------
   Muc dich: thay the hoan toan cach cu (may Windows dung Task Scheduler + Samba keo file ve -
   chi chay khi may do cung mang LAN voi Home Assistant). Cach nay HA tu day thang len OneDrive
   qua Internet ngay khi vua xuat file xong, khong phu thuoc may Windows nao ca, khong phu thuoc mang LAN.

   Cach lay ONEDRIVE_TOKEN (lam 1 lan duy nhat, tren may co trinh duyet - vi du chinh may Windows):
   1. Cai rclone tren may do: https://rclone.org/downloads/
   2. Mo PowerShell/CMD, chay:  rclone authorize "onedrive"
   3. Trinh duyet se mo ra, dang nhap dung tai khoan Microsoft dang chua thu muc Shared can day len.
   4. Sau khi dang nhap xong, terminal se in ra 1 doan JSON (bat dau bang {"access_token":...).
      Copy NGUYEN VAN doan JSON do (ca dau { va cuoi }), dan vao o "onedrive_token" trong tab
      Configuration cua add-on nay.
   5. Dien "onedrive_remote_path" = duong dan (tinh tu goc OneDrive) toi dung thu muc Shared do.
      Kiem tra truoc bang: rclone lsd onedrive: (roi lsd tiep vao tung cap) de biet chinh xac ten. */
const ONEDRIVE_ENABLED = process.env.ONEDRIVE_BACKUP_ENABLED === 'true';
const ONEDRIVE_REMOTE_PATH = process.env.ONEDRIVE_REMOTE_PATH || '';
const RCLONE_CONF_DIR = '/data/rclone';
const RCLONE_CONF_PATH = path.join(RCLONE_CONF_DIR, 'rclone.conf');
const ONEDRIVE_LOG = []; // vai dong log gan nhat, hien trong Admin de de kiem tra khong can SSH
function onedriveLog(msg) {
  const line = `${new Date().toLocaleString('vi-VN')} - ${msg}`;
  console.log('[onedrive]', msg);
  ONEDRIVE_LOG.unshift(line);
  if (ONEDRIVE_LOG.length > 30) ONEDRIVE_LOG.length = 30;
}
function setupRcloneConfig() {
  if (!ONEDRIVE_ENABLED) return false;
  const token = process.env.ONEDRIVE_TOKEN;
  if (!token) {
    onedriveLog('Đã bật "onedrive_backup_enabled" nhưng chưa dán "onedrive_token" trong Configuration — bỏ qua đồng bộ OneDrive.');
    return false;
  }
  if (!ONEDRIVE_REMOTE_PATH) {
    onedriveLog('Đã bật OneDrive nhưng chưa điền "onedrive_remote_path" — bỏ qua đồng bộ OneDrive.');
    return false;
  }
  const driveId = process.env.ONEDRIVE_DRIVE_ID;
  if (!driveId) {
    onedriveLog('Đã bật OneDrive nhưng chưa điền "onedrive_drive_id" (rclone bản mới bắt buộc phải có) — bỏ qua đồng bộ OneDrive.');
    return false;
  }
  const driveType = process.env.ONEDRIVE_DRIVE_TYPE || 'personal';
  try {
    if (!fs.existsSync(RCLONE_CONF_DIR)) fs.mkdirSync(RCLONE_CONF_DIR, { recursive: true });
    const confContent = `[onedrive]\ntype = onedrive\ntoken = ${token}\ndrive_id = ${driveId}\ndrive_type = ${driveType}\n`;
    fs.writeFileSync(RCLONE_CONF_PATH, confContent, { encoding: 'utf8', mode: 0o600 });
    onedriveLog('Đã sẵn sàng đồng bộ OneDrive (rclone.conf đã tạo).');
    return true;
  } catch (e) {
    onedriveLog('Không ghi được rclone.conf: ' + e.message);
    return false;
  }
}
const onedriveReady = setupRcloneConfig();
const { execFile } = require('child_process');
function syncFileToOnedrive(localFilePath) {
  if (!onedriveReady) return;
  if (!fs.existsSync(localFilePath)) return;
  const args = ['--config', RCLONE_CONF_PATH, 'copy', localFilePath, `onedrive:${ONEDRIVE_REMOTE_PATH}`, '--onedrive-no-versions'];
  execFile('rclone', args, { timeout: 120000 }, (err, stdout, stderr) => {
    if (err) {
      onedriveLog(`LỖI khi đồng bộ "${path.basename(localFilePath)}": ${(stderr || err.message).toString().split('\n')[0]}`);
    } else {
      onedriveLog(`Đã đồng bộ "${path.basename(localFilePath)}" lên OneDrive (${ONEDRIVE_REMOTE_PATH}).`);
    }
  });
}

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());

/* ---------------- Cac ham dung chung (khop cong thuc voi ban HTML truoc) ---------------- */
const CYCLE_TAM = ['X', 'X', '', 'X', 'X', 'XĐ', 'XĐ', ''];
const CYCLE_CA = ['K1', 'K1', '', 'K2', 'K2', 'KD', 'KD', ''];
const CODE_ORDER = ['', 'X', 'K1', 'K2', 'KD', 'XĐ', 'XL', 'XLĐ', 'K1L', 'K2L', 'KDL', 'F', 'L', 'DL', 'Rc', 'Ro', 'Ô', 'TS', 'TN', 'B', 'BL', 'CT'];
const WORK_CODES = ['X', 'XĐ', 'XL', 'XLĐ', 'K1', 'K2', 'KD', 'K1L', 'K2L', 'KDL'];

// Cac ngay nghi Le/Tet CO DINH hang nam theo Dieu 112 Bo luat Lao dong (ap dung tu dong moi nam, KHONG
// can nhap lai) - "fromYear" la nam dau tien quy dinh co hieu luc (bo trong = ap dung tu truoc den nay):
//  - 24/11 (Ngay Van hoa Viet Nam): theo Nghi quyet 28/2026/QH16, hieu luc tu 1/7/2026 -> 2026 la nam dau.
//  - 27/7 (Ngay Thuong binh, Liet si / Ngay To quoc tri an): bo sung vao Dieu 112 BLLD boi Luat sua doi
//    thong qua 21/11/2026, nhung luat co HIEU LUC TU 1/3/2027 -> nam dau nguoi lao dong duoc nghi huong
//    nguyen luong ngay nay la 2027 (27/7/2026 KHONG duoc tinh la ngay le).
// Cac ngay BIEN DOI moi nam (5 ngay Tet Nguyen Dan, Gio To Hung Vuong 10/3 am, ngay lien ke Quoc khanh do
// Chinh phu chon) KHONG the tinh cu dinh duoc - luu rieng trong state.holidays (xem ensureMonthsField),
// Admin bo sung qua tab "Ghi chu" khi co thong bao chinh thuc cho nam moi (thuong truoc 30/9 hang nam).
const FIXED_ANNUAL_HOLIDAYS = [
  { month: 1, day: 1, label: 'Tết Dương lịch' },
  { month: 4, day: 30, label: 'Ngày Giải phóng miền Nam, thống nhất đất nước' },
  { month: 5, day: 1, label: 'Ngày Quốc tế Lao động' },
  { month: 9, day: 2, label: 'Quốc khánh' },
  { month: 11, day: 24, label: 'Ngày Văn hóa Việt Nam', fromYear: 2026 },
  { month: 7, day: 27, label: 'Ngày Thương binh, Liệt sĩ (Ngày Tổ quốc tri ân)', fromYear: 2027 },
];
function fixedHolidayEntry(y, m, d) {
  return FIXED_ANNUAL_HOLIDAYS.find(h => h.month === (m + 1) && h.day === d && y >= (h.fromYear || 0)) || null;
}
function isHoliday(state, y, m, d) {
  const dateStr = fmtDate(y, m, d);
  if (state.holidays && state.holidays[dateStr]) return true;
  return !!fixedHolidayEntry(y, m, d);
}
function holidayLabel(state, y, m, d) {
  const dateStr = fmtDate(y, m, d);
  if (state.holidays && state.holidays[dateStr]) return state.holidays[dateStr];
  const f = fixedHolidayEntry(y, m, d);
  return f ? f.label : null;
}
// Quy doi ma lam viec binh thuong -> ma lam viec vao ngay Le/Tet (huong luong/phu cap cao hon) khi
// ngay do trung vao danh sach ngay nghi Le; ngay lam viec vao Le ma chua co ma rieng thi giu nguyen.
const HOLIDAY_WORK_MAP = { X: 'XL', 'XĐ': 'XLĐ', K1: 'K1L', K2: 'K2L', KD: 'KDL' };
function applyHolidayIfNeeded(state, y, m, d, code) {
  if (!isHoliday(state, y, m, d)) return code;
  if (HOLIDAY_WORK_MAP[code]) return HOLIDAY_WORK_MAP[code];
  if (code === '') return 'L';
  return code;
}
// Dung RIENG cho nhanh "tu tinh ma cua CHINH MINH" (khong phai dang di lam bu/doi ca cho ai) trong
// computeFinalCode. Nguoi Hanh chinh (emp.schedule==='HC') ngay thuong di lam van phong la ma 'X', nhung
// vao dung ngay Le thi van phong NGHI binh thuong nhu moi nguoi khac - KHONG duoc tu dong doi thanh 'XL'
// (tuc "di lam ngay Le") chi vi cong thuc chung coi 'X' la ma lam viec. Chi khi nao co PHAN CONG CU THE
// (ghi de tay o Bang Cong, hoac dang di lam bu ca cho ai do - nhanh do DA return truoc khi toi day roi,
// xem computeFinalCode) thi moi tinh la lam viec ngay Le. Nguoi CA/TAM (thuc su truc theo vong xoay ca,
// co the dung lich roi vao dung ngay Le) thi van giu nguyen cach tinh cu (doi X/K1/K2/KD -> ma Le tuong
// ung), vi ho thuc su co the phai lam viec dung hom do theo vong xoay, khac voi nguoi Hanh chinh.
function applyHolidayIfNeededSelf(state, y, m, d, code, emp) {
  if (!isHoliday(state, y, m, d)) return code;
  if (emp && emp.schedule === 'HC') return 'L';
  return applyHolidayIfNeeded(state, y, m, d, code);
}
// Cac ngay BIEN DOI da xac nhan (tra cuu thang 11/2026) cho rieng nam 2026 - chi seed 1 LAN DUY NHAT
// (xem seedDefaultHolidaysOnce) de khong "song lai" neu Admin sau nay xoa bot ngay nao do di.
const DEFAULT_HOLIDAYS_2026 = {
  '2026-02-16': 'Tết Nguyên Đán (29 Tết)',
  '2026-02-17': 'Tết Nguyên Đán (Mùng 1)',
  '2026-02-18': 'Tết Nguyên Đán (Mùng 2)',
  '2026-02-19': 'Tết Nguyên Đán (Mùng 3)',
  '2026-02-20': 'Tết Nguyên Đán (Mùng 4)',
  '2026-04-26': 'Giỗ Tổ Hùng Vương (10/3 âm lịch)',
  '2026-09-01': 'Quốc khánh (ngày liền kề)',
};
function seedDefaultHolidaysOnce(state) {
  if (!state.holidays) state.holidays = {};
  if (state.holidaysSeeded2026) return;
  Object.keys(DEFAULT_HOLIDAYS_2026).forEach(dateStr => {
    if (!state.holidays[dateStr]) state.holidays[dateStr] = DEFAULT_HOLIDAYS_2026[dateStr];
  });
  state.holidaysSeeded2026 = true;
}

function mod8(n) { return ((n % 8) + 8) % 8; }
function daysInMonth(y, m) { return new Date(y, m + 1, 0).getDate(); }
function fmtDate(y, m, d) { return y + '-' + String(m + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0'); }
function isKS(bac) { return (bac || '').toUpperCase().startsWith('KS'); }
// He so KPI (danh gia hieu qua cong viec hang thang) - chon o tab Common (cot "KPI", canh cot Phu cap
// them/5%). CHI la DU LIEU duoc LUU va HIEN THI LAI (o tab Bang Cong, tab Tong hop nam, va file Excel
// xuat ra) de anh Thanh dung tinh 1 KHOAN LUONG KHAC o NGOAI pham vi app nay - KHONG tu dong nhan/cong/
// tru vao bat ky cot tien/he so nao app nay dang tinh ("Muc luong", "He so luong chuc danh" van giu
// y nguyen cach tinh cu, khong bi KPI anh huong). Chua chon gi (du lieu cu truoc khi co tinh nang nay)
// mac dinh la 'A' - chi la gia tri hien thi mac dinh, khong mang y nghia "he so 1.0 ap dung vao dau" nua.
const KPI_LEVELS = [
  { code: 'A', heso: 1.0 },
  { code: 'B', heso: 0.8 },
  { code: 'C', heso: 0.5 },
  { code: 'KK', heso: 0.3 },
];
function kpiLabel(code) { const f = KPI_LEVELS.find(k => k.code === code) || KPI_LEVELS[0]; return `${f.code} (${f.heso.toFixed(1)})`; }
function monthKey(y, m) { return `${y}-${String(m + 1).padStart(2, '0')}`; }
// Nhan su co the "nghi viec" tu 1 thang nao do tro di (vd nghi huu, chuyen cong tac), danh dau bang
// truong leftAfter = "YYYY-MM" (THANG CUOI CUNG con lam viec). Tu thang NGAY SAU do tro di coi nhu
// khong con active nua: an khoi Common/Bang Cong/Cham cong/An ca (giu nguyen hang trong de khong lech
// vi tri cac dong khac), khong tinh vao luong/tong hop, khong con duoc tu dong xep ca bu. KHONG anh
// huong cac thang TRUOC do (van hien thi/tinh binh thuong) - dung dung "chi ap dung tu thang X tro di".
function isActiveInMonth(emp, y, m) {
  if (!emp.leftAfter) return true;
  return monthKey(y, m) <= emp.leftAfter;
}
// Dung sau moi lan THAY THE toan bo db.state (restore tu snapshot/backup/upload) - phong khi file
// phuc hoi la ban rat cu, tu truoc khi co tinh nang Common-theo-thang hoac phepOverrides, chua co du truong.
function ensureMonthsField(state) {
  if (!state.months) state.months = {};
  if (!state.monthlyAllowances) state.monthlyAllowances = {};
  if (!state.mealOverrides) state.mealOverrides = {};
  if (!state.phepOverrides) state.phepOverrides = {};
  if (!state.shiftReminders) state.shiftReminders = {};
  if (!state.holidays) state.holidays = {};
  // Chay o DAY (khong phai 1 lan rieng le luc khoi dong) de bat duoc CA truong hop phuc hoi lai 1 ban
  // backup/snapshot CU (tu truoc khi co ban fix nay) - moi lan state bi THAY THE toan bo deu tu dong
  // gop/don lai, khong bao gio de co che cu "song lai" ngoai y muon.
  migrateMonthlyAllowancesIntoMonths(state);
  migrateKpiDefaults(state);
  seedDefaultHolidaysOnce(state);
  return state;
}

// MOT LAN DUY NHAT (tu dong, moi lan ensureMonthsField chay): dam bao MOI nhan su - ca o goc
// state.employees (dung lam "hat giong" khi tao thang dau tien) lan trong tung thang cua state.months -
// co truong "kpi". Du lieu cu (truoc khi co tinh nang nay) chua tung co truong nay, gan mac dinh 'A'
// (he so 1.0) de KHONG tu dung lam giam luong da tinh cho ai ca, chi anh huong tu luc Admin thuc su
// vao tab Common chon lai muc KPI khac cho dung thang/dung nguoi.
function migrateKpiDefaults(state) {
  let count = 0;
  (state.employees || []).forEach(e => { if (e.kpi === undefined) { e.kpi = 'A'; count++; } });
  Object.keys(state.months || {}).forEach(key => {
    (state.months[key].employees || []).forEach(e => { if (e.kpi === undefined) { e.kpi = 'A'; count++; } });
  });
  if (count) {
    persist();
    console.log(`[migration] Đã gán mặc định KPI = A (hệ số 1.0) cho ${count} bản ghi nhân sự chưa có cột KPI.`);
  }
}

/* ---------------- Common (nhan su/Kip/bac luong/cai dat) tach rieng theo TUNG THANG ----------------
   Moi thang la 1 ban doc lap hoan toan trong state.months["YYYY-MM"]. Sua Common luc dang xem thang 9
   la ghi thang vao dung state.months["2026-09"] - KHONG THE dung cham gi den state.months["2026-07"]
   hay "2026-08" vi do la 2 object khac nhau hoan toan trong bo nho/tren dia. Nho vay khong con can
   co che "chot thang" nua - ban chat kien truc da tach roi, khong co gi de "ro ri" nguoc/xuoi ca.

   Thang nao lan dau duoc dung toi (xem/sua) se tu dong duoc TAO ra bang cach SAO CHEP tu thang GAN NHAT
   TRUOC DO da ton tai (copy-forward) - de nguoi dung khong phai nhap lai tu dau nhan su/Kip moi thang,
   chi can sua dung cho phan thay doi. CHI BAO GIO muon tu 1 thang o QUA KHU (hoac chinh no), KHONG BAO
   GIO muon "nguoc" tu 1 thang o TUONG LAI da lo duoc tao truoc (vi du admin mo thang 9 truoc, roi moi
   mo lai thang 8 - thang 8 phai lay hat giong goc, KHONG duoc lay nham cau hinh cua thang 9). Neu chua
   co thang nao truoc do ca (may moi/du lieu tu ban rat cu truoc khi co tinh nang nay), lay tam "hat giong"
   tu cac truong employees/kips/bacTable/settings o goc state. */
function getOrCreateMonthCommon(state, y, m) {
  if (!state.months) state.months = {};
  const key = monthKey(y, m);
  if (state.months[key]) return state.months[key];
  const keys = Object.keys(state.months).sort();
  let seedKey = null;
  for (const k of keys) { if (k <= key) seedKey = k; }
  const seed = seedKey ? state.months[seedKey] : {
    employees: state.employees, kips: state.kips, bacTable: state.bacTable, settings: state.settings
  };
  const created = JSON.parse(JSON.stringify(seed));
  state.months[key] = created;
  persist(); setImmediate(backupStateToShare);
  return created;
}

// MOT LAN DUY NHAT (tu dong, moi lan ensureMonthsField chay - xem goi o duoi): gop co che "de ghi de
// rieng theo thang" CU (state.monthlyAllowances - 1 map phang, tung ton tai SONG SONG voi Common-theo-
// thang) VAO DUNG common.employees[].allow cua thang tuong ung, roi XOA SACH map cu di.
// Ly do phai gop: 2 co che tung ton tai cung luc cho CUNG 1 thu (tick M3/+5%/-5%) - tab Common sua
// thang truc tiep tren common.employees[].allow, con tab Tong hop nam lai ghi vao state.monthlyAllowances
// rieng, va getEffectiveAllow (ban cu) LUON UU TIEN state.monthlyAllowances neu no co ton tai entry cho
// nhan su+thang do - du entry do CHUA CHAC khop voi lan tick GAN NHAT ben tab Common. Hau qua: tick M3 o
// tab Common co the bi "de de" vo hinh, khong bao gio hien ra Excel, neu truoc do tab Tong hop nam tung
// dung toi (du chi 1 lan, vd tick +-5%) cho dung nhan su/thang do. Gop vao common.employees[].allow (gia
// tri DANG CO HIEU LUC truoc khi gop, nen khong doi ket qua da tinh cho cac thang qua khu) la xong -
// tu nay CHI CON 1 noi luu duy nhat, ca 2 tab doc/ghi chung, khong con the lech nhau nua.
function migrateMonthlyAllowancesIntoMonths(state) {
  const keys = Object.keys(state.monthlyAllowances || {});
  if (!keys.length) return;
  let count = 0, skipped = 0;
  keys.forEach(key => {
    const m = key.match(/^(.+)_(\d{4})-(\d{2})$/);
    if (!m) { skipped++; return; }
    const [, empId, yStr, mStr] = m;
    const y = Number(yStr), mi = Number(mStr) - 1;
    const common = getOrCreateMonthCommon(state, y, mi);
    const emp = common.employees.find(e => e.id === empId);
    if (!emp) { skipped++; return; }
    const ov = state.monthlyAllowances[key];
    if (!emp.allow) emp.allow = { m3: false, pct5: false, neg5: false, ksg: false };
    emp.allow.m3 = !!ov.m3;
    emp.allow.pct5 = !!ov.pct5;
    emp.allow.neg5 = !!ov.neg5;
    count++;
  });
  state.monthlyAllowances = {};
  persist();
  console.log(`[migration] Đã gộp ${count} bản ghi đè M3/+5%/-5% riêng theo tháng (bỏ qua ${skipped} bản không khớp được nhân sự/tháng) vào đúng Common của từng tháng, rồi dọn sạch cơ chế cũ.`);
}

function daysSinceAnchor(common, y, m, d) {
  const anchor = new Date((common.settings.anchorDate || '2026-07-01') + 'T00:00:00');
  const dt = new Date(y, m, d);
  return Math.round((dt - anchor) / 86400000);
}
function resolvedOffset(common, emp) {
  if (emp.kipId) {
    const k = common.kips.find(x => x.id === emp.kipId);
    if (k) return Number(k.offset || 0);
  }
  return Number(emp.offset || 0);
}
function computeAutoCode(common, emp, y, m, d) {
  if (emp.schedule === 'HC') {
    const dow = new Date(y, m, d).getDay();
    return (dow === 0 || dow === 6) ? '' : 'X';
  }
  const idx = mod8(daysSinceAnchor(common, y, m, d) + resolvedOffset(common, emp));
  const useShiftCodes = (emp.schedule === 'CA') || (emp.schedule === 'TAM' && emp.kipId);
  return (useShiftCodes ? CYCLE_CA : CYCLE_TAM)[idx];
}
// Tim "doi tac" doi ca cho 1 nguoi trong 1 ngay, UU TIEN TUYET DOI cap nao ma NGUOI KIA dang nghi F
// THAT SU (chac chan MINH la nguoi di lam bu cho ho, bat ke thu tu 2 phan tu trong cap hay thu tu cap
// do trong mang swaps) - nho vay 1 nguoi co the VUA la "nguoi di lam bu" cho 1 nguoi dang nghi F, VUA
// duoc 1 nguoi thu 3 lam bu lai cho chinh minh (chuoi doi ca nhieu buoc, vd: A nghi F -> B bu cho A ->
// C bu lai ca goc cua B), khong con bi gioi han "1 nguoi chi doi ca duoc 1 lan/ngay" nhu truoc. Neu
// khong cap nao co ben kia dang nghi F (doi ca TU NGUYEN giua 2 nguoi dang di lam binh thuong, khong ai
// vang mat) thi lay cap DAU TIEN lien quan, cho ca 2 ben cung thay ma cua nhau (dung hanh vi "doi ca
// ngang hang" truyen thong, khong doi khac so voi truoc).
function resolveSwapPartnerId(reg, empId) {
  if (!reg || !reg.swaps) return null;
  const relevant = reg.swaps.filter(p => p[0] === empId || p[1] === empId);
  if (!relevant.length) return null;
  for (const p of relevant) {
    const otherId = p[0] === empId ? p[1] : p[0];
    if (reg.phep && reg.phep.includes(otherId)) return otherId;
  }
  const p = relevant[0];
  return p[0] === empId ? p[1] : p[0];
}
function computeFinalCode(state, common, emp, y, m, d) {
  const dateStr = fmtDate(y, m, d);
  const manual = state.grid[emp.id] && state.grid[emp.id][dateStr];
  // '.' la "da ghi de tay thanh TRONG/khong tinh cong" ro rang - khac voi KHONG co ghi de gi (bo trong
  // state.grid, roi xuong tinh tu dong/phep/doi ca o duoi). Luu rieng ky hieu nay (thay vi chuoi rong)
  // vi chuoi rong da duoc dung de nghia "xoa ghi de" (xem setGridCode/route PUT /api/state/grid).
  if (manual) return manual === '.' ? '' : manual;
  const reg = state.registrations[dateStr];
  if (reg) {
    if (reg.phep && reg.phep.includes(emp.id)) return 'F';
    const partnerId = resolveSwapPartnerId(reg, emp.id);
    if (partnerId) {
      const partner = common.employees.find(e => e.id === partnerId);
      if (partner) return applyHolidayIfNeeded(state, y, m, d, computeAutoCode(common, partner, y, m, d));
    }
  }
  return applyHolidayIfNeededSelf(state, y, m, d, computeAutoCode(common, emp, y, m, d), emp);
}
// "allow" (M3/+5%/-5%/KSG) gio CHI con 1 nguon duy nhat: emp.allow cua DUNG thang dang xem (vi emp o
// day luon la 1 phan tu lay tu common.employees cua thang do - xem "Common theo tung thang" o tren).
// KHONG con co che de ghi de rieng nao khac nua (da gop/don vao migrateMonthlyAllowancesIntoMonths).
function getEffectiveAllow(emp) {
  return (emp && emp.allow) || { m3: false, pct5: false, neg5: false, ksg: false };
}

function employeePayroll(state, common, emp, y, m) {
  const bacEntry = common.bacTable.find(b => b[0] === emp.bac);
  const heso = bacEntry ? bacEntry[1] : 0;
  const mucLuong = common.settings.mucLuongToiThieu * heso;
  const phuCap = emp.phucap === 'catruong' ? common.settings.mucLuongToiThieu * common.settings.heSoTca
    : emp.phucap === 'totruong' ? common.settings.mucLuongToiThieu * common.settings.heSoTtruong : 0;
  const ks = isKS(emp.bac);
  const allow = getEffectiveAllow(emp);
  const hesoCDHieuLuc = Number(emp.hesoCD || 0)
    + (allow.m3 ? (ks ? 0.25 : 0.16) : 0)
    + (allow.pct5 ? (ks ? 0.16 : 0.13) : 0)
    - (allow.neg5 ? (ks ? 0.16 : 0.13) : 0)
    + (allow.ksg ? 0.3 : 0);
  // KPI (emp.kpi) KHONG dung o day - no la du lieu rieng de tinh 1 KHOAN LUONG KHAC (ngoai pham vi ham
  // nay), KHONG nhan vao "Muc luong"/"He so luong chuc danh" dang tinh trong ham nay. Ham nay gan nhu
  // NGUYEN VEN truoc khi co KPI, chi luu/hien thi emp.kpi rieng o cac bang (xem kpiLabel()).
  return { mucLuong, phuCap, tongLuongPhuCap: mucLuong + phuCap, hesoCDHieuLuc };
}

const XLS_BORDER = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
const XLS_WEEKEND_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDF3DC' } };
const XLS_HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F3F5' } };
const XLS_F_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFE08A' } };
const XLS_TOTAL_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF2' } };
// To vang nhat/chu do rieng cho ngay Le trong file Excel (khac mau voi XLS_F_FILL de phan biet nghi
// phep thuong voi nghi Le) - ap dung cho ca hang header (ngay nao la Le) lan cac o du lieu tung nguoi.
const XLS_HOLIDAY_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF6D8' } };
const XLS_HOLIDAY_FONT_COLOR = { argb: 'FFC0392B' };
const XLS_PHASE_LETTERS = ['S', 'S', '', 'C', 'C', 'Đ', 'Đ', ''];
const XLS_WEEKDAY_SHORT = ['CN', 'Thai', 'Tba', 'Ttư', 'Tnăm', 'Tsáu', 'Tbảy'];

function xlsFooterDateLine(y, m) {
  const now = new Date();
  return `Ngày ${String(now.getDate()).padStart(2, '0')} tháng ${String(now.getMonth() + 1).padStart(2, '0')} năm ${now.getFullYear()}`;
}

function xlsGroupedOrder(common, y, m) {
  const kipIds = new Set(common.kips.map(k => k.id));
  const toItem = (e) => isActiveInMonth(e, y, m) ? { type: 'emp', emp: e } : { type: 'blank' };
  const order = [];
  common.employees.filter(e => !e.kipId || !kipIds.has(e.kipId)).forEach(e => order.push(toItem(e)));
  common.kips.forEach((kip, i) => {
    order.push({ type: 'kip', kip });
    common.employees.filter(e => e.kipId === kip.id).forEach(e => order.push(toItem(e)));
  });
  return order;
}

function xlsApplyTitleBlock(ws, totalCols, titleText, subText) {
  ws.mergeCells(1, 1, 1, totalCols);
  const t = ws.getCell(1, 1);
  t.value = titleText;
  t.font = { name: 'Times New Roman', size: 16, bold: true };
  t.alignment = { vertical: 'middle', horizontal: 'center' };
  ws.getRow(1).height = 26;

  ws.mergeCells(2, 1, 2, totalCols);
  const s = ws.getCell(2, 1);
  s.value = subText;
  s.font = { name: 'Times New Roman', size: 12, bold: true };
  s.alignment = { vertical: 'middle', horizontal: 'center' };
  ws.getRow(2).height = 20;
}

function xlsApplyFooter(ws, totalCols, y, m) {
  const startRow = ws.rowCount + 2;
  // Dong ngay thang - can phai, chiem nua bang ben phai
  const half = Math.max(1, Math.floor(totalCols / 2));
  ws.mergeCells(startRow, half + 1, startRow, totalCols);
  const dateCell = ws.getCell(startRow, half + 1);
  dateCell.value = xlsFooterDateLine(y, m);
  dateCell.font = { name: 'Times New Roman', size: 12, italic: true };
  dateCell.alignment = { horizontal: 'center' };

  ws.mergeCells(startRow + 1, half + 1, startRow + 1, totalCols);
  const roleCell = ws.getCell(startRow + 1, half + 1);
  roleCell.value = 'Người lập';
  roleCell.font = { name: 'Times New Roman', size: 12, bold: true };
  roleCell.alignment = { horizontal: 'center' };

  ws.mergeCells(startRow + 4, half + 1, startRow + 4, totalCols);
  const nameCell = ws.getCell(startRow + 4, half + 1);
  nameCell.value = 'Trần Nam Thành';
  nameCell.font = { name: 'Times New Roman', size: 12, bold: true };
  nameCell.alignment = { horizontal: 'center' };
}

async function buildMonthWorkbook(state, y, m) {
  const common = getOrCreateMonthCommon(state, y, m);
  const nDays = daysInMonth(y, m);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(`Thang ${m + 1}-${y}`);

  const sumHeaders = ['Công', 'Ca 3', 'Lễ+phép', 'Du lịch', 'Bù lễ', 'Riêng lg', 'Ốm/TN/TS', 'Ca3 lễ', 'Phép', 'Lễ', 'Bù'];
  const totalCols = 5 + nDays + sumHeaders.length;

  xlsApplyTitleBlock(ws, totalCols,
    `BẢNG CHẤM CÔNG THÁNG ${String(m + 1).padStart(2, '0')}/${y}`,
    'ĐỘI SỬA CHỮA ĐIỆN CT34');

  // 2 dong header: dong thu trong tuan + dong so ngay (giong ban web)
  const dowRow = ['Nhân sự', 'Mức lương', 'Hệ số lương chức danh', 'KPI', 'Lý do hạ KPI'];
  const dayRow = ['', '', '', '', ''];
  for (let d = 1; d <= nDays; d++) {
    const dow = new Date(y, m, d).getDay();
    dowRow.push(XLS_WEEKDAY_SHORT[dow]);
    dayRow.push(d);
  }
  sumHeaders.forEach(h => { dowRow.push(h); dayRow.push(''); });
  const headerRow1 = ws.addRow(dowRow); // row 3
  const headerRow2 = ws.addRow(dayRow); // row 4
  // Merge doc 2 dong cho 5 cot dau va cac cot tong hop
  for (let c = 1; c <= 5; c++) ws.mergeCells(3, c, 4, c);
  for (let i = 0; i < sumHeaders.length; i++) ws.mergeCells(3, 5 + nDays + 1 + i, 4, 5 + nDays + 1 + i);

  const totals = { luong: 0, heso: 0, AJ: 0, AK: 0, AL: 0, AM: 0, AO: 0, AP: 0, AQ: 0, AR: 0, AU: 0, AV: 0, AW: 0 };

  xlsGroupedOrder(common, y, m).forEach(item => {
    if (item.type === 'kip') {
      const row = [item.kip.label, '', '', '', ''];
      for (let d = 1; d <= nDays; d++) {
        const idx = mod8(daysSinceAnchor(common, y, m, d) + Number(item.kip.offset || 0));
        row.push(XLS_PHASE_LETTERS[idx] || '·');
      }
      sumHeaders.forEach(() => row.push(''));
      const r = ws.addRow(row);
      r.eachCell({ includeEmpty: true }, (cell) => {
        cell.fill = XLS_HEADER_FILL;
        cell.font = { name: 'Times New Roman', size: 12, bold: true, color: { argb: 'FF2C5F7C' } };
      });
      return;
    }
    if (item.type === 'blank') {
      ws.addRow([]);
      return;
    }
    const emp = item.emp;
    const pay = employeePayroll(state, common, emp, y, m);
    const row = [emp.name, Math.round(pay.tongLuongPhuCap), Number(pay.hesoCDHieuLuc.toFixed(2)), kpiLabel(emp.kpi), emp.kpiLyDo || ''];
    const count = {}; CODE_ORDER.forEach(c => count[c] = 0);
    for (let d = 1; d <= nDays; d++) {
      const code = computeFinalCode(state, common, emp, y, m, d);
      count[code] = (count[code] || 0) + 1;
      row.push(code || '·');
    }
    const AJ = WORK_CODES.reduce((s, c) => s + count[c], 0);
    const AK = count['XĐ'] + count['KD'];
    const AL = count['L'] + count['F'] + count['XL'] + count['XLĐ'] + count['K1L'] + count['K2L'] + count['KDL'];
    const AM = count['DL'];
    const AO = count['XL'] + count['XLĐ'] + count['K1L'] + count['K2L'] + count['KDL'];
    const AP = count['Rc'];
    const AQ = count['Ô'] + count['TN'] + count['TS'];
    const AR = count['XLĐ'] + count['KDL'];
    const AU = count['F'];
    const AV = count['L'];
    const AW = count['B'] + count['BL'];
    row.push(AJ, AK, AL, AM, AO, AP, AQ, AR, AU, AV, AW);
    const r = ws.addRow(row);
    // To vang cac o F (uu tien hon ngay Le - xem vong lap dinh dang chung ben duoi, ap dung mau Le cho
    // CAC O CON LAI chua duoc to mau gi o day).
    for (let d = 1; d <= nDays; d++) {
      if (computeFinalCode(state, common, emp, y, m, d) === 'F') r.getCell(5 + d).fill = XLS_F_FILL;
    }

    totals.luong += pay.tongLuongPhuCap;
    totals.heso += pay.hesoCDHieuLuc;
    totals.AJ += AJ; totals.AK += AK; totals.AL += AL; totals.AM += AM; totals.AO += AO;
    totals.AP += AP; totals.AQ += AQ; totals.AR += AR; totals.AU += AU; totals.AV += AV; totals.AW += AW;
  });

  const totalRowArr = ['Tổng cộng', Math.round(totals.luong), Number(totals.heso.toFixed(2)), '', ''];
  for (let d = 1; d <= nDays; d++) totalRowArr.push('');
  totalRowArr.push(totals.AJ, totals.AK, totals.AL, totals.AM, totals.AO, totals.AP, totals.AQ, totals.AR, totals.AU, totals.AV, totals.AW);
  const totalRowRef = ws.addRow(totalRowArr);
  totalRowRef.eachCell({ includeEmpty: true }, (cell) => { cell.fill = XLS_TOTAL_FILL; });

  // Dinh dang chung: font, border, alignment, to nen cuoi tuan/ngay Le
  const lastRow = ws.rowCount;
  for (let r = 3; r <= lastRow; r++) {
    const row = ws.getRow(r);
    for (let c = 1; c <= totalCols; c++) {
      const cell = row.getCell(c);
      const isDayCol = c > 5 && c <= 5 + nDays;
      const d = isDayCol ? c - 5 : null;
      const hol = isDayCol ? isHoliday(state, y, m, d) : false;
      if (!cell.font) {
        cell.font = { name: 'Times New Roman', size: 12, bold: (r === 3 || r === 4 || r === lastRow) };
        // Chu do rieng cho ngay Le - CA hang header (r=3/4, de biet ngay nao la Le) LAN o du lieu tung
        // nguoi (tru o da to vang F o tren - nhan biet qua cell.fill da duoc gan XLS_F_FILL truoc do).
        if (hol && cell.fill !== XLS_F_FILL) cell.font.color = XLS_HOLIDAY_FONT_COLOR;
      } else {
        cell.font = Object.assign({ name: 'Times New Roman', size: 12 }, cell.font);
      }
      cell.border = XLS_BORDER;
      cell.alignment = { vertical: 'middle', horizontal: (c === 1 || c === 5) ? 'left' : (c === 2 ? 'right' : 'center') };
      // To nen ngay Le (vang nhat) UU TIEN hon cuoi tuan - giong ban web; o nao da to vang F roi thi giu nguyen.
      if (isDayCol) {
        if (hol && !cell.fill) cell.fill = XLS_HOLIDAY_FILL;
        else {
          const dow = new Date(y, m, d).getDay();
          if ((dow === 0 || dow === 6) && !cell.fill) cell.fill = XLS_WEEKEND_FILL;
        }
      }
      if ((r === 3 || r === 4) && !cell.fill) cell.fill = XLS_HEADER_FILL;
    }
  }

  ws.getColumn(1).width = 22;
  ws.getColumn(2).width = 13;
  ws.getColumn(3).width = 10;
  ws.getColumn(4).width = 8;
  ws.getColumn(5).width = 22;
  for (let d = 1; d <= nDays; d++) ws.getColumn(5 + d).width = 4.6;
  for (let i = 0; i < sumHeaders.length; i++) ws.getColumn(5 + nDays + 1 + i).width = 9;

  xlsApplyFooter(ws, totalCols, y, m);
  ws.views = [{ state: 'frozen', xSplit: 1, ySplit: 4 }];
  ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };

  // Them luon sheet "An ca" ngay ben canh trong CUNG 1 file - tai 1 lan la co ca 2, khong can tai rieng.
  await addMealSheet(wb, state, y, m);

  return wb;
}

// Them sheet "An ca" vao 1 workbook CO SAN (dung chung cho ca file rieng AnCa_*.xlsx va de
// nhung vao ngay trong file ChamCong_*.xlsx chinh, theo yeu cau cua anh Thanh - tai file thang
// la co luon 2 sheet, khong can tai rieng tung file nua).
async function addMealSheet(wb, state, y, m) {
  const common = getOrCreateMonthCommon(state, y, m);
  const nDays = daysInMonth(y, m);
  const ws = wb.addWorksheet(`AnCa ${m + 1}-${y}`);
  const totalCols = 6;

  xlsApplyTitleBlock(ws, totalCols,
    `BẢNG ĂN CA THÁNG ${String(m + 1).padStart(2, '0')}/${y}`,
    'ĐỘI SỬA CHỮA ĐIỆN CT34');

  ws.addRow(['TT', 'Họ và tên', 'Số công', 'Số ca 3', 'Số bữa ăn', 'Ghi chú']); // row 3

  let totalCong = 0, totalCa3 = 0, totalBuaAn = 0;
  common.employees.forEach((emp, idx) => {
    if (!isActiveInMonth(emp, y, m)) { ws.addRow([]); return; }
    const count = {}; CODE_ORDER.forEach(c => count[c] = 0);
    for (let d = 1; d <= nDays; d++) {
      // Nguoi Hanh chinh: ngay thuong di lam van phong KHONG tinh an ca (ho an trua binh thuong nhu moi
      // nguoi, khong can phu cap an ca) - CHI tinh nhung ngay THAT SU chuyen sang che do lam ca (dang
      // di lam bu/doi ca cho ai do hom do), dung tinh than "an ca" la phu cap rieng cho nguoi phai lam
      // ca, khong phai cho ngay hanh chinh thong thuong. Nguoi CA/TAM (von di lam ca moi ngay) khong bi
      // anh huong, van tinh du nhu truoc.
      if (emp.schedule === 'HC') {
        const reg = state.registrations[fmtDate(y, m, d)];
        if (!reg || !resolveSwapPartnerId(reg, emp.id)) continue;
      }
      const code = computeFinalCode(state, common, emp, y, m, d);
      count[code] = (count[code] || 0) + 1;
    }
    const AJ = WORK_CODES.reduce((s, c) => s + count[c], 0);
    const ca3Auto = count['KD'] + count['XĐ'] + count['KDL'] + count['XLĐ'];
    const mealAuto = Math.max(0, AJ - ca3Auto);
    const key = `${emp.id}_${y}-${String(m + 1).padStart(2, '0')}`;
    const ov = (state.mealOverrides && state.mealOverrides[key]) || {};
    const effCong = (ov.soCong === null || ov.soCong === undefined) ? AJ : ov.soCong;
    const effCa3 = (ov.soCa3 === null || ov.soCa3 === undefined) ? ca3Auto : ov.soCa3;
    const effBuaAn = (ov.soBuaAn === null || ov.soBuaAn === undefined) ? mealAuto : ov.soBuaAn;
    totalCong += Number(effCong) || 0;
    totalCa3 += Number(effCa3) || 0;
    totalBuaAn += Number(effBuaAn) || 0;
    ws.addRow([idx + 1, emp.name, effCong, effCa3, effBuaAn, ov.ghiChu || '']);
  });

  const totalRowRef = ws.addRow(['', 'Tổng cộng', totalCong, totalCa3, totalBuaAn, '']);
  totalRowRef.eachCell({ includeEmpty: true }, (cell) => { cell.fill = XLS_TOTAL_FILL; });

  const lastRow = ws.rowCount;
  for (let r = 3; r <= lastRow; r++) {
    const row = ws.getRow(r);
    for (let c = 1; c <= totalCols; c++) {
      const cell = row.getCell(c);
      cell.font = { name: 'Times New Roman', size: 12, bold: (r === 3 || r === lastRow) };
      cell.border = XLS_BORDER;
      cell.alignment = { vertical: 'middle', horizontal: c === 2 || c === 6 ? 'left' : 'center' };
      if (r === 3 && !cell.fill) cell.fill = XLS_HEADER_FILL;
    }
  }

  ws.getColumn(1).width = 5;
  ws.getColumn(2).width = 24;
  ws.getColumn(3).width = 10;
  ws.getColumn(4).width = 10;
  ws.getColumn(5).width = 12;
  ws.getColumn(6).width = 30;

  xlsApplyFooter(ws, totalCols, y, m);
  ws.pageSetup = { orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  return ws;
}

// File rieng chi co 1 sheet An ca (dung cho nut tai rieng o tab An ca / auto-export hang thang).
async function buildMealWorkbook(state, y, m) {
  const wb = new ExcelJS.Workbook();
  await addMealSheet(wb, state, y, m);
  return wb;
}

/* ---------------- Auth routes ---------------- */
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const db = getDb();
  const user = db.users.find(u => u.email === (email || '').trim().toLowerCase());
  if (!user || !verifyPassword(password || '', user.passwordHash)) {
    return res.status(401).json({ error: 'Sai email hoặc mật khẩu.' });
  }
  const token = issueToken(user);
  setSessionCookie(res, token);
  res.json({ email: user.email, role: user.role });
});

app.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ email: req.user.email, role: req.user.role });
});

/* ---------------- State routes ---------------- */
app.get('/api/state', requireAuth, (req, res) => {
  const db = getDb();
  res.json(db.state);
});

/* ---------------- Common theo tung thang (nhan su / Kip / bac luong / cai dat) ----------------
   year/month trong URL luon la thang dang XEM tren giao dien (vd Common cua thang 9/2026). Doc/sua
   luon di qua getOrCreateMonthCommon() nen tu dong "copy-forward" tu thang gan nhat khi can, va
   TUYET DOI khong dung cham gi den du lieu cua thang khac. */
function parseYM(req) {
  const y = Number(req.params.year), m = Number(req.params.month) - 1;
  if (!y || m < 0 || m > 11) return null;
  return { y, m };
}

app.get('/api/month/:year/:month', requireAuth, (req, res) => {
  const ym = parseYM(req);
  if (!ym) return res.status(400).json({ error: 'Sai year/month.' });
  const db = getDb();
  res.json(getOrCreateMonthCommon(db.state, ym.y, ym.m));
});

app.put('/api/month/:year/:month/settings', requireAuth, requireAdmin, (req, res) => {
  const ym = parseYM(req);
  if (!ym) return res.status(400).json({ error: 'Sai year/month.' });
  const db = getDb();
  const common = getOrCreateMonthCommon(db.state, ym.y, ym.m);
  Object.assign(common.settings, req.body || {});
  persist(); setImmediate(backupStateToShare);
  res.json(common.settings);
});

app.put('/api/month/:year/:month/bactable', requireAuth, requireAdmin, (req, res) => {
  const ym = parseYM(req);
  if (!ym) return res.status(400).json({ error: 'Sai year/month.' });
  const db = getDb();
  const common = getOrCreateMonthCommon(db.state, ym.y, ym.m);
  common.bacTable = req.body || [];
  persist(); setImmediate(backupStateToShare);
  res.json(common.bacTable);
});

app.put('/api/month/:year/:month/kips', requireAuth, requireAdmin, (req, res) => {
  const ym = parseYM(req);
  if (!ym) return res.status(400).json({ error: 'Sai year/month.' });
  const db = getDb();
  const common = getOrCreateMonthCommon(db.state, ym.y, ym.m);
  common.kips = req.body || [];
  persist(); setImmediate(backupStateToShare);
  res.json(common.kips);
});

app.put('/api/month/:year/:month/employees', requireAuth, requireAdmin, (req, res) => {
  const ym = parseYM(req);
  if (!ym) return res.status(400).json({ error: 'Sai year/month.' });
  const db = getDb();
  const common = getOrCreateMonthCommon(db.state, ym.y, ym.m);
  common.employees = req.body || [];
  persist(); setImmediate(backupStateToShare);
  res.json(common.employees);
});

/* ---------------- State routes (grid/dang ky/phu cap - van dung chung, da tu khoa theo ngay/thang roi) ---------------- */
app.get('/api/state', requireAuth, (req, res) => {
  const db = getDb();
  res.json(db.state);
});

app.put('/api/state/grid', requireAuth, requireAdmin, (req, res) => {
  const { empId, dateStr, code } = req.body || {};
  if (!empId || !dateStr) return res.status(400).json({ error: 'Thiếu empId hoặc dateStr.' });
  const db = getDb();
  if (!db.state.grid[empId]) db.state.grid[empId] = {};
  if (!code) delete db.state.grid[empId][dateStr];
  else db.state.grid[empId][dateStr] = code;
  persist(); setImmediate(backupStateToShare);
  res.json({ ok: true });
});

app.post('/api/state/grid-clear-month', requireAuth, requireAdmin, (req, res) => {
  const y = Number(req.body && req.body.year), m = Number(req.body && req.body.month) - 1;
  if (!y || m < 0 || m > 11) return res.status(400).json({ error: 'Thiếu hoặc sai year/month.' });
  const db = getDb();
  const common = getOrCreateMonthCommon(db.state, y, m);
  const nDays = daysInMonth(y, m);
  let count = 0;
  common.employees.forEach(emp => {
    if (!db.state.grid[emp.id]) return;
    for (let d = 1; d <= nDays; d++) {
      const dateStr = fmtDate(y, m, d);
      if (db.state.grid[emp.id][dateStr]) { delete db.state.grid[emp.id][dateStr]; count++; }
    }
  });
  persist(); setImmediate(backupStateToShare);
  res.json({ ok: true, count });
});

/* ---------------- (Da go bo hoan toan: tinh nang "Chot du lieu thang") ----------------
   Ly do go bo: tu ban co Common theo tung thang (xem getOrCreateMonthCommon o tren), thang 7/8 va
   thang 9 la 2 object HOAN TOAN doc lap trong du lieu - doi Kip/lich/nhan su o tab Common cua thang 9
   ve mat ket cau khong the nao dung cham nguoc ve thang 7/8 duoc nua, nen khong con can "chot" (khoa)
   thu cong hay canh bao gi truoc khi doi nua. Day cung la cach sua tan goc loi tung xay ra khi co che
   chot cu bo sot cac ngay nghi (ma rong) khong duoc dong bang, khien thang da "chot" van bi tinh lai
   sai theo cau hinh moi neu nhan su doi lich sau do (07-08/2026). */

// Dung chung 1 cho duy nhat voi tab Common: ghi THANG truc tiep vao common.employees[].allow cua
// DUNG thang duoc chi (giong het nhu khi sua tick o tab Common) - KHONG con map rieng monthlyAllowances
// nua (da gop/don, xem migrateMonthlyAllowancesIntoMonths), nen tab Common va tab Tong hop nam gio
// luon thay DUNG 1 su that nhu nhau, khong the lech nhau ngam duoc nua.
app.put('/api/state/monthly-allowance', requireAuth, requireAdmin, (req, res) => {
  const { empId, yearMonth, m3, pct5, neg5 } = req.body || {};
  if (!empId || !yearMonth) return res.status(400).json({ error: 'Thiếu empId hoặc yearMonth.' });
  const ymMatch = String(yearMonth).match(/^(\d{4})-(\d{2})$/);
  if (!ymMatch) return res.status(400).json({ error: 'yearMonth sai định dạng (cần YYYY-MM).' });
  const y = Number(ymMatch[1]), m = Number(ymMatch[2]) - 1;
  const db = getDb();
  const common = getOrCreateMonthCommon(db.state, y, m);
  const emp = common.employees.find(e => e.id === empId);
  if (!emp) return res.status(404).json({ error: 'Không tìm thấy nhân sự này trong Common của tháng đó.' });
  if (!emp.allow) emp.allow = { m3: false, pct5: false, neg5: false, ksg: false };
  emp.allow.m3 = !!m3;
  emp.allow.pct5 = !!pct5;
  emp.allow.neg5 = !!neg5;
  persist(); setImmediate(backupStateToShare);
  res.json({ ok: true });
});

app.put('/api/state/phep-override', requireAuth, requireAdmin, (req, res) => {
  const { empId, yearMonth, soNgay } = req.body || {};
  if (!empId || !yearMonth) return res.status(400).json({ error: 'Thiếu empId hoặc yearMonth.' });
  const db = getDb();
  const key = `${empId}_${yearMonth}`;
  db.state.phepOverrides[key] = (soNgay === '' || soNgay === null || soNgay === undefined) ? null : Number(soNgay);
  if (db.state.phepOverrides[key] === null) delete db.state.phepOverrides[key];
  persist(); setImmediate(backupStateToShare);
  res.json({ ok: true });
});

app.put('/api/state/meal-override', requireAuth, requireAdmin, (req, res) => {
  const { empId, yearMonth, soCong, soCa3, soBuaAn, ghiChu } = req.body || {};
  if (!empId || !yearMonth) return res.status(400).json({ error: 'Thiếu empId hoặc yearMonth.' });
  const db = getDb();
  const key = `${empId}_${yearMonth}`;
  const existing = db.state.mealOverrides[key] || {};
  db.state.mealOverrides[key] = {
    soCong: soCong === '' || soCong === null || soCong === undefined ? null : Number(soCong),
    soCa3: soCa3 === '' || soCa3 === null || soCa3 === undefined ? null : Number(soCa3),
    soBuaAn: soBuaAn === '' || soBuaAn === null || soBuaAn === undefined ? null : Number(soBuaAn),
    ghiChu: ghiChu !== undefined ? ghiChu : (existing.ghiChu || '')
  };
  persist(); setImmediate(backupStateToShare);
  res.json({ ok: true });
});

// Quan ly danh sach ngay nghi Le/Tet BIEN DOI theo nam (Tet Nguyen Dan, Gio To Hung Vuong, ngay lien ke
// Quoc khanh...) - xem tab "Ghi chu". Cac ngay CO DINH hang nam (1/1, 30/4, 1/5, 2/9, 24/11, 27/7) KHONG
// can quan ly o day, tu dong ap dung qua FIXED_ANNUAL_HOLIDAYS. Goi voi label='' (hoac khong gui label)
// de XOA 1 ngay da co; goi voi label khac rong de THEM/SUA.
app.put('/api/state/holidays', requireAuth, requireAdmin, (req, res) => {
  const { dateStr, label } = req.body || {};
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return res.status(400).json({ error: 'dateStr sai định dạng (cần YYYY-MM-DD).' });
  const db = getDb();
  if (!db.state.holidays) db.state.holidays = {};
  if (!label) delete db.state.holidays[dateStr];
  else db.state.holidays[dateStr] = String(label);
  persist(); setImmediate(backupStateToShare);
  res.json({ ok: true, holidays: db.state.holidays });
});

/* ---------------- Tu dong bu ca khi co nguoi nghi F (dam bao nguyen tac 2 nguoi/1 ca) ----------------
   Khi 1 thanh vien 1 Kip (A/B/C/D) dang ky nghi F vao dung ngay ho phai lam viec, tu dong "dia" ca hom do
   cua ho sang cho Tran Nam Thanh (tai dung swaps[] co san - computeFinalCode da uu tien "phep" cua chinh
   nguoi nghi truoc "swaps" nen ho van hien dung F, chi minh Thanh duoc an theo ca cua nguoi vang). Admin
   van sua tay binh thuong qua UI "doi ca" neu muon giao cho nguoi khac thay vi Thanh.
   CHI ap dung cho dang ky tu AUTO_COVERAGE_START_DATE tro di, khong hoi cuu cac thang truoc do. */
const AUTO_COVERAGE_ADMIN_NAME = 'Trần Nam Thành';
const AUTO_COVERAGE_START_DATE = '2026-10-01';
function findCoverageAdmin(common) {
  return common.employees.find(e => e.name === AUTO_COVERAGE_ADMIN_NAME) || null;
}
// Nguoi "dang ban" vao dung ngay do (da tu nghi F, da bi ghi de tay, hoac da bu ca cho 1 nguoi KHAC roi) -
// khong the nhan bu them 1 ca nua trong cung ngay (Thanh chi co 1 suat lam/ngay).
function isBusyOnDate(state, dateStr, empId) {
  if (state.grid[empId] && state.grid[empId][dateStr]) return true;
  const reg = state.registrations[dateStr];
  if (!reg) return false;
  if (reg.phep && reg.phep.includes(empId)) return true;
  if (reg.swaps && reg.swaps.some(p => p[0] === empId || p[1] === empId)) return true;
  return false;
}

app.post('/api/state/registrations/phep', requireAuth, (req, res) => {
  const { dateStr, empId } = req.body || {};
  if (!dateStr || !empId) return res.status(400).json({ error: 'Thiếu dateStr hoặc empId.' });
  const db = getDb();
  if (!db.state.registrations[dateStr]) db.state.registrations[dateStr] = { phep: [], swaps: [] };
  const r = db.state.registrations[dateStr];
  const i = r.phep.indexOf(empId);
  if (i >= 0) {
    // Bo dang ky F: don luon cap bu-ca (tu dong hoac admin da sua tay) gan voi nguoi nay trong dung
    // ngay do, vi ly do nghi khong con nua.
    r.phep.splice(i, 1);
    r.swaps = r.swaps.filter(p => p[0] !== empId && p[1] !== empId);
  } else {
    r.phep.push(empId);
    if (dateStr >= AUTO_COVERAGE_START_DATE) {
      const parts = dateStr.split('-').map(Number);
      const y = parts[0], m = parts[1] - 1, d = parts[2];
      const common = getOrCreateMonthCommon(db.state, y, m);
      const absentee = common.employees.find(e => e.id === empId);
      const admin = findCoverageAdmin(common);
      if (absentee && admin && absentee.id !== admin.id && absentee.kipId
          && computeAutoCode(common, absentee, y, m, d) && !isBusyOnDate(db.state, dateStr, admin.id)) {
        r.swaps.push([admin.id, absentee.id]);
      }
      // Neu Thanh dang ban (da bu cho nguoi khac hom do) thi KHONG tu gan - de trong, giao dien (tab
      // "Chấm công" - renderRegSummary) se tu phat hien va canh bao de Admin tu sap xep nguoi thay ca.
    }
  }
  persist(); setImmediate(backupStateToShare);
  res.json(r);
});

app.post('/api/state/registrations/swap', requireAuth, (req, res) => {
  const { dateStr, empIdA, empIdB } = req.body || {};
  if (!dateStr || !empIdA || !empIdB) return res.status(400).json({ error: 'Thiếu tham số.' });
  const db = getDb();
  if (!db.state.registrations[dateStr]) db.state.registrations[dateStr] = { phep: [], swaps: [] };
  db.state.registrations[dateStr].swaps.push([empIdA, empIdB]);
  persist(); setImmediate(backupStateToShare);
  res.json(db.state.registrations[dateStr]);
});

app.delete('/api/state/registrations/swap', requireAuth, (req, res) => {
  const { dateStr, empId } = req.body || {};
  if (!dateStr || !empId) return res.status(400).json({ error: 'Thiếu tham số.' });
  const db = getDb();
  if (db.state.registrations[dateStr]) {
    db.state.registrations[dateStr].swaps = db.state.registrations[dateStr].swaps.filter(p => p[0] !== empId && p[1] !== empId);
  }
  persist(); setImmediate(backupStateToShare);
  res.json({ ok: true });
});

/* ---------------- Nhac ca tren Home Assistant khi co nguoi nghi F (bu ca) ----------------
   Khi 1 nguoi dang ky F dung ngay ho phai lam ca (K1/K2/KD) VA da co nguoi bu ca (swaps - tu dong gan
   cho Tran Nam Thanh hoac admin da doi tay sang nguoi khac), tu dong gui thong bao qua dich vu notify
   cua Home Assistant TOI DUNG Tran Nam Thanh (nguoi quan ly) vao 2 moc:
     - 20:00 toi HOM TRUOC ngay dien ra ca do
     - truoc 1 TIENG gio bat dau ca do (K1 6h, K2 14h, KD 22h)
   Noi dung thong bao luon doc LIVE tu reg.swaps ngay tai thoi diem gui (khong cache tu luc dang ky F),
   nen neu admin da doi nguoi bu ca khac Thanh truoc khi den gio nhac, thong bao se phan anh dung nguoi
   dang thuc su bu ca - dung yeu cau "bao theo thuc te doi ca". Can bat quyen "Home Assistant API"
   (option homeassistant_api: true trong config.yaml) de co SUPERVISOR_TOKEN goi duoc notify service,
   va dien ten dich vu notify (vd "mobile_app_xxx") vao option ha_notify_service trong Configuration. */
const SHIFT_START_HOUR = { K1: 6, K2: 14, KD: 22 };
const SHIFT_LABEL = { K1: 'Ca sáng (K1)', K2: 'Ca chiều (K2)', KD: 'Ca đêm (KD)' };
const HA_NOTIFY_SERVICE = process.env.HA_NOTIFY_SERVICE || '';

// Supervisor luon cap SUPERVISOR_TOKEN cho container o muc Docker (dung voi homeassistant_api: true),
// nhung anh base image cua HA dung s6-overlay v3: s6 nhan toan bo bien moi truong Docker roc vao, ghi
// lai thanh tung file trong /run/s6/container_environment/<TEN_BIEN>, RIENG process.env cua tien trinh
// con (vd node server.js) chi duoc "nap lai" cac bien nay NEU script khoi dong no dung qua with-contenv.
// Neu entrypoint/run script cua add-on KHONG dung with-contenv truoc khi chay node, thi process.env se
// KHONG co SUPERVISOR_TOKEN du Supervisor da cap dung quyen - day la nguyen nhan hay gap nhat, khong lien
// quan gi den quyen "Home Assistant API" trong config.yaml. De khong phu thuoc vao cach entrypoint viet,
// doc du phong truc tiep tu file cua s6 neu process.env khong co.
function readS6ContainerEnv(name) {
  const candidates = [
    `/run/s6/container_environment/${name}`,
    `/var/run/s6/container_environment/${name}`
  ];
  for (const p of candidates) {
    try {
      const v = fs.readFileSync(p, 'utf8').replace(/\n$/, '');
      if (v) return v;
    } catch (e) { /* khong co file o duong dan nay, thu duong tiep theo */ }
  }
  return '';
}
function getSupervisorToken() {
  return process.env.SUPERVISOR_TOKEN || process.env.HASSIO_TOKEN
    || readS6ContainerEnv('SUPERVISOR_TOKEN') || readS6ContainerEnv('HASSIO_TOKEN') || '';
}

// Chan doan 1 lan luc khoi dong - chi in CO/KHONG va LAY TU DAU, KHONG BAO GIO in gia tri token ra log.
// Neu van KHONG tim duoc token o dau ca, in LUON toan bo danh sach TEN bien (khong phai gia tri) de
// biet chac Supervisor co thuc su cap bien nay cho container o cap Docker hay khong - tranh phai doan
// mo lai tu dau o vong sau: neu SUPERVISOR_TOKEN khong xuat hien trong CA 2 danh sach ben duoi (process.env
// VA thu muc container_environment cua s6) thi chac chan la Supervisor chua cap, khong phai loi code hay
// loi entrypoint/with-contenv nua.
(function logTokenDiag() {
  const fromEnv = !!(process.env.SUPERVISOR_TOKEN || process.env.HASSIO_TOKEN);
  const fromS6File = !fromEnv && !!(readS6ContainerEnv('SUPERVISOR_TOKEN') || readS6ContainerEnv('HASSIO_TOKEN'));
  const final = getSupervisorToken();
  console.log(`[nhắc-ca] Chẩn đoán token lúc khởi động: process.env=${fromEnv ? 'có' : 'không'}, file container_environment của s6=${fromS6File ? 'có' : 'không'} => kết quả cuối cùng: ${final ? 'CÓ token, dùng được' : 'KHÔNG CÓ token ở bất kỳ đâu'}.`);
  if (!final) {
    const envKeys = Object.keys(process.env).sort();
    console.log(`[nhắc-ca] Chẩn đoán sâu - toàn bộ TÊN biến môi trường (process.env) hiện có (${envKeys.length} biến): ${envKeys.join(', ')}`);
    for (const dir of ['/run/s6/container_environment', '/var/run/s6/container_environment']) {
      try {
        const names = fs.readdirSync(dir).sort();
        console.log(`[nhắc-ca] Chẩn đoán sâu - thư mục ${dir} có ${names.length} file: ${names.join(', ')}`);
      } catch (e) {
        console.log(`[nhắc-ca] Chẩn đoán sâu - không đọc được thư mục ${dir}: ${e.code || e.message}`);
      }
    }
  }
})();

function findCoverPartner(state, dateStr, absenteeId) {
  const reg = state.registrations[dateStr];
  if (!reg || !reg.swaps) return null;
  const pair = reg.swaps.find(p => p[0] === absenteeId || p[1] === absenteeId);
  if (!pair) return null;
  return pair[0] === absenteeId ? pair[1] : pair[0];
}

// Goi 1 dich vu bat ky cua Home Assistant qua Supervisor API (http://supervisor/core/api/services/<domain>/<service>).
// Dung chung cho ca notify.* (gui push ve dien thoai) va persistent_notification.create (ghi vao chuong
// thong bao trong chinh giao dien HA). Dung module http co san cua Node, khong them dependency moi.
function callHaService(domain, service, data, logLabel) {
  return new Promise((resolve) => {
    const token = getSupervisorToken();
    if (!token) {
      console.warn(`[nhắc-ca] Thiếu SUPERVISOR_TOKEN (đã thử cả process.env và file container_environment của s6) — cần bật quyền "Home Assistant API" cho add-on này (homeassistant_api: true) để Supervisor cấp token. (Bỏ qua gọi ${domain}.${service})`);
      return resolve(false);
    }
    const payload = JSON.stringify(data);
    // HA_SUPERVISOR_ADDR_OVERRIDE la bien noi bo CHI de phuc vu test cuc bo (gia lap Supervisor bang
    // 1 HTTP server tren localhost) - khong phai option cua add-on, khong xuat hien trong config.yaml.
    // San xuat luon goi dung 'supervisor' (host noi bo cua Supervisor trong mang Docker cua HA).
    const [ovHost, ovPort] = (process.env.HA_SUPERVISOR_ADDR_OVERRIDE || '').split(':');
    const req = http.request({
      hostname: ovHost || 'supervisor',
      port: ovPort || undefined,
      path: `/core/api/services/${domain}/${encodeURIComponent(service)}`,
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: 10000
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          console.log(`[nhắc-ca] Đã gọi ${logLabel || `${domain}.${service}`} thành công.`);
          resolve(true);
        } else {
          console.error(`[nhắc-ca] Gọi ${logLabel || `${domain}.${service}`} thất bại, HTTP ${res.statusCode}: ${body.slice(0, 300)}`);
          resolve(false);
        }
      });
    });
    req.on('error', (e) => { console.error(`[nhắc-ca] Lỗi khi gọi ${logLabel || `${domain}.${service}`}:`, e.message); resolve(false); });
    req.on('timeout', () => { req.destroy(); console.error(`[nhắc-ca] Gọi ${logLabel || `${domain}.${service}`} bị timeout.`); resolve(false); });
    req.write(payload);
    req.end();
  });
}

// Gui push ve dien thoai qua dich vu notify.* da cau hinh trong ha_notify_service.
function sendHaNotify(title, message) {
  if (!HA_NOTIFY_SERVICE) {
    console.warn('[nhắc-ca] Chưa điền "Dịch vụ thông báo HA" (ha_notify_service) trong Configuration của add-on — bỏ qua gửi push.');
    return Promise.resolve(false);
  }
  return callHaService('notify', HA_NOTIFY_SERVICE, { title, message }, `notify tới ${HA_NOTIFY_SERVICE}: "${title}"`);
}

// Ghi 1 thong bao vao chuong thong bao (Persistent Notification) ngay trong giao dien Home Assistant,
// de xem lai duoc sau nay (khac voi push tren dien thoai - doc/vuot xong la mat). Dung chung 1
// notification_id cho moi lan nhac ca cung 1 nguoi/cung ngay/cung buoi (key) de neu co dao ca sua lai
// thi GHI DE len thong bao cu thay vi chong chat thanh nhieu ban; goi lai nhieu lan voi cung id cung
// khong tao thong bao trung, nen an toan khi retry.
function createPersistentNotification(title, message, notificationId) {
  return callHaService('persistent_notification', 'create', { title, message, notification_id: notificationId }, `persistent_notification tới HA: "${title}"`);
}

function addDaysStr(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + delta);
  return fmtDate(dt.getFullYear(), dt.getMonth(), dt.getDate());
}

// key duy nhat cho 1 lan nhac: ngay + nguoi vang + loai nhac
// - "evening": quet luc 19h, bao truoc cho NGAY MAI (ap dung moi ca K1/K2/KD)
// - "morning": quet luc 7h sang, bao trong NGAY HOM DO - CHI ap dung cho ca chieu/dem (K2/KD), vi luc
//   7h gio vao ca sang (K1, 6h) da troi qua roi nen khong con y nghia "nhac truoc" nua (tin 19h hom
//   truoc da la thong bao duy nhat cho ca K1).
function reminderKey(dateStr, absenteeId, kind) { return `${dateStr}_${absenteeId}_${kind}`; }

async function checkShiftReminders() {
  try {
    const db = getDb();
    ensureMonthsField(db.state);
    const sentMap = db.state.shiftReminders;
    const now = new Date();
    const nowHour = now.getHours();
    // Quet luc 19h (hoac bat ky luc nao tu 12h trua tro di, vd server vua khoi dong lai buoi chieu):
    // xem TRUOC cho ngay mai. Quet luc 7h sang (hoac bat ky luc nao truoc 12h trua): xem TRONG ngay hom
    // nay. Cach chia theo "truoc/sau 12h trua" nay giup lan chay luc server vua khoi dong lai cung tu
    // bat dung dung ngay can xem, kho co the bo sot ca ngay neu lo mat 1 lan quet dinh ky.
    const todayStr = fmtDate(now.getFullYear(), now.getMonth(), now.getDate());
    const tomorrowStr = addDaysStr(todayStr, 1);
    const checkDates = nowHour < 12
      ? [{ dateStr: todayStr, kind: 'morning' }]
      : [{ dateStr: tomorrowStr, kind: 'evening' }];
    // Luon in 1 dong log moi lan chay (du khong gui gi) - de xac nhan cron/khoi dong co thuc su goi
    // ham nay hay khong, tranh truong hop "im lang" ma khong biet la do khong co gi de nhac hay do
    // ham nay chua bao gio chay toi.
    console.log(`[nhắc-ca] Quét lúc ${now.toISOString()} (giờ máy chủ: ${now.toString()}) — kiểm tra ${checkDates.map(c => `${c.dateStr} (${c.kind})`).join(', ')}`);
    let sentCount = 0;
    let changed = false;
    for (const { dateStr, kind } of checkDates) {
      if (dateStr < AUTO_COVERAGE_START_DATE) continue;
      const reg = db.state.registrations[dateStr];
      if (!reg || !reg.phep || !reg.phep.length) continue;
      const parts = dateStr.split('-').map(Number);
      const y = parts[0], m = parts[1] - 1, d = parts[2];
      const common = getOrCreateMonthCommon(db.state, y, m);
      const dateLabel = `${String(d).padStart(2, '0')}/${String(m + 1).padStart(2, '0')}/${y}`;
      for (const absenteeId of reg.phep) {
        const absentee = common.employees.find(e => e.id === absenteeId);
        if (!absentee) continue;
        const shiftCode = computeAutoCode(common, absentee, y, m, d);
        if (!SHIFT_START_HOUR[shiftCode]) continue; // khong phai ca K1/K2/KD (vd ngay nghi trong chu ky xoay ca) - khong co gi de nhac
        if (kind === 'morning' && shiftCode === 'K1') continue; // ca sang - da troi qua gio vao ca luc 7h, bo qua (tin 19h hom truoc la du)
        const coverId = findCoverPartner(db.state, dateStr, absenteeId);
        const coverEmp = coverId ? common.employees.find(e => e.id === coverId) : null;
        const shiftLabel = SHIFT_LABEL[shiftCode] || shiftCode;
        const key = reminderKey(dateStr, absenteeId, kind);
        const prevSent = sentMap[key];
        if (prevSent && prevSent.coverId === (coverId || null)) continue; // da gui dung voi dung nguoi bu ca nay - khong gui lai
        const title = coverEmp
          ? (kind === 'evening' ? `Nhắc ca ngày mai - ${dateLabel}` : `Nhắc ca hôm nay - ${dateLabel}`)
          : `⚠️ Thiếu người bù ca ${dateLabel}`;
        let message;
        if (!coverEmp) {
          message = `${absentee.name} nghỉ F ${shiftLabel} ngày ${dateLabel} nhưng CHƯA có người bù ca. Vào tab Chấm công để sắp xếp người thay.`;
        } else if (coverEmp.name === AUTO_COVERAGE_ADMIN_NAME) {
          message = `${absentee.name} nghỉ F ${shiftLabel} ngày ${dateLabel}. Anh (Trần Nam Thành) tự động bù ca này.`;
        } else {
          message = `${absentee.name} nghỉ F ${shiftLabel} ngày ${dateLabel}. ${coverEmp.name} bù ca thay (đã đổi ca, không phải Thành).`;
        }
        const ok = await sendHaNotify(title, message);
        if (ok) {
          sentMap[key] = { coverId: coverId || null, sentAt: new Date().toISOString() };
          changed = true;
          sentCount++;
        }
        // Luon thu ghi them vao chuong thong bao HA (doc lap voi push) - goi lai voi cung notification_id
        // se tu GHI DE, khong chong thong bao, nen du push loi van an toan khi thu lai lan quet sau.
        await createPersistentNotification(title, message, `ct34_nhacca_${key}`);
      }
    }
    // Don dep cac key qua cu (hon 14 ngay) de state khong phinh to theo thoi gian.
    const cutoffStr = addDaysStr(todayStr, -14);
    Object.keys(sentMap).forEach(k => {
      const dp = k.split('_')[0];
      if (dp < cutoffStr) { delete sentMap[k]; changed = true; }
    });
    if (changed) { persist(); setImmediate(backupStateToShare); }
    console.log(`[nhắc-ca] Xong - đã gửi ${sentCount} thông báo.`);
  } catch (e) {
    console.error('[nhắc-ca] Lỗi khi kiểm tra nhắc ca:', e.message);
  }
}
// Quet dung 2 lan/ngay: 7h sang (nhac trong ngay, ca K2/KD) va 19h toi (nhac truoc cho ngay mai, moi ca).
// Lan chay dau tien (ngay luc khoi dong) dat o CUOI file, SAU autoHealIfFreshData() - de khong bi "hut hang"
// chay tren du lieu rong truoc khi auto-heal kip khoi phuc du lieu that.
cron.schedule('0 7,19 * * *', checkShiftReminders);

// Gui ngay 1 thong bao test toi dung dich vu HA_NOTIFY_SERVICE da cau hinh - dung de kiem tra "duong day"
// (SUPERVISOR_TOKEN, ten dich vu notify, dien thoai co nhan duoc khong) ma KHONG can doi den 7h/19h that.
// Khong dung gi den du lieu nhac-ca thuc (khong ghi sentMap), chi la 1 phep thu doc lap.
app.post('/api/admin/test-ha-notify', requireAuth, requireAdmin, async (req, res) => {
  const testTitle = 'Test thông báo CT34';
  const testMessage = `Đây là tin nhắn thử từ add-on Chấm công & lương - CT34, gửi lúc ${new Date().toLocaleString('vi-VN')}. Nếu anh nhận được tin này nghĩa là đường gửi thông báo hoạt động tốt.`;
  const ok = await sendHaNotify(testTitle, testMessage);
  // Dung chung 1 notification_id co dinh cho tin test, bam thu nhieu lan chi ghi de 1 ban, khong
  // chong chat trong chuong thong bao cua HA.
  await createPersistentNotification(testTitle, testMessage, 'ct34_test_notify');
  if (ok) res.json({ ok: true, message: `Đã gửi thành công tới dịch vụ "${HA_NOTIFY_SERVICE || '(chưa cấu hình)'}" (push điện thoại) và ghi vào chuông thông báo của Home Assistant. Kiểm tra điện thoại và chuông thông báo trong HA xem có nhận được không.` });
  // Dung field "error" (khong phai "message") cho nhanh ca that bai, vi ham api() o client chi doc j.error khi res khong ok.
  else res.status(500).json({ ok: false, error: 'Gửi thất bại - xem Log của add-on để biết lý do cụ thể (thiếu SUPERVISOR_TOKEN, chưa điền ha_notify_service, hoặc tên dịch vụ sai).' });
});

/* ---------------- Xuat Excel theo yeu cau ---------------- */
app.get('/api/export/excel', requireAuth, async (req, res) => {
  const y = Number(req.query.year), m = Number(req.query.month) - 1;
  if (!y || m < 0 || m > 11) return res.status(400).json({ error: 'Thiếu hoặc sai year/month.' });
  const db = getDb();
  try {
    const wb = await buildMonthWorkbook(db.state, y, m);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="ChamCong_${y}_${String(m + 1).padStart(2, '0')}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) {
    res.status(500).json({ error: 'Không tạo được file Excel: ' + e.message });
  }
});

app.get('/api/export/excel-anca', requireAuth, async (req, res) => {
  const y = Number(req.query.year), m = Number(req.query.month) - 1;
  if (!y || m < 0 || m > 11) return res.status(400).json({ error: 'Thiếu hoặc sai year/month.' });
  const db = getDb();
  try {
    const wb = await buildMealWorkbook(db.state, y, m);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="AnCa_${y}_${String(m + 1).padStart(2, '0')}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) {
    res.status(500).json({ error: 'Không tạo được file Excel: ' + e.message });
  }
});

/* ---------------- Sao luu toan bo du lieu (tai truc tiep qua trinh duyet, khong can Samba/Filebrowser) ---------------- */
app.get('/api/admin/backup', requireAuth, requireAdmin, (req, res) => {
  const db = getDb();
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="ct34_backup_${stamp}.json"`);
  res.send(JSON.stringify(db.state, null, 2));
});

/* ---------------- Snapshot tu dong (server tu luu dinh ky, khong can bam gi) ---------------- */
app.get('/api/admin/snapshots', requireAuth, requireAdmin, (req, res) => {
  res.json(listSnapshots());
});

app.get('/api/admin/snapshots/:filename', requireAuth, requireAdmin, (req, res) => {
  const data = readSnapshot(req.params.filename);
  if (!data) return res.status(404).json({ error: 'Không tìm thấy snapshot này.' });
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${req.params.filename}"`);
  res.send(JSON.stringify(data.state || data, null, 2));
});

app.post('/api/admin/snapshots/:filename/restore', requireAuth, requireAdmin, (req, res) => {
  const data = readSnapshot(req.params.filename);
  if (!data) return res.status(404).json({ error: 'Không tìm thấy snapshot này.' });
  if (!data.state) return res.status(400).json({ error: 'Snapshot không hợp lệ.' });
  const db = getDb();
  db.state = ensureMonthsField(data.state);
  migrateEmployeeFields(db.state);
  persist(); setImmediate(backupStateToShare);
  res.json({ ok: true });
});

/* ---------------- Khoi phuc tu file JSON tai len (backup thu cong / file trong /share) ---------------- */
app.post('/api/admin/restore-upload', requireAuth, requireAdmin, (req, res) => {
  const payload = req.body;
  if (!payload || typeof payload !== 'object') return res.status(400).json({ error: 'File không hợp lệ.' });
  // Chap nhan ca 2 dang: file backup state thuan (co employees/settings o goc)
  // hoac file snapshot day du (co .state ben trong)
  let newState = null;
  if (payload.state && payload.state.employees) newState = payload.state;
  else if (payload.employees && payload.settings) newState = payload;
  if (!newState) return res.status(400).json({ error: 'File không đúng định dạng backup CT34 (không tìm thấy dữ liệu nhân sự bên trong).' });
  const db = getDb();
  db.state = ensureMonthsField(newState);
  migrateEmployeeFields(db.state);
  persist(); setImmediate(backupStateToShare);
  res.json({ ok: true });
});

/* ---------------- Tu dong xuat file hang thang (that su khong can bam nut) ---------------- */
function ensureExportDir() {
  if (!fs.existsSync(EXPORT_DIR)) fs.mkdirSync(EXPORT_DIR, { recursive: true });
}
async function autoExportMonth(y, m) {
  ensureExportDir();
  const db = getDb();
  try {
    const wb = await buildMonthWorkbook(db.state, y, m);
    const fname = `ChamCong_${y}_${String(m + 1).padStart(2, '0')}.xlsx`;
    const fpath = path.join(EXPORT_DIR, fname);
    await wb.xlsx.writeFile(fpath);
    const wbMeal = await buildMealWorkbook(db.state, y, m);
    const fnameMeal = `AnCa_${y}_${String(m + 1).padStart(2, '0')}.xlsx`;
    const fpathMeal = path.join(EXPORT_DIR, fnameMeal);
    await wbMeal.xlsx.writeFile(fpathMeal);
    console.log(`[auto-export] Đã lưu ${fname} + ${fnameMeal} vào ${EXPORT_DIR}`);
    syncFileToOnedrive(fpath);
    syncFileToOnedrive(fpathMeal);
  } catch (e) {
    console.error('[auto-export] Lỗi khi xuất file:', e.message);
  }
}
// 00:05 sang ngay 1 hang thang -> tu dong xuat file cua THANG VUA KET THUC (thang truoc)
// (Khong con buoc "tu dong chot" o day nua - da bo tinh nang Chot, xem ghi chu o phan API Common theo thang.)
cron.schedule('5 0 1 * *', () => {
  const now = new Date();
  const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  autoExportMonth(prevMonth.getFullYear(), prevMonth.getMonth());
});
// Cung xuat lai file cua THANG HIEN TAI moi ngay luc 23:50 de luon co ban cap nhat moi nhat
cron.schedule('0 0 * * *', () => {
  const now = new Date();
  autoExportMonth(now.getFullYear(), now.getMonth());
});

/* ---------------- Sao luu du lieu ra nhieu noi doc lap (KHAC HAN /data cua add-on) ----------------
   Ly do quan trong: neu /data cua rieng add-on nay bi mat (doi o dia, cai lai add-on...),
   ban sao trong chinh /data (kieu snapshot trong db.js) se mat theo luon, khong bao ve duoc gi.

   Ghi ra CA 2 NOI DOC LAP, moi noi that bai khong anh huong noi con lai:
   - /share/chamcong_exports  (khu vuc chung cua Home Assistant)
   - /media/NASDATA/ct34_backups (o HDD NAS rieng, tach hoan toan khoi o goc cua Home Assistant)

   KHONG dung 1 file ghi de theo ten thu trong tuan nua (loi cu: neu su co xay ra giua ngay,
   ghi de lien tuc 30 phut/lan se xoa mat ca ban tot dau ngay hom do).
   Thay vao do luu NHIEU BAN theo dung moc thoi gian, khong bao gio ghi de len nhau:
   - history/: moi 30 phut 1 ban, giu 100 ban gan nhat (~2 ngay lien tuc) - lop "vua xay ra" de
     auto-heal luon co ban rat moi khi container vua khoi dong lai.
   - daily/:   moi ngay giu lai 1 ban (ban dau tien trong ngay), giu 7 ngay gan nhat - du de "undo"
     1 sai sot vai hom truoc ma khong bi qua nhieu file cu khong ai dong tham toi.
   - monthly/: GHI DE lien tuc trong thang (moi 30 phut 1 lan, giong history) vao DUNG 1 file theo
     thang hien tai (vd ct34_2026-10.json) - nen den khi sang thang moi, file cua thang truoc tu
     nhien "dong bang" lai o dung ban cuoi cung, luu MAI MAI (khong xoa) lam luu tru dai han theo
     thang - dung y nhu anh Thanh yeu cau: het thang chi con dung 1 ban cuoi cung cua thang do. */
const BACKUP_DESTS = [
  { key: 'share', baseDir: () => EXPORT_DIR },
  { key: 'nasdata', baseDir: () => NASDATA_DIR }
];
const SHARE_HISTORY_KEEP = 100;
const SHARE_DAILY_KEEP = 7;
let lastDailyBackupDate = null;

function pruneDir(dir, keepCount) {
  if (!fs.existsSync(dir)) return;
  const files = fs.readdirSync(dir).filter(f => f.startsWith('ct34_')).sort();
  while (files.length > keepCount) {
    fs.unlinkSync(path.join(dir, files.shift()));
  }
}

function backupStateToShare() {
  const db = getDb();
  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const todayKey = now.toISOString().slice(0, 10); // YYYY-MM-DD
  const monthKey = now.toISOString().slice(0, 7);  // YYYY-MM
  const json = JSON.stringify(db.state, null, 2);
  const isNewDay = lastDailyBackupDate !== todayKey;

  BACKUP_DESTS.forEach(({ key, baseDir }) => {
    try {
      const base = baseDir();
      if (!fs.existsSync(base)) fs.mkdirSync(base, { recursive: true });

      const histDir = path.join(base, 'history');
      if (!fs.existsSync(histDir)) fs.mkdirSync(histDir, { recursive: true });
      fs.writeFileSync(path.join(histDir, `ct34_${stamp}.json`), json, 'utf8');
      pruneDir(histDir, SHARE_HISTORY_KEEP);

      if (isNewDay) {
        const dailyDir = path.join(base, 'daily');
        if (!fs.existsSync(dailyDir)) fs.mkdirSync(dailyDir, { recursive: true });
        fs.writeFileSync(path.join(dailyDir, `ct34_${todayKey}.json`), json, 'utf8');
        pruneDir(dailyDir, SHARE_DAILY_KEEP);
      }

      // Ghi de lien tuc vao dung 1 file cua THANG HIEN TAI - khong gioi han so luong file thang
      // (khong can pruneDir o day: moi thang chi sinh ra DUNG 1 file, vai chuc nam cung khong dang ke).
      const monthlyDir = path.join(base, 'monthly');
      if (!fs.existsSync(monthlyDir)) fs.mkdirSync(monthlyDir, { recursive: true });
      fs.writeFileSync(path.join(monthlyDir, `ct34_${monthKey}.json`), json, 'utf8');
    } catch (e) {
      console.error(`Không sao lưu được ra [${key}]:`, e.message);
    }
  });
  if (isNewDay) lastDailyBackupDate = todayKey;
}
/* ---------------- Tu phat hien + tu chua khi /data bi tao moi bat thuong ----------------
   Day la lop bao ve cuoi cung: neu Supervisor/he thong tao lai /data rong (do o dia ngoai
   khong mount kip luc khoi dong...), CT34 se tu nhan ra ngay luc khoi dong va tu khoi phuc
   tu ban sao luu gan nhat tren /share hoac NASDATA - KHONG can cho ai phat hien ra roi
   tu tay khoi phuc nua. */
function looksFreshlyDefaulted(state) {
  const defaults = defaultState();
  if (!state.employees || state.employees.length !== defaults.employees.length) return false;
  const sameNames = state.employees.every((e, i) => e.name === defaults.employees[i].name);
  const noRegistrations = !state.registrations || Object.keys(state.registrations).length === 0;
  const noGridOverrides = !state.grid || Object.keys(state.grid).length === 0;
  return sameNames && noRegistrations && noGridOverrides;
}

function findNewestBackupFile() {
  let newest = null; // { path, mtime }
  BACKUP_DESTS.forEach(({ baseDir }) => {
    const histDir = path.join(baseDir(), 'history');
    if (!fs.existsSync(histDir)) return;
    fs.readdirSync(histDir).filter(f => f.startsWith('ct34_')).forEach(f => {
      const p = path.join(histDir, f);
      try {
        const stat = fs.statSync(p);
        if (!newest || stat.mtimeMs > newest.mtime) newest = { path: p, mtime: stat.mtimeMs };
      } catch (e) { /* bo qua file loi */ }
    });
  });
  return newest ? newest.path : null;
}

function autoHealIfFreshData() {
  const db = getDb();
  if (!looksFreshlyDefaulted(db.state)) return; // du lieu binh thuong, khong can lam gi
  console.warn('⚠️  [AUTO-HEAL] Phát hiện dữ liệu trông như vừa bị tạo mới (trống, đúng y hệt mặc định). Đang tìm bản sao lưu gần nhất để tự khôi phục...');
  const newestPath = findNewestBackupFile();
  if (!newestPath) {
    console.warn('⚠️  [AUTO-HEAL] Không tìm thấy bản sao lưu nào trên /share hoặc NASDATA để tự khôi phục. Nếu đây thực sự là lần cài đặt đầu tiên thì bỏ qua cảnh báo này.');
    return;
  }
  try {
    const backupState = JSON.parse(fs.readFileSync(newestPath, 'utf8'));
    if (looksFreshlyDefaulted(backupState)) {
      console.warn('⚠️  [AUTO-HEAL] Bản sao lưu gần nhất cũng trống - có thể đây thực sự là cài đặt mới, không tự khôi phục.');
      return;
    }
    db.state = ensureMonthsField(backupState);
    migrateEmployeeFields(db.state);
    persist(); setImmediate(backupStateToShare);
    console.warn(`✅ [AUTO-HEAL] Đã TỰ ĐỘNG khôi phục dữ liệu từ bản sao lưu: ${newestPath}`);
  } catch (e) {
    console.error('⚠️  [AUTO-HEAL] Lỗi khi thử tự khôi phục:', e.message);
  }
}
autoHealIfFreshData();

// Luu 1 lan luc khoi dong, roi cu moi 30 phut luu lai
backupStateToShare();
setInterval(backupStateToShare, 30 * 60 * 1000);

// Kiem tra nhac-ca ngay 1 lan luc khoi dong (sau khi auto-heal da chay xong, du lieu da la ban that) -
// phong khi server vua restart dung luc gan 1 moc gio can nhac, khong phai doi den 5 phut cron tiep theo.
checkShiftReminders();

app.get('/api/admin/share-backups', requireAuth, requireAdmin, (req, res) => {
  try {
    const listDir = (dir) => fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.startsWith('ct34_')).sort().reverse() : [];
    const result = {};
    BACKUP_DESTS.forEach(({ key, baseDir }) => {
      result[key] = {
        history: listDir(path.join(baseDir(), 'history')),
        daily: listDir(path.join(baseDir(), 'daily')),
        monthly: listDir(path.join(baseDir(), 'monthly'))
      };
    });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/admin/onedrive-status', requireAuth, requireAdmin, (req, res) => {
  res.json({
    enabled: ONEDRIVE_ENABLED,
    ready: onedriveReady,
    remotePath: ONEDRIVE_REMOTE_PATH,
    log: ONEDRIVE_LOG
  });
});

app.post('/api/admin/onedrive-sync-now', requireAuth, requireAdmin, (req, res) => {
  if (!onedriveReady) {
    return res.status(400).json({ error: 'Chưa bật/cấu hình xong đồng bộ OneDrive (xem tab Configuration của add-on).' });
  }
  try {
    ensureExportDir();
    const files = fs.readdirSync(EXPORT_DIR).filter(f => /\.xlsx$/i.test(f));
    files.forEach(f => syncFileToOnedrive(path.join(EXPORT_DIR, f)));
    onedriveLog(`Đồng bộ thủ công: đã gửi lệnh cho ${files.length} file.`);
    res.json({ ok: true, count: files.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/admin/share-backups/:dest/:folder/:filename/restore', requireAuth, requireAdmin, (req, res) => {
  const { dest, folder, filename } = req.params;
  const destDef = BACKUP_DESTS.find(d => d.key === dest);
  if (!destDef) return res.status(400).json({ error: 'Nguồn không hợp lệ.' });
  if (folder !== 'history' && folder !== 'daily' && folder !== 'monthly') return res.status(400).json({ error: 'Thư mục không hợp lệ.' });
  const dir = path.join(destDef.baseDir(), folder);
  const p = path.join(dir, path.basename(filename));
  if (!fs.existsSync(p)) return res.status(404).json({ error: 'Không tìm thấy file.' });
  try {
    const newState = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!newState.employees) return res.status(400).json({ error: 'File không hợp lệ.' });
    const db = getDb();
    db.state = ensureMonthsField(newState);
    migrateEmployeeFields(db.state);
    persist(); setImmediate(backupStateToShare);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Lỗi đọc file: ' + e.message });
  }
});

/* ---------------- Static frontend ---------------- */
app.use(express.static(path.join(__dirname, '..', 'public'), {
  setHeaders: (res, filePath) => {
    if (/\.(html|js|css)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  }
}));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Chấm công server đang chạy ở cổng ${PORT}`);
  console.log(`Thư mục tự động xuất file hằng tháng: ${EXPORT_DIR}`);
});
