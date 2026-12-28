//! Where an address is from: ip2region's offline database, looked up locally.
//!
//! The two files (IPv4 and IPv6, about 48 MB) are not part of DockPanel Plus.
//! They are downloaded from the project when somebody asks for it, or put into
//! [`DIR`] by hand. Without them everything works, only without places.
//!
//! ip2region: <https://github.com/lionsoul2014/ip2region>, Apache-2.0 or MIT.

use std::collections::HashMap;
use std::fs::File;
use std::net::IpAddr;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::sync::{Arc, Mutex};

use axum::{
    extract::Query,
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{err, ApiErr};
use crate::routes::AppState;

pub const DIR: &str = "/var/lib/dockpanel/plus/ip2region";
const SOURCE: &str = "https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data";
const HEADER: u64 = 256;
const VECTOR: usize = 256 * 256 * 8;

pub const PROVINCES: [&str; 34] = [
    "北京", "天津", "河北", "山西", "内蒙古", "辽宁", "吉林", "黑龙江", "上海", "江苏", "浙江", "安徽", "福建", "江西", "山东", "河南", "湖北", "湖南", "广东", "广西", "海南", "重庆", "四川", "贵州", "云南", "西藏", "陕西", "甘肃", "青海", "宁夏", "新疆", "香港",
    "澳门", "台湾",
];
/// Everything in China but the last three of [`PROVINCES`], known province or not.
pub const MAINLAND: &str = "CN-内地";

const COUNTRIES: &str = "CN中国 US美国 JP日本 KR韩国 SG新加坡 GB英国 DE德国 FR法国 CA加拿大 AU澳大利亚 RU俄罗斯 IN印度 NL荷兰 BR巴西 IT意大利 ES西班牙 VN越南 TH泰国 MY马来西亚 ID印度尼西亚 PH菲律宾 \
AD安道尔 AE阿联酋 AF阿富汗 AG安提瓜和巴布达 AI安圭拉 AL阿尔巴尼亚 AM亚美尼亚 AO安哥拉 AQ南极洲 AR阿根廷 AS美属萨摩亚 AT奥地利 AW阿鲁巴 AX奥兰群岛 AZ阿塞拜疆 BA波黑 BB巴巴多斯 BD孟加拉国 BE比利时 BF布基纳法索 BG保加利亚 BH巴林 BI布隆迪 BJ贝宁 BL圣巴泰勒米 BM百慕大 BN文莱 BO玻利维亚 BQ荷属加勒比 BS巴哈马 BT不丹 BW博茨瓦纳 BY白俄罗斯 BZ伯利兹 \
CC科科斯群岛 CD刚果（金） CF中非 CG刚果（布） CH瑞士 CI科特迪瓦 CK库克群岛 CL智利 CM喀麦隆 CO哥伦比亚 CR哥斯达黎加 CU古巴 CV佛得角 CW库拉索 CX圣诞岛 CY塞浦路斯 CZ捷克 DJ吉布提 DK丹麦 DM多米尼克 DO多米尼加 DZ阿尔及利亚 EC厄瓜多尔 EE爱沙尼亚 EG埃及 EH西撒哈拉 ER厄立特里亚 ET埃塞俄比亚 FI芬兰 FJ斐济 FK福克兰群岛 FM密克罗尼西亚 FO法罗群岛 \
GA加蓬 GD格林纳达 GE格鲁吉亚 GF法属圭亚那 GG根西岛 GH加纳 GI直布罗陀 GL格陵兰 GM冈比亚 GN几内亚 GP瓜德罗普 GQ赤道几内亚 GR希腊 GS南乔治亚岛 GT危地马拉 GU关岛 GW几内亚比绍 GY圭亚那 HN洪都拉斯 HR克罗地亚 HT海地 HU匈牙利 IE爱尔兰 IL以色列 IM马恩岛 IO英属印度洋领地 IQ伊拉克 IR伊朗 IS冰岛 JE泽西岛 JM牙买加 JO约旦 KE肯尼亚 KG吉尔吉斯斯坦 KH柬埔寨 KI基里巴斯 KM科摩罗 KN圣基茨和尼维斯 KP朝鲜 KW科威特 KY开曼群岛 KZ哈萨克斯坦 \
LA老挝 LB黎巴嫩 LC圣卢西亚 LI列支敦士登 LK斯里兰卡 LR利比里亚 LS莱索托 LT立陶宛 LU卢森堡 LV拉脱维亚 LY利比亚 MA摩洛哥 MC摩纳哥 MD摩尔多瓦 ME黑山 MF法属圣马丁 MG马达加斯加 MH马绍尔群岛 MK北马其顿 ML马里 MM缅甸 MN蒙古 MP北马里亚纳群岛 MQ马提尼克 MR毛里塔尼亚 MS蒙特塞拉特 MT马耳他 MU毛里求斯 MV马尔代夫 MW马拉维 MX墨西哥 MZ莫桑比克 NA纳米比亚 NC新喀里多尼亚 NE尼日尔 NF诺福克岛 NG尼日利亚 NI尼加拉瓜 NO挪威 NP尼泊尔 NR瑙鲁 NU纽埃 NZ新西兰 \
OM阿曼 PA巴拿马 PE秘鲁 PF法属波利尼西亚 PG巴布亚新几内亚 PK巴基斯坦 PL波兰 PM圣皮埃尔和密克隆 PN皮特凯恩群岛 PR波多黎各 PS巴勒斯坦 PT葡萄牙 PW帕劳 PY巴拉圭 QA卡塔尔 RE留尼汪 RO罗马尼亚 RS塞尔维亚 RW卢旺达 SA沙特阿拉伯 SB所罗门群岛 SC塞舌尔 SD苏丹 SE瑞典 SH圣赫勒拿 SI斯洛文尼亚 SJ斯瓦尔巴 SK斯洛伐克 SL塞拉利昂 SM圣马力诺 SN塞内加尔 SO索马里 SR苏里南 SS南苏丹 ST圣多美和普林西比 SV萨尔瓦多 SX荷属圣马丁 SY叙利亚 SZ斯威士兰 \
TC特克斯和凯科斯群岛 TD乍得 TF法属南部领地 TG多哥 TJ塔吉克斯坦 TK托克劳 TL东帝汶 TM土库曼斯坦 TN突尼斯 TO汤加 TR土耳其 TT特立尼达和多巴哥 TV图瓦卢 TZ坦桑尼亚 UA乌克兰 UG乌干达 UM美国本土外小岛屿 UY乌拉圭 UZ乌兹别克斯坦 VA梵蒂冈 VC圣文森特和格林纳丁斯 VE委内瑞拉 VG英属维尔京群岛 VI美属维尔京群岛 VU瓦努阿图 WF瓦利斯和富图纳 WS萨摩亚 XK科索沃 YE也门 YT马约特 ZA南非 ZM赞比亚 ZW津巴布韦";

fn countries() -> impl Iterator<Item = (&'static str, &'static str)> {
    COUNTRIES.split_whitespace().map(|c| c.split_at(2))
}

/// Whether `key` names a region: `US`, `CN`, `CN-广东` or [`MAINLAND`].
pub fn is_region(key: &str) -> bool {
    key == MAINLAND || key.strip_prefix("CN-").map_or_else(|| countries().any(|(c, _)| c == key), |p| PROVINCES.contains(&p))
}

// ── What the database says ──────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Place {
    code: String,
    country: String,
    /// In China one of [`PROVINCES`], or empty when it is not known.
    province: String,
    city: String,
    isp: String,
}

