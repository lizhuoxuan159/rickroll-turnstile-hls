-- rickroll 播放统计
-- kind: 'verify'    = 通过 Turnstile 拿到通行证
--       'play'      = 视频真正开始播放
--       'fail'      = 人机验证没通过（reason 记失败原因）
--       'viewfail'  = 看板登录失败（reason 记原因 key）
--       'login'     = 看板登录成功
CREATE TABLE IF NOT EXISTS hits (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts       INTEGER NOT NULL,
  kind     TEXT    NOT NULL,
  ip_hash  TEXT    NOT NULL,  -- sha256(ip+salt) 前 12 字节，/view 限流用
  ip       TEXT,              -- 原始出口 IP（看板展示）
  tz       TEXT,              -- 访客时区，如 Asia/Shanghai
  country  TEXT,
  city     TEXT,              -- 城市（移动网络漂移严重，仅作回退）
  prov     TEXT,              -- 省级行政区，如 Henan / Guangdong
  ua       TEXT,
  ref      TEXT,
  reason   TEXT,              -- 失败原因
  vid      TEXT               -- 匿名访客 ID（cookie rid），用于去重
);

CREATE INDEX IF NOT EXISTS idx_hits_kind_ts ON hits(kind, ts);
CREATE INDEX IF NOT EXISTS idx_hits_ts ON hits(ts);
CREATE INDEX IF NOT EXISTS idx_hits_ip ON hits(ip_hash);
CREATE INDEX IF NOT EXISTS idx_hits_vid ON hits(vid);

-- ---------------------------------------------------------------
-- /share：一条 token 对应一个分享链接，创建后把链接发到收件邮箱
-- channel 记来源渠道（direct/wechat/qq/group/mail/other），进链接的 s 参数
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shares (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  token        TEXT    NOT NULL UNIQUE,   -- 16 位十六进制
  email        TEXT    NOT NULL,          -- 收件人
  label        TEXT,                      -- 备注称呼，邮件标题用
  channel      TEXT,                      -- 来源渠道
  created_ts   INTEGER NOT NULL,
  sent_ts      INTEGER,                   -- 邮件发出时间
  mail_id      TEXT,                      -- Resend 返回的消息 id
  mail_ok      INTEGER DEFAULT 0,         -- 1 已投递 / 0 失败或未配置
  mail_err     TEXT,
  notify_email TEXT,                      -- 有人打开时提醒发到这个地址（可空，回退 NOTIFY_EMAIL）
  ver          INTEGER DEFAULT 1
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_shares_token ON shares(token);
CREATE INDEX IF NOT EXISTS idx_shares_created ON shares(created_ts);

-- 每一次打开 /share-view 都单独记一行，用来算打开次数和来源分布
CREATE TABLE IF NOT EXISTS share_visits (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  token    TEXT    NOT NULL,
  ts       INTEGER NOT NULL,
  ip_hash  TEXT,
  ip       TEXT,
  country  TEXT,
  prov     TEXT,
  city     TEXT,
  ua       TEXT,
  ref      TEXT,   -- HTTP Referer
  src      TEXT,   -- 链接里的 s 参数，优先级高于 referer
  notified INTEGER DEFAULT 0, -- 这次打开是否已经发过提醒邮件（去重与日上限用）
  ver      INTEGER DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_sv_token_ts ON share_visits(token, ts);