impl Place {
    /// `Country|Province|City|ISP|CODE`. `None` for ranges that belong to nobody.
    fn parse(raw: &str) -> Option<Self> {
        let f: Vec<&str> = raw.split('|').map(|x| if x == "0" { "" } else { x.trim() }).collect();
        let &[country, province, city, isp, code] = f.as_slice() else { return None };
        if code.len() != 2 || !code.bytes().all(|b| b.is_ascii_uppercase()) {
            return None;
        }
        let bare = |s: &str| ["特别行政区", "省", "市"].iter().find_map(|e| s.strip_suffix(e)).unwrap_or(s).to_string();
        let (mut code, mut province) = (code, province);
        if let Some(own) = [("HK", "香港"), ("MO", "澳门"), ("TW", "台湾")].iter().find(|(c, _)| *c == code) {
            (code, province) = ("CN", own.1);
        }
        if code != "CN" {
            let name = countries().find(|(c, _)| *c == code).map_or(country, |(_, n)| n);
            return Some(Self { code: code.into(), country: name.into(), province: province.into(), city: city.into(), isp: isp.into() });
        }
        // Some rows carry the city where the province belongs.
        let province = match bare(province).as_str() {
            "广州" => "广东".into(),
            "武汉" => "湖北".into(),
            p => PROVINCES.iter().find(|x| p.starts_with(**x)).map(|x| x.to_string()).unwrap_or_default(),
        };
        let city = bare(city);
        Some(Self { code: "CN".into(), country: "中国".into(), city: if city == province { String::new() } else { city }, province, isp: isp.strip_prefix("中国").unwrap_or(isp).into() })
    }

    /// The province in China, the country elsewhere: what visitors are counted by.
    pub fn region(&self) -> String {
        match (self.code.as_str(), self.province.as_str()) {
            ("CN", "") => "中国（省份未知）".into(),
            ("CN", p) => p.into(),
            _ => self.country.clone(),
        }
    }

    pub fn label(&self) -> String {
        [&self.country, &self.province, &self.city, &self.isp].into_iter().filter(|s| !s.is_empty()).map(String::as_str).collect::<Vec<_>>().join(" ")
    }

    fn is_in(&self, key: &str) -> bool {
        match key.strip_prefix("CN-") {
            None => self.code == key,
            Some(_) if self.code != "CN" => false,
            Some(_) if key == MAINLAND => !PROVINCES[31..].contains(&self.province.as_str()),
            Some(p) => self.province == p,
        }
    }
}

// ── The file format ─────────────────────────────────────────────────────────
//
// A header, a table that says for the first two bytes of an address which
// segments to look at, the texts, and the segments: first address, last address,
// length and position of the text. They follow each other without a gap.

struct Db {
    file: File,
    vector: Vec<u8>,
    /// Bytes of an address.
    width: usize,
    first: u64,
    last: u64,
    made: u32,
}

fn le(b: &[u8]) -> u64 {
    b.iter().rev().fold(0, |a, x| a << 8 | u64::from(*x))
}

impl Db {
    fn open(path: &str, width: usize) -> Result<Self, String> {
        let bad = |why: &str| format!("{path} 不是可用的 ip2region 数据库：{why}");
        let file = File::open(path).map_err(|e| format!("打开 {path} 失败：{e}"))?;
        let len = file.metadata().map_err(|e| e.to_string())?.len();
        let mut h = [0u8; 20];
        let mut vector = vec![0u8; VECTOR];
        file.read_exact_at(&mut h, 0).and_then(|()| file.read_exact_at(&mut vector, HEADER)).map_err(|_| bad("文件不完整"))?;
        if le(&h[0..2]) != 3 || le(&h[16..18]) != if width == 4 { 4 } else { 6 } {
            return Err(bad("版本或地址类型不对"));
        }
        let db = Self { file, vector, width, first: le(&h[8..12]), last: le(&h[12..16]), made: le(&h[4..8]) as u32 };
        let seg = db.segment();
        if db.first < HEADER + VECTOR as u64 || db.last < db.first || (db.last - db.first) % seg != 0 || db.last + seg > len {
            return Err(bad("文件不完整"));
        }
        Ok(db)
    }

    fn segment(&self) -> u64 {
        self.width as u64 * 2 + 6
    }

    fn address(&self, b: &[u8]) -> u128 {
        if self.width == 4 { u128::from(le(b)) } else { b.iter().fold(0, |a, x| a << 8 | u128::from(*x)) }
    }

    /// First and last address, length and position of the text.
    fn split(&self, s: &[u8]) -> (u128, u128, usize, u64) {
        let w = self.width;
        (self.address(&s[..w]), self.address(&s[w..w * 2]), le(&s[w * 2..w * 2 + 2]) as usize, le(&s[w * 2 + 2..w * 2 + 6]))
    }

    fn text(&self, len: usize, at: u64) -> Option<Place> {
        let mut b = vec![0u8; len];
        self.file.read_exact_at(&mut b, at).ok()?;
        Place::parse(std::str::from_utf8(&b).ok()?)
    }

    fn find(&self, ip: u128) -> Option<Place> {
        let seg = self.segment();
        let two = (ip >> (self.width * 8 - 16)) as usize & 0xffff;
        let v = &self.vector[two * 8..two * 8 + 8];
        let from = le(&v[..4]).max(self.first);
        let to = le(&v[4..]).min(self.last);
        if from > to || (from - self.first) % seg != 0 {
            return None;
        }
        let (mut lo, mut hi) = (0, (to - from) / seg);
        let mut b = vec![0u8; seg as usize];
        while lo <= hi {
            let mid = (lo + hi) / 2;
            self.file.read_exact_at(&mut b, from + mid * seg).ok()?;
            let (a, z, len, at) = self.split(&b);
            if ip < a {
                hi = mid.checked_sub(1)?;
            } else if ip > z {
                lo = mid + 1;
            } else {
                return self.text(len, at);
            }
        }
        None
    }

    /// All addresses in one of `keys`, as few ranges as possible: what belongs to
    /// nobody may be on either side, and goes with what is before it.
    fn ranges(&self, keys: &[String]) -> Result<Vec<(u128, u128)>, String> {
        let seg = self.segment() as usize;
        let mut all = vec![0u8; (self.last - self.first) as usize + seg];
        self.file.read_exact_at(&mut all, self.first).map_err(|e| format!("读取归属地库失败：{e}"))?;
        let mut seen: HashMap<u64, Option<bool>> = HashMap::new();
        let (mut out, mut open, mut end) = (Vec::new(), None, 0);
        for s in all.chunks_exact(seg) {
            let (a, z, len, at) = self.split(s);
            end = z;
            let hit = *seen.entry(at).or_insert_with(|| self.text(len, at).map(|p| keys.iter().any(|k| p.is_in(k))));
            match (hit, open) {
                (Some(true), None) => open = Some(a),
                (Some(false), Some(from)) => {
                    out.push((from, a - 1));
                    open = None;
                }
                _ => {}
            }
        }
        out.extend(open.map(|from| (from, end)));
        Ok(out)
    }
}

pub struct Dbs {
    v4: Db,
    v6: Db,
}

impl Dbs {
    fn open(v4: &str, v6: &str) -> Result<Self, String> {
        Ok(Self { v4: Db::open(v4, 4)?, v6: Db::open(v6, 16)? })
    }

    pub fn find(&self, ip: &str) -> Option<Place> {
        match ip.parse::<IpAddr>().ok()?.to_canonical() {
            IpAddr::V4(a) => self.v4.find(u128::from(u32::from(a))),
            IpAddr::V6(a) => self.v6.find(u128::from(a)),
        }
    }

    fn label(&self, ip: &str) -> String {
        self.find(ip).map(|p| p.label()).unwrap_or_default()
    }
}

fn files() -> [String; 2] {
    [format!("{DIR}/ip2region_v4.xdb"), format!("{DIR}/ip2region_v6.xdb")]
}

type Stamp = Vec<(u64, u64, i64)>;
/// What the last look at the files gave, good or bad, and which files it was.
static OPEN: Mutex<Option<(Stamp, Result<Arc<Dbs>, String>)>> = Mutex::new(None);

/// The databases, opened again when the files have been replaced. `Ok(None)`:
/// there are none.
fn look() -> Result<Option<Arc<Dbs>>, String> {
    let f = files();
    let stamp: Stamp = f.iter().filter_map(|p| std::fs::metadata(p).ok()).map(|m| (m.ino(), m.len(), m.mtime())).collect();
    if stamp.len() < 2 {
        return Ok(None);
    }
    let mut open = OPEN.lock().unwrap_or_else(|e| e.into_inner());
    if open.as_ref().is_none_or(|(s, _)| *s != stamp) {
        *open = Some((stamp, Dbs::open(&f[0], &f[1]).map(Arc::new)));
    }
    match open.as_ref().map(|(_, r)| r.clone()) {
        Some(Ok(d)) => Ok(Some(d)),
        Some(Err(e)) => Err(e),
        None => Ok(None),
    }
}

pub fn dbs() -> Option<Arc<Dbs>> {
    look().ok().flatten()
}

/// Whether the databases were replaced after `made` was written.
pub fn newer_than(made: &str) -> bool {
    let changed = |p: &str| std::fs::metadata(p).ok().map(|m| (m.ctime(), m.ctime_nsec()));
    changed(made).is_some_and(|at| files().iter().filter_map(|f| changed(f)).any(|c| c > at))
}

/// Say in every row where the address under `key` is from.
pub fn mark(rows: &mut [Value], key: &str) {
    let Some(db) = dbs() else { return };
    let mut known: HashMap<String, String> = HashMap::new();
    for r in rows {
        let ip = r[key].as_str().unwrap_or("").to_string();
        let label = known.entry(ip).or_insert_with_key(|ip| db.label(ip)).clone();
        r["geo"] = label.into();
    }
}

// ── For nginx ───────────────────────────────────────────────────────────────

/// The networks a range consists of.
fn networks((mut from, to): (u128, u128)) -> Vec<(u128, u32)> {
    let mut out = Vec::new();
    loop {
        let mut n = from.trailing_zeros().min(127);
        while n > 0 && from | ((1 << n) - 1) > to {
            n -= 1;
        }
        out.push((from, 128 - n));
        match from.checked_add(1 << n) {
            Some(next) if next <= to => from = next,
            _ => return out,
        }
    }
}

/// An nginx file that sets `$dpp_in` to 1 for visitors from one of `keys`.
pub fn render(keys: &[String]) -> Result<String, String> {
    let db = look()?.ok_or("还没有下载 IP 归属地库，请先下载")?;
    render_from(&db, keys)
}

fn render_from(db: &Dbs, keys: &[String]) -> Result<String, String> {
    use std::fmt::Write;
    let mut s = String::from("# DockPanel Plus — managed by the panel, do not edit. Addresses by region, from ip2region.\ngeo $dpp_in4 {\n    ranges;\n    default 0;\n");
    for (a, z) in db.v4.ranges(keys)? {
        let ip = |x: u128| std::net::Ipv4Addr::from(x as u32);
        let _ = writeln!(s, "    {}-{} 1;", ip(a), ip(z));
    }
    s.push_str("}\ngeo $dpp_in6 {\n    default 0;\n");
    for (net, bits) in db.v6.ranges(keys)?.into_iter().flat_map(networks) {
        let _ = writeln!(s, "    {}/{bits} 1;", std::net::Ipv6Addr::from(net));
    }
    s.push_str("}\nmap \"$remote_addr=$dpp_in4$dpp_in6\" $dpp_in {\n    default 0;\n    \"~^(?:[0-9.]+|::ffff:[0-9.]+)=1\" 1;\n    \"~:.*=01$\" 1;\n}\n");
    Ok(s)
}

// ── Download ────────────────────────────────────────────────────────────────

#[derive(Default)]
struct Job {
    running: bool,
    error: String,
}

static JOB: Mutex<Job> = Mutex::new(Job { running: false, error: String::new() });

fn job() -> std::sync::MutexGuard<'static, Job> {
    JOB.lock().unwrap_or_else(|e| e.into_inner())
}

async fn fetch(file: &str, width: usize) -> Result<(), String> {
    let name = file.rsplit('/').next().unwrap_or("");
    let part = format!("{file}.part");
    let url = format!("{SOURCE}/{name}");
    let args = ["-fsSL", "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "15", "--speed-limit", "2048", "--speed-time", "60", "--max-time", "1500", "--max-filesize", "268435456", "-o", &part, &url];
    let got = super::run("curl", &args, 1560).await.and_then(|_| Db::open(&part, width));
    if let Err(e) = got {
        let _ = std::fs::remove_file(&part);
        return Err(format!("{name} 下载失败：{e}。服务器连不上 GitHub 时，可以在别的电脑下载 {url}，放到服务器的 {DIR}/ 里"));
    }
    Ok(())
}

async fn update() -> Result<(), String> {
    super::private_dir(DIR).map_err(|e| format!("无法创建 {DIR}：{e}"))?;
    let [a, b] = files();
    let (x, y) = tokio::join!(fetch(&a, 4), fetch(&b, 16));
    x.and(y)?;
    let db = Dbs::open(&format!("{a}.part"), &format!("{b}.part"))?;
    // A file can be whole and still be nonsense.
    if [("8.8.8.8", "US"), ("114.114.114.114", "CN"), ("2400:3200::1", "CN")].iter().any(|(ip, c)| db.find(ip).is_none_or(|p| p.code != *c)) {
        return Err("下载的归属地库内容不对，没有使用".into());
    }
    for f in [a, b] {
        std::fs::rename(format!("{f}.part"), &f).map_err(|e| format!("保存 {f} 失败：{e}"))?;
    }
    super::waf::refresh().await;
    Ok(())
}

async fn download() -> Result<Json<Value>, ApiErr> {
    {
        let mut j = job();
        if j.running {
            return Err(err(StatusCode::CONFLICT, "正在下载，请稍等"));
        }
        *j = Job { running: true, error: String::new() };
    }
    tokio::spawn(async {
        // On its own task, so that the state is settled even after a panic.
        let done = tokio::spawn(update()).await.unwrap_or_else(|e| Err(format!("下载中断：{e}")));
        if let Err(e) = &done {
            tracing::warn!("plus: the IP region database could not be updated: {e}");
        }
        *job() = Job { running: false, error: done.err().unwrap_or_default() };
    });
    Ok(Json(json!({ "ok": true })))
}

async fn show() -> Json<Value> {
    let (running, mut error) = {
        let j = job();
        (j.running, j.error.clone())
    };
    let db = look();
    if let (Err(e), true) = (&db, error.is_empty()) {
        error = e.clone();
    }
    let size = |suffix: &str| files().iter().filter_map(|f| std::fs::metadata(format!("{f}{suffix}")).ok()).map(|m| m.len()).sum::<u64>();
    let db = db.ok().flatten();
    Json(json!({
        "ready": db.is_some(), "size": size(""), "made": db.map(|d| d.v4.made.max(d.v6.made)),
        "running": running, "fetched": if running { size(".part") } else { 0 }, "error": error, "dir": DIR,
        "provinces": &PROVINCES[..], "mainland": MAINLAND,
        "countries": countries().map(|(c, n)| json!({ "code": c, "name": n })).collect::<Vec<_>>(),
    }))
}

#[derive(Deserialize)]
struct Ask {
    ip: String,
}

async fn lookup(Query(q): Query<Ask>) -> Result<Json<Value>, ApiErr> {
    let ip = q.ip.trim();
    if ip.parse::<IpAddr>().is_err() {
        return Err(err(StatusCode::BAD_REQUEST, "不是合法的 IP"));
    }
    let db = dbs().ok_or_else(|| err(StatusCode::CONFLICT, "还没有下载 IP 归属地库"))?;
    Ok(Json(json!({ "ip": ip, "geo": db.label(ip) })))
}

pub fn router() -> Router<AppState> {
    Router::new().route("/plus/geo", get(show)).route("/plus/geo/lookup", get(lookup)).route("/plus/geo/download", post(download))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A database of these segments, which must cover everything.
    fn make(width: usize, rows: &[(u128, &str)]) -> Vec<u8> {
        let max = if width == 4 { u128::from(u32::MAX) } else { u128::MAX };
        let mut texts = Vec::new();
        let mut index = Vec::new();
        let base = HEADER as usize + VECTOR;
        let addr = |x: u128| if width == 4 { (x as u32).to_le_bytes().to_vec() } else { x.to_be_bytes().to_vec() };
        for (i, (from, text)) in rows.iter().enumerate() {
            let to = rows.get(i + 1).map_or(max, |r| r.0 - 1);
            index.push([addr(*from), addr(to), (text.len() as u16).to_le_bytes().to_vec(), ((base + texts.len()) as u32).to_le_bytes().to_vec()].concat());
            texts.extend_from_slice(text.as_bytes());
        }
        let first = base + texts.len();
        let seg = width * 2 + 6;
        let last = first + (rows.len() - 1) * seg;
        let mut out = vec![0u8; HEADER as usize];
        out[0..2].copy_from_slice(&3u16.to_le_bytes());
        out[4..8].copy_from_slice(&1_700_000_000u32.to_le_bytes());
        out[8..12].copy_from_slice(&(first as u32).to_le_bytes());
        out[12..16].copy_from_slice(&(last as u32).to_le_bytes());
        out[16..18].copy_from_slice(&(if width == 4 { 4u16 } else { 6 }).to_le_bytes());
        for _ in 0..VECTOR / 8 {
            out.extend_from_slice(&(first as u32).to_le_bytes());
            out.extend_from_slice(&((last + seg) as u32).to_le_bytes());
        }
        out.extend(texts);
        out.extend(index.concat());
        out
    }

    fn sample(name: &str) -> (Dbs, String) {
        let dir = std::env::temp_dir().join(format!("dpplus-geo-{name}-{}", std::process::id())).to_str().unwrap().to_string();
        std::fs::create_dir_all(&dir).unwrap();
        let v4 = |s: &str| u128::from(u32::from(s.parse::<std::net::Ipv4Addr>().unwrap()));
        let v6 = |s: &str| u128::from(s.parse::<std::net::Ipv6Addr>().unwrap());
        let r = "Reserved|Reserved|Reserved|0|0";
        std::fs::write(format!("{dir}/4"), make(4, &[(0, r), (v4("1.0.0.0"), "中国|广东省|深圳市|中国电信|CN"), (v4("2.0.0.0"), r), (v4("3.0.0.0"), "中国|北京市|北京市|0|CN"), (v4("4.0.0.0"), "United States|California|0|0|US"), (v4("5.0.0.0"), "中国|香港特别行政区|0|0|CN"), (v4("6.0.0.0"), "中国|0|0|0|CN"), (v4("7.0.0.0"), r)])).unwrap();
        std::fs::write(format!("{dir}/6"), make(16, &[(0, r), (v6("2400::"), "中国|广州|广州|0|CN"), (v6("2401::"), "Japan|Tokyo|0|0|JP")])).unwrap();
        (Dbs::open(&format!("{dir}/4"), &format!("{dir}/6")).unwrap(), dir)
    }

    #[test]
    fn addresses_are_found_and_named() {
        let (db, dir) = sample("find");
        for (ip, label, region) in [("1.2.3.4", "中国 广东 深圳 电信", "广东"), ("3.255.255.255", "中国 北京", "北京"), ("4.0.0.0", "美国 California", "美国"), ("::ffff:4.0.0.1", "美国 California", "美国"), ("6.1.1.1", "中国", "中国（省份未知）"), ("2400:1::1", "中国 广东 广州", "广东"), ("ffff::", "日本 Tokyo", "日本")] {
            let p = db.find(ip).unwrap_or_else(|| panic!("{ip}"));
            assert_eq!((p.label().as_str(), p.region().as_str()), (label, region), "{ip}");
        }
        for ip in ["0.0.0.1", "10.0.0.1", "::1", "nonsense"] {
            assert_eq!(db.find(ip), None, "{ip}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn regions_become_few_ranges() {
        let (db, dir) = sample("ranges");
        let keys = |k: &[&str]| k.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        // What belongs to nobody (2.x) does not split 1.x from 3.x.
        assert_eq!(db.v4.ranges(&keys(&[MAINLAND])).unwrap(), [(0x0100_0000, 0x03ff_ffff), (0x0600_0000, 0xffff_ffff)]);
        assert_eq!(db.v4.ranges(&keys(&["CN-香港", "US"])).unwrap(), [(0x0400_0000, 0x05ff_ffff)]);
        let t = render_from(&db, &keys(&["CN"])).unwrap();
        crate::plus::ngx::scan(&t).expect("balanced");
        assert!(t.contains("    1.0.0.0-3.255.255.255 1;\n    5.0.0.0-255.255.255.255 1;\n"), "{t}");
        assert!(t.contains("    2400::/16 1;\n") && !t.contains("2401::"), "{t}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_range_is_split_into_exactly_its_networks() {
        assert_eq!(networks((4, 7)), [(4, 126)]);
        assert_eq!(networks((3, 8)), [(3, 128), (4, 126), (8, 128)]);
        assert_eq!(networks((u128::MAX, u128::MAX)), [(u128::MAX, 128)]);
        assert_eq!(networks((0, u128::MAX)), [(0, 1), (1 << 127, 1)]);
    }

    #[test]
    fn a_damaged_file_is_refused_and_never_read_past_its_end() {
        let dir = std::env::temp_dir().join(format!("dpplus-geo-bad-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("x").to_str().unwrap().to_string();
        let good = make(4, &[(0, "Japan|0|0|0|JP"), (9, "France|0|0|0|FR")]);
        for bad in [&good[..100], &good[..good.len() - 1], b"<html>not found</html>"] {
            std::fs::write(&p, bad).unwrap();
            assert!(Db::open(&p, 4).is_err());
        }
        std::fs::write(&p, &good).unwrap();
        assert!(Db::open(&p, 16).is_err(), "IPv4 where IPv6 belongs");
        assert_eq!(Db::open(&p, 4).unwrap().find(8).unwrap().country, "日本");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn regions_are_known_by_their_keys() {
        for k in ["CN", "US", "CN-广东", "CN-台湾", MAINLAND] {
            assert!(is_region(k), "{k}");
        }
        for k in ["", "XX", "CN-", "CN-加州", "US-广东", "广东", "us"] {
            assert!(!is_region(k), "{k}");
        }
        assert!(countries().all(|(c, n)| c.bytes().all(|b| b.is_ascii_uppercase()) && !n.is_empty()));
        assert_eq!(countries().map(|(c, _)| c).collect::<std::collections::HashSet<_>>().len(), countries().count());
    }
}
